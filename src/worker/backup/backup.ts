import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import Database from "better-sqlite3";
import type { DB } from "@/lib/db/db";
import { getInventory } from "@/lib/db/read";
import { getState, lastSuccessfulSync, setState } from "@/lib/db/syncRuns";
import { toJson } from "@/lib/export";
import { describeTarget, putObject, type FetchLike, type S3Target } from "./s3";

export interface SnapshotFile {
  name: string;
  body: Buffer;
  contentType: string;
  sha256: string;
}

export interface Snapshot {
  createdAt: string;
  commit: string;
  files: SnapshotFile[];
}

function file(name: string, body: Buffer, contentType: string): SnapshotFile {
  return { name, body, contentType, sha256: crypto.createHash("sha256").update(body).digest("hex") };
}

/**
 * A consistent, standalone copy of the database (rollback journal, no -wal/-shm needed) and the
 * whole inventory as the JSON export gives it, both gzipped, plus a manifest. Null before the
 * first successful sync.
 */
export function makeSnapshot(db: DB, scratchDir: string, now: Date): Snapshot | null {
  const sync = lastSuccessfulSync(db);
  if (!sync) return null;
  fs.mkdirSync(scratchDir, { recursive: true });
  const copy = path.join(scratchDir, `backup-${process.pid}-${now.getTime()}.db`);
  fs.rmSync(copy, { force: true });
  try {
    // One read transaction: the copy matches a single moment even while the worker keeps writing.
    db.prepare("VACUUM INTO ?").run(copy);
    const c = new Database(copy);
    try {
      c.pragma("journal_mode = DELETE");
    } finally {
      c.close();
    }
    const dbGz = zlib.gzipSync(fs.readFileSync(copy), { level: 6 });
    const inv = getInventory(db, {}, now.toISOString());
    const json = toJson(inv, { repoUrl: inv.header.repoUrl, commitSha: inv.header.commitSha });
    const jsonGz = zlib.gzipSync(Buffer.from(json), { level: 6 });
    const files = [file("inventory.db.gz", dbGz, "application/gzip"), file("inventory.json.gz", jsonGz, "application/gzip")];
    const manifest = {
      createdAt: now.toISOString(),
      commit: sync.commitSha,
      schemaVersion: db.pragma("user_version", { simple: true }),
      endpoints: inv.header.total,
      files: Object.fromEntries(files.map((f) => [f.name, { sha256: f.sha256, bytes: f.body.length }])),
    };
    files.push(file("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n"), "application/json"));
    return { createdAt: now.toISOString(), commit: sync.commitSha, files };
  } finally {
    fs.rmSync(copy, { force: true });
  }
}

/** Object keys a snapshot is written to: a dated copy (one per UTC day, the day's last wins), then latest/. */
export function snapshotKeys(createdAt: string): string[] {
  return [`daily/${createdAt.slice(0, 10)}`, "latest"];
}

/** Upload a snapshot. latest/ is written last, its manifest last of all, so it never points at a half-written set. */
export async function uploadSnapshot(
  snap: Snapshot,
  target: S3Target,
  opts: { fetch?: FetchLike; signal?: AbortSignal } = {},
): Promise<{ bytes: number; objects: number }> {
  let bytes = 0;
  let objects = 0;
  const ordered = [...snap.files.filter((f) => f.name !== "manifest.json"), ...snap.files.filter((f) => f.name === "manifest.json")];
  for (const dir of snapshotKeys(snap.createdAt)) {
    for (const f of ordered) {
      await putObject(target, `${dir}/${f.name}`, f.body, f.contentType, opts);
      bytes += f.body.length;
      objects++;
    }
  }
  return { bytes, objects };
}

export interface BackupDeps {
  target: S3Target;
  intervalMs: number;
  scratchDir: string;
  now: () => Date;
  fetch?: FetchLike;
  signal?: AbortSignal;
  log: (event: string, fields?: Record<string, unknown>) => void;
}

/** If a mid-interval failure happens, try again this soon rather than a whole interval later. */
export const BACKUP_RETRY_MS = 15 * 60_000;

/**
 * One turn of the backup loop. Returns the delay until the next turn. The time of the last good
 * backup is kept in the database, so a restarting worker does not upload again until it is due.
 */
export async function backupOnce(db: DB, d: BackupDeps): Promise<number> {
  setState(db, "backup_target", describeTarget(d.target));
  const last = getState(db, "backup_last_ok");
  const now = d.now();
  if (last) {
    const wait = Date.parse(last) + d.intervalMs - now.getTime();
    if (wait > 0) return wait;
  }
  try {
    const started = Date.now();
    const snap = makeSnapshot(db, d.scratchDir, now);
    if (!snap) {
      d.log("backup.skipped", { reason: "no finished sync yet" });
      return 60_000;
    }
    const r = await uploadSnapshot(snap, d.target, { fetch: d.fetch, signal: d.signal });
    setState(db, "backup_last_ok", now.toISOString());
    setState(db, "backup_last_error", null);
    d.log("backup.done", { target: describeTarget(d.target), commit: snap.commit, ...r, seconds: Math.round((Date.now() - started) / 1000) });
    return d.intervalMs;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    setState(db, "backup_last_error", `${now.toISOString()} ${msg}`);
    d.log("backup.error", { target: describeTarget(d.target), error: msg });
    return Math.min(BACKUP_RETRY_MS, d.intervalMs);
  }
}

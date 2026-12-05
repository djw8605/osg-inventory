import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { beforeEach, describe, expect, test } from "vitest";
import { openDb, type DB } from "@/lib/db/db";
import { upsertEndpoints } from "@/lib/db/endpoints";
import { getStatus } from "@/lib/db/read";
import { finishSyncRun, getState, setState, startSyncRun } from "@/lib/db/syncRuns";
import type { EndpointRecord } from "@/lib/types";
import { BACKUP_RETRY_MS, backupOnce, makeSnapshot, uploadSnapshot, type BackupDeps } from "@/worker/backup/backup";
import { objectUrl, putObject, signS3, type FetchLike, type S3Target } from "@/worker/backup/s3";

const T0 = "2026-12-05T10:00:00.000Z";
const HOUR = 3_600_000;

const TARGET: S3Target = {
  endpoint: "https://s3.example.org",
  bucket: "inv-backup",
  prefix: "osgdev",
  region: "us-east-1",
  accessKeyId: "AKID",
  secretAccessKey: "SECRET",
};

function rec(key: string): EndpointRecord {
  const host = key.split("/").pop()!;
  return {
    key,
    cluster: "tiger",
    namespace: "osg",
    sourceKind: "Ingress",
    sourceName: "x",
    sourcePath: "manifests/production",
    type: "http",
    address: `https://${host}`,
    detail: { hosts: [host], paths: ["/"], ports: [], tls: true },
    backend: { services: [], workloads: [] },
    primaryImage: "docker.io/library/nginx:1.27",
    notes: [],
    contextHash: "h",
  };
}

function synced(db: DB, keys: string[] = ["tiger/osg/Ingress/a.example.org"]) {
  const run = startSyncRun(db, "abc123", "cfg", T0);
  upsertEndpoints(db, keys.map(rec), T0);
  finishSyncRun(db, run, { status: "ok", rootsOk: 1, rootsFailed: 0 }, T0);
}

interface Put {
  url: string;
  headers: Record<string, string>;
  body: Buffer;
}

function fakeS3(fail?: (url: string) => number | undefined): { fetch: FetchLike; puts: Put[] } {
  const puts: Put[] = [];
  return {
    puts,
    fetch: async (url, init) => {
      const status = fail?.(url.toString());
      if (status) return { ok: false, status, text: async () => "<Error><Code>AccessDenied</Code></Error>" };
      puts.push({ url: url.toString(), headers: init.headers, body: Buffer.from(init.body) });
      return { ok: true, status: 200, text: async () => "" };
    },
  };
}

let scratch: string;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "backup-"));
});

describe("signS3", () => {
  // "Example: GET Object" from the AWS S3 API reference (Signature Version 4, authorization header).
  test("matches AWS's published example", () => {
    const h = signS3({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      headers: { Range: "bytes=0-9" },
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(h.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    expect(h["x-amz-date"]).toBe("20130524T000000Z");
    expect(h.host).toBeUndefined();
  });
});

describe("objectUrl", () => {
  test("path-style under the prefix, with each segment encoded", () => {
    expect(objectUrl(TARGET, "daily/2026-12-05/inventory.db.gz").toString()).toBe(
      "https://s3.example.org/inv-backup/osgdev/daily/2026-12-05/inventory.db.gz",
    );
    expect(objectUrl({ ...TARGET, prefix: "" }, "a b/c+d").toString()).toBe("https://s3.example.org/inv-backup/a%20b/c%2Bd");
  });
});

describe("putObject", () => {
  test("names the S3 error code, never the credentials", async () => {
    const s3 = fakeS3(() => 403);
    const put = putObject(TARGET, "latest/x", Buffer.from("x"), "text/plain", { fetch: s3.fetch });
    await expect(put).rejects.toThrow("PUT https://s3.example.org/inv-backup/osgdev/latest/x: HTTP 403 AccessDenied");
    await expect(put).rejects.not.toThrow(/SECRET|AKID/);
  });
});

describe("makeSnapshot", () => {
  test("nothing to back up before the first successful sync", () => {
    expect(makeSnapshot(openDb(":memory:"), scratch, new Date(T0))).toBeNull();
  });

  test("a standalone database copy, the JSON export and a manifest that checks them", () => {
    const db = openDb(path.join(scratch, "live.db"));
    synced(db, ["tiger/osg/Ingress/a.example.org", "tiger/osg/Ingress/b.example.org"]);
    const snap = makeSnapshot(db, path.join(scratch, "tmp"), new Date(T0))!;
    expect(snap.files.map((f) => f.name)).toEqual(["inventory.db.gz", "inventory.json.gz", "manifest.json"]);
    expect(fs.readdirSync(path.join(scratch, "tmp"))).toEqual([]);

    const restored = path.join(scratch, "restore");
    fs.mkdirSync(restored);
    const dbFile = path.join(restored, "inventory.db");
    fs.writeFileSync(dbFile, zlib.gunzipSync(snap.files[0].body));
    // Opens read-only with nothing else beside it: no -wal or -shm needed.
    const copy = openDb(dbFile, { readonly: true });
    expect(copy.pragma("journal_mode", { simple: true })).toBe("delete");
    expect(copy.prepare("SELECT key FROM endpoints ORDER BY key").pluck().all()).toEqual([
      "tiger/osg/Ingress/a.example.org",
      "tiger/osg/Ingress/b.example.org",
    ]);
    copy.close();
    expect(fs.readdirSync(restored)).toEqual(["inventory.db"]);

    const json = JSON.parse(zlib.gunzipSync(snap.files[1].body).toString());
    expect(json.commit).toBe("abc123");
    expect(json.endpoints).toHaveLength(2);

    const manifest = JSON.parse(snap.files[2].body.toString());
    expect(manifest).toMatchObject({ createdAt: T0, commit: "abc123", endpoints: 2, schemaVersion: 3 });
    expect(manifest.files["inventory.db.gz"]).toEqual({ sha256: snap.files[0].sha256, bytes: snap.files[0].body.length });
  });
});

describe("uploadSnapshot", () => {
  test("dated copy first, then latest/, each manifest after its files", async () => {
    const db = openDb(":memory:");
    synced(db);
    const snap = makeSnapshot(db, scratch, new Date(T0))!;
    const s3 = fakeS3();
    expect(await uploadSnapshot(snap, TARGET, { fetch: s3.fetch })).toMatchObject({ objects: 6 });
    const base = "https://s3.example.org/inv-backup/osgdev";
    expect(s3.puts.map((p) => p.url)).toEqual([
      `${base}/daily/2026-12-05/inventory.db.gz`,
      `${base}/daily/2026-12-05/inventory.json.gz`,
      `${base}/daily/2026-12-05/manifest.json`,
      `${base}/latest/inventory.db.gz`,
      `${base}/latest/inventory.json.gz`,
      `${base}/latest/manifest.json`,
    ]);
    expect(s3.puts[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/us-east-1\/s3\/aws4_request, /);
    expect(s3.puts[0].headers["x-amz-content-sha256"]).toBe(snap.files[0].sha256);
    expect(s3.puts[0].headers["content-type"]).toBe("application/gzip");
  });
});

describe("backupOnce", () => {
  function deps(s3: ReturnType<typeof fakeS3>, now: string): BackupDeps {
    return { target: TARGET, intervalMs: 6 * HOUR, scratchDir: scratch, now: () => new Date(now), fetch: s3.fetch, log: () => {} };
  }

  test("waits for the first sync", async () => {
    const db = openDb(":memory:");
    const s3 = fakeS3();
    expect(await backupOnce(db, deps(s3, T0))).toBe(60_000);
    expect(s3.puts).toEqual([]);
    expect(getStatus(db).backup).toEqual({ target: "https://s3.example.org/inv-backup/osgdev", lastOk: null, lastError: null });
  });

  test("uploads when due, then not again until the interval has passed (across restarts)", async () => {
    const db = openDb(":memory:");
    synced(db);
    const s3 = fakeS3();
    expect(await backupOnce(db, deps(s3, T0))).toBe(6 * HOUR);
    expect(s3.puts).toHaveLength(6);
    expect(getState(db, "backup_last_ok")).toBe(T0);

    // Two hours later (say, after a restart): four hours to go, nothing uploaded.
    expect(await backupOnce(db, deps(s3, "2026-12-05T12:00:00.000Z"))).toBe(4 * HOUR);
    expect(s3.puts).toHaveLength(6);

    await backupOnce(db, deps(s3, "2026-12-05T16:00:00.000Z"));
    expect(s3.puts).toHaveLength(12);
  });

  test("a failure is shown on /status, retried soon, and cleared by the next success", async () => {
    const db = openDb(":memory:");
    synced(db);
    expect(await backupOnce(db, deps(fakeS3(() => 403), T0))).toBe(BACKUP_RETRY_MS);
    expect(getStatus(db).backup?.lastError).toBe(
      `${T0} PUT https://s3.example.org/inv-backup/osgdev/daily/2026-12-05/inventory.db.gz: HTTP 403 AccessDenied`,
    );
    expect(getStatus(db).backup?.lastOk).toBeNull();

    await backupOnce(db, deps(fakeS3(), "2026-12-05T10:15:00.000Z"));
    expect(getStatus(db).backup).toMatchObject({ lastOk: "2026-12-05T10:15:00.000Z", lastError: null });
  });

  test("status shows backups as off when the worker has no target", () => {
    const db = openDb(":memory:");
    setState(db, "backup_target", null);
    expect(getStatus(db).backup).toBeNull();
  });
});

// A real S3-compatible service, e.g. MinIO:
//   docker run --rm -p 9000:9000 -e MINIO_ROOT_USER=minio -e MINIO_ROOT_PASSWORD=minio123 minio/minio server /data
//   (create the bucket first), then
//   BACKUP_TEST_S3_URL=http://127.0.0.1:9000/inv-backup/test BACKUP_TEST_S3_KEY=minio BACKUP_TEST_S3_SECRET=minio123 npx vitest run test/worker/backup.test.ts
const live = process.env.BACKUP_TEST_S3_URL;
describe.skipIf(!live)("against a real S3 service", () => {
  test("uploads a snapshot that downloads intact", async () => {
    const u = new URL(live!);
    const [bucket, ...prefix] = u.pathname.split("/").filter(Boolean);
    const target: S3Target = {
      endpoint: `${u.protocol}//${u.host}`,
      bucket,
      prefix: prefix.join("/"),
      region: process.env.BACKUP_TEST_S3_REGION ?? "us-east-1",
      accessKeyId: process.env.BACKUP_TEST_S3_KEY!,
      secretAccessKey: process.env.BACKUP_TEST_S3_SECRET!,
    };
    const db = openDb(":memory:");
    synced(db);
    const snap = makeSnapshot(db, scratch, new Date())!;
    await uploadSnapshot(snap, target);
    // Read it back with a signed GET.
    const url = objectUrl(target, "latest/manifest.json");
    const headers = signS3({ method: "GET", url, region: target.region, accessKeyId: target.accessKeyId, secretAccessKey: target.secretAccessKey, payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", now: new Date() });
    const resp = await fetch(url, { headers });
    expect(resp.status).toBe(200);
    expect(Buffer.from(await resp.arrayBuffer()).equals(snap.files[2].body)).toBe(true);
  });
});

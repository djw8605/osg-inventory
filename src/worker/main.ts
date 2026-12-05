import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "@/lib/config";
import { openDb } from "@/lib/db/db";
import { pickNextEndpoint } from "@/lib/db/scans";
import { getState, setState } from "@/lib/db/syncRuns";
import type { DB } from "@/lib/db/db";
import type { WorkerEnv } from "@/lib/types";
import { headCommit, syncRepo } from "./git";
import { makeHelmRenderer } from "./render/helm";
import { kustomizeBuild } from "./render/kustomize";
import { backupOnce } from "./backup/backup";
import { dtApi, pushInventory } from "./dtrack/push";
import { craneImageTools } from "./scan/image";
import { RateLimitedError, nrpChatCreate } from "./scan/llm";
import { refreshDigests, runScan } from "./scan/scan";
import { runSync } from "./sync";

export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

/** Run `fn` repeatedly until aborted. Errors are reported and never stop the loop; a numeric return sets the next delay. */
export async function loop(
  fn: () => Promise<number | void>,
  intervalMs: number,
  signal: AbortSignal,
  onError: (e: unknown) => void = (e) => log("loop.error", { error: errMsg(e) }),
): Promise<void> {
  while (!signal.aborted) {
    let delay = intervalMs;
    try {
      const r = await fn();
      if (typeof r === "number") delay = r;
    } catch (e) {
      onError(e);
    }
    if (signal.aborted) break;
    await sleep(delay, signal);
  }
}

/** Startup housekeeping: drop image layouts left by a killed scan and close sync runs a restart interrupted. */
export function prepareWorkerState(db: DB, tmpDir: string, now: string): void {
  // Empty the directory rather than remove it: it may be a mount point (an emptyDir), which the
  // worker can clear but not delete.
  fs.mkdirSync(tmpDir, { recursive: true });
  for (const entry of fs.readdirSync(tmpDir)) fs.rmSync(path.join(tmpDir, entry), { recursive: true, force: true });
  db.prepare("UPDATE sync_runs SET status='failed', error='interrupted (worker restarted)', finished_at=? WHERE status='running'").run(now);
}

/** Keep failures that happen before a sync run is recorded (git fetch, config parse) visible on /status. */
export function recordSyncError(db: DB, err: unknown, now: string): void {
  if (err === null || err === undefined) setState(db, "last_sync_error", null);
  else setState(db, "last_sync_error", `${now} ${errMsg(err)}`);
}

function dockerConfigDir(registryAuth: string | undefined, workDir: string): string | undefined {
  if (!registryAuth) return undefined;
  if (path.basename(registryAuth) === "config.json") return path.dirname(registryAuth);
  const dir = path.join(workDir, "docker");
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(registryAuth, path.join(dir, "config.json"));
  return dir;
}

export function startWorker(env: WorkerEnv): { stop(): Promise<void> } {
  fs.mkdirSync(env.workDir, { recursive: true });
  const db = openDb(env.dbPath);
  prepareWorkerState(db, env.tmpDir, new Date().toISOString());
  const ac = new AbortController();
  const DIGEST_REFRESH_MS = 30 * 60_000;
  let lastDigestRefresh = 0;
  const images = craneImageTools({ dockerConfigDir: dockerConfigDir(env.registryAuth, env.workDir) });
  const helm = makeHelmRenderer({ cacheDir: path.join(env.workDir, "helm") });

  const syncLoop = loop(
    async () => {
      const result = await runSync(db, {
        syncRepo: async () => {
          if (env.repoPath) return { commit: await headCommit(env.repoPath), repoPath: env.repoPath };
          const { repo } = loadConfig(env.inventoryConfig).config;
          const dir = path.join(env.workDir, "repo");
          const { commit } = await syncRepo({ url: repo.url, branch: repo.branch, dir, sshKeyPath: env.gitSshKeyPath });
          return { commit, repoPath: dir };
        },
        loadConfig: () => loadConfig(env.inventoryConfig),
        makeRenderDeps: (repoPath) => ({
          kustomizeBuild: (p) => kustomizeBuild(repoPath, p),
          renderHelmRelease: helm,
        }),
        now: () => new Date(),
      });
      recordSyncError(db, null, new Date().toISOString());
      log(result.skipped ? "sync.skipped" : "sync.done", { ...result });
    },
    env.syncIntervalMs,
    ac.signal,
    (e) => {
      recordSyncError(db, e, new Date().toISOString());
      log("sync.error", { error: errMsg(e) });
    },
  );

  const scanLoop = loop(
    async () => {
      if (!env.nrpModel || !env.nrpApiKey) {
        const reason = !env.nrpModel ? "NRP_MODEL is not set" : "NRP_API_KEY is not set";
        if (getState(db, "scan_disabled") !== reason) log("scan.disabled", { reason });
        setState(db, "scan_disabled", reason);
        return;
      }
      setState(db, "scan_disabled", null);
      const until = getState(db, "rate_limited_until");
      if (until) {
        const wait = Date.parse(until) - Date.now();
        if (wait > 0) return wait;
        setState(db, "rate_limited_until", null);
      }
      if (Date.now() - lastDigestRefresh >= DIGEST_REFRESH_MS) {
        lastDigestRefresh = Date.now();
        const changed = await refreshDigests(db, images, 20, new Date());
        if (changed > 0) log("scan.digests_changed", { changed });
      }
      const ep = pickNextEndpoint(db, new Date().toISOString());
      if (!ep) return;
      log("scan.start", { key: ep.key });
      try {
        const status = await runScan(db, ep, {
          images,
          create: nrpChatCreate(env.nrpApiBase, env.nrpApiKey),
          model: env.nrpModel,
          workDir: env.workDir,
          tmpDir: env.tmpDir,
          // CycloneDX SBOMs are only for Dependency-Track: without it, scans don't write them.
          sbomDir: env.dependencyTrack ? env.sbomDir : undefined,
          now: () => new Date(),
          rescanAfterMs: env.rescanAfterMs,
        });
        log("scan.done", { key: ep.key, status });
      } catch (e) {
        if (e instanceof RateLimitedError) {
          setState(db, "rate_limited_until", new Date(Date.now() + e.retryAfterMs).toISOString());
          log("scan.rate_limited", { key: ep.key, retryAfterMs: e.retryAfterMs });
          return e.retryAfterMs;
        }
        throw e;
      }
    },
    env.scanIntervalMs,
    ac.signal,
    (e) => log("scan.error", { error: errMsg(e) }),
  );

  // Load the inventory into Dependency-Track when DT_URL and DT_API_KEY are set.
  const dt = env.dependencyTrack;
  const dtLoop = dt
    ? loop(
        async () => {
          const started = Date.now();
          const r = await pushInventory(db, { dt: dtApi(dt.url, dt.apiKey, fetch, ac.signal), sbomDir: env.sbomDir, signal: ac.signal, log });
          if (!r) {
            log("dt.skipped", { reason: "no finished sync yet" });
            return 60_000;
          }
          log("dt.done", { url: dt.url, ...r, seconds: Math.round((Date.now() - started) / 1000) });
        },
        dt.intervalMs,
        ac.signal,
        (e) => log("dt.error", { url: dt.url, error: errMsg(e) }),
      )
    : Promise.resolve();

  // Upload snapshots of the database off the cluster when BACKUP_S3_URL is set.
  const bk = env.backup;
  if (!bk) for (const k of ["backup_target", "backup_last_ok", "backup_last_error"]) setState(db, k, null);
  const backupLoop = bk
    ? loop(
        () =>
          backupOnce(db, {
            target: bk,
            intervalMs: bk.intervalMs,
            scratchDir: env.tmpDir,
            now: () => new Date(),
            signal: ac.signal,
            log,
          }),
        bk.intervalMs,
        ac.signal,
      )
    : Promise.resolve();

  return {
    async stop() {
      ac.abort();
      await Promise.all([syncLoop, scanLoop, dtLoop, backupLoop]);
      db.close();
    },
  };
}

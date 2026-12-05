/* eslint-disable @typescript-eslint/no-explicit-any */
import { filterEndpoints, parseQuery, type ParsedQuery } from "../search";
import type { Component, EndpointRow, RenderError, RootOrigin, RootSummary } from "../types";
import type { DB } from "./db";
import { rowToEndpoint } from "./endpoints";
import { peekQueue } from "./scans";
import { getState } from "./syncRuns";

export interface EndpointView extends EndpointRow {
  summary: string | null;
  scannedAt: string | null;
  model: string | null;
  digests: Record<string, string>;
  /** True once a scan has succeeded for this endpoint. */
  scanned: boolean;
  /** Error from the latest failed scan, while scans keep failing. */
  lastScanError: string | null;
  components: Component[];
  rootOrigin?: RootOrigin;
  rootParent?: string;
}

export interface InventoryParams {
  q?: string;
  cluster?: string;
  namespace?: string;
  type?: string;
}

export interface InventoryHeader {
  commitSha?: string;
  syncedAt?: string;
  total: number;
  scanned: number;
  queued: number;
  /** Endpoints with no image to scan (unresolved backends, operator resources without an image). */
  notScannable: number;
  renderErrors: number;
  repoUrl?: string;
  scanDisabled: string | null;
}

export interface InventoryResult {
  header: InventoryHeader;
  /** How the search box was read, and which software names no scan has identified yet. */
  query: ParsedQuery & { unidentified: string[] };
  /** Confirmed matches (or every listed endpoint when the search has no software term). */
  rows: EndpointView[];
  versionUnknown: EndpointView[];
  notChecked: EndpointView[];
  /** Sources that failed to render in the latest sync: their endpoints are not in the inventory. */
  missing: RenderError[];
  facets: { clusters: string[]; namespaces: string[]; types: string[]; software: string[] };
}

function rowToComponent(r: any): Component {
  return {
    container: r.container,
    name: r.name,
    displayName: r.display_name,
    version: r.version ?? null,
    role: r.role,
    evidence: r.evidence,
    confidence: r.confidence,
    unverified: Boolean(r.unverified),
  };
}

function latestRunId(db: DB): number | undefined {
  const r = db.prepare("SELECT id FROM sync_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1").get() as
    | { id: number }
    | undefined;
  return r?.id;
}

function header(db: DB, now: string): InventoryHeader {
  const h: InventoryHeader = { total: 0, scanned: 0, queued: 0, notScannable: 0, renderErrors: 0, scanDisabled: getState(db, "scan_disabled") };
  const ok = db
    .prepare("SELECT commit_sha, finished_at FROM sync_runs WHERE status='ok' ORDER BY id DESC LIMIT 1")
    .get() as { commit_sha: string; finished_at: string } | undefined;
  if (ok) {
    h.commitSha = ok.commit_sha;
    h.syncedAt = ok.finished_at;
  }
  const counts = db
    .prepare(
      `SELECT count(*) AS total,
              sum(current_scan_id IS NOT NULL) AS scanned,
              sum(primary_image IS NOT NULL AND (next_scan_at IS NULL OR next_scan_at <= ?)) AS queued,
              sum(primary_image IS NULL) AS not_scannable
       FROM endpoints WHERE removed_at IS NULL`,
    )
    .get(now) as { total: number; scanned: number | null; queued: number | null; not_scannable: number | null };
  h.total = counts.total;
  h.scanned = counts.scanned ?? 0;
  h.queued = counts.queued ?? 0;
  h.notScannable = counts.not_scannable ?? 0;
  const run = latestRunId(db);
  if (run !== undefined) {
    h.renderErrors = (db.prepare("SELECT count(*) c FROM render_errors WHERE sync_run_id=?").get(run) as { c: number }).c;
  }
  const repoUrl = getState(db, "repo_url");
  if (repoUrl) h.repoUrl = repoUrl;
  return h;
}

export function listEndpointViews(db: DB): EndpointView[] {
  const rows = db
    .prepare(
      `SELECT e.*, s.summary AS scan_summary, s.finished_at AS scan_finished_at, s.model AS scan_model, s.digests_json AS scan_digests,
         (SELECT f.error FROM scans f WHERE f.endpoint_id = e.id AND f.status = 'failed' ORDER BY f.id DESC LIMIT 1) AS last_failed_error
       FROM endpoints e LEFT JOIN scans s ON s.id = e.current_scan_id
       WHERE e.removed_at IS NULL`,
    )
    .all() as any[];
  const comps = db
    .prepare(
      `SELECT c.* FROM components c JOIN endpoints e ON e.current_scan_id = c.scan_id
       WHERE e.removed_at IS NULL ORDER BY c.id`,
    )
    .all() as any[];
  const byEndpoint = new Map<number, Component[]>();
  for (const c of comps) {
    const arr = byEndpoint.get(c.endpoint_id) ?? [];
    arr.push(rowToComponent(c));
    byEndpoint.set(c.endpoint_id, arr);
  }
  const run = latestRunId(db);
  const roots = new Map<string, { origin: RootOrigin; parent: string | null }>();
  if (run !== undefined) {
    for (const r of db.prepare("SELECT path, origin, parent FROM roots WHERE sync_run_id=?").all(run) as any[]) {
      if (!roots.has(r.path)) roots.set(r.path, { origin: r.origin, parent: r.parent });
    }
  }
  const views = rows.map((r) => {
    const v: EndpointView = {
      ...rowToEndpoint(r),
      summary: r.scan_summary ?? null,
      scannedAt: r.scan_finished_at ?? null,
      model: r.scan_model ?? null,
      digests: r.scan_digests ? JSON.parse(r.scan_digests) : {},
      scanned: r.current_scan_id !== null && r.current_scan_id !== undefined,
      lastScanError: r.scan_failures > 0 ? (r.last_failed_error ?? null) : null,
      components: byEndpoint.get(r.id) ?? [],
    };
    const root = roots.get(v.sourcePath);
    if (root) {
      v.rootOrigin = root.origin;
      if (root.parent) v.rootParent = root.parent;
    }
    return v;
  });
  views.sort(
    (a, b) =>
      a.cluster.localeCompare(b.cluster) || a.namespace.localeCompare(b.namespace) || a.address.localeCompare(b.address),
  );
  return views;
}

function uniqSorted(xs: string[]): string[] {
  return [...new Set(xs)].sort();
}

function latestRenderErrors(db: DB): RenderError[] {
  const run = latestRunId(db);
  if (run === undefined) return [];
  return (db.prepare("SELECT * FROM render_errors WHERE sync_run_id=? ORDER BY id").all(run) as any[]).map((r) => {
    const out: RenderError = { cluster: r.cluster, namespace: r.namespace, path: r.path, stage: r.stage, message: r.message };
    if (r.object) out.object = r.object;
    return out;
  });
}

export function getInventory(db: DB, p: InventoryParams, now: string = new Date().toISOString()): InventoryResult {
  const all = listEndpointViews(db);
  const facets = {
    clusters: uniqSorted(all.map((r) => r.cluster)),
    namespaces: uniqSorted(all.map((r) => r.namespace)),
    types: uniqSorted(all.map((r) => r.type)),
    software: uniqSorted(all.flatMap((r) => r.components.map((c) => c.name))),
  };
  const filtered = all.filter(
    (r) =>
      (!p.cluster || r.cluster === p.cluster) &&
      (!p.namespace || r.namespace === p.namespace) &&
      (!p.type || r.type === p.type),
  );
  const parsed = parseQuery(p.q ?? "");
  const result = filterEndpoints(filtered, parsed);
  const query = { text: parsed.text, components: parsed.components, unidentified: result.unidentified };
  return {
    header: header(db, now),
    query,
    rows: result.matches,
    versionUnknown: result.versionUnknown,
    notChecked: result.notChecked,
    missing: latestRenderErrors(db),
    facets,
  };
}

export interface SyncRunView {
  id: number;
  commitSha: string;
  startedAt: string;
  finishedAt: string | null;
  status: string;
  rootsOk: number;
  rootsFailed: number;
  error: string | null;
}

export interface StatusView {
  syncRuns: SyncRunView[];
  roots: RootSummary[];
  renderErrors: RenderError[];
  failedScans: { key: string; error: string; at: string; failures: number }[];
  queue: { key: string; reason: "never" | "changed" | "stale" }[];
  scanDisabled: string | null;
  rateLimitedUntil: string | null;
  lastSyncError: string | null;
  /** Off-cluster backups: unset when the worker has no BACKUP_S3_URL. */
  backup: { target: string; lastOk: string | null; lastError: string | null } | null;
}

export function getStatus(db: DB, now: string = new Date().toISOString()): StatusView {
  const syncRuns = (db.prepare("SELECT * FROM sync_runs ORDER BY id DESC LIMIT 20").all() as any[]).map((r) => ({
    id: r.id,
    commitSha: r.commit_sha,
    startedAt: r.started_at,
    finishedAt: r.finished_at ?? null,
    status: r.status,
    rootsOk: r.roots_ok,
    rootsFailed: r.roots_failed,
    error: r.error ?? null,
  }));
  const run = latestRunId(db);
  const roots: RootSummary[] =
    run === undefined
      ? []
      : (db.prepare("SELECT * FROM roots WHERE sync_run_id=? ORDER BY id").all(run) as any[]).map((r) => {
          const out: RootSummary = { cluster: r.cluster, namespace: r.namespace, path: r.path, origin: r.origin, status: r.status };
          if (r.parent) out.parent = r.parent;
          return out;
        });
  const renderErrors = latestRenderErrors(db);
  const failedScans = (
    db
      .prepare(
        `SELECT e.key, e.scan_failures, s.error, s.finished_at FROM endpoints e
         JOIN scans s ON s.id = (SELECT max(id) FROM scans WHERE endpoint_id = e.id AND status = 'failed')
         WHERE e.removed_at IS NULL AND e.scan_failures > 0 ORDER BY s.finished_at DESC`,
      )
      .all() as any[]
  ).map((r) => ({ key: r.key, error: r.error, at: r.finished_at, failures: r.scan_failures }));
  const queue = peekQueue(db, now, 20).map((e) => ({
    key: e.key,
    reason: (e.currentScanId === null ? "never" : e.needsRescan ? "changed" : "stale") as "never" | "changed" | "stale",
  }));
  const backupTarget = getState(db, "backup_target");
  return {
    syncRuns,
    roots,
    renderErrors,
    failedScans,
    queue,
    scanDisabled: getState(db, "scan_disabled"),
    rateLimitedUntil: getState(db, "rate_limited_until"),
    lastSyncError: getState(db, "last_sync_error"),
    backup: backupTarget
      ? { target: backupTarget, lastOk: getState(db, "backup_last_ok"), lastError: getState(db, "backup_last_error") }
      : null,
  };
}

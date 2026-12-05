import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { getReadDb } from "@/lib/db/client";
import { getStatus } from "@/lib/db/read";
import { formatAgo } from "@/lib/format";
import type { RenderError } from "@/lib/types";
import { DocumentTitle } from "../components/DocumentTitle";

const STAGE_TITLE: Record<RenderError["stage"], string> = {
  kustomize: "Kustomize builds that failed",
  helm: "Helm charts that could not be rendered",
  hop: "Flux references that were not followed",
};

const QUEUE_REASON = { never: "never scanned", changed: "manifests or image changed", stale: "due for refresh" };

async function Status() {
  await connection();
  const now = new Date().toISOString();
  const db = getReadDb();
  if (!db) {
    return (
      <div className="empty">
        <h2>No data yet</h2>
        <p>The worker has not finished its first sync of the GitOps repository.</p>
      </div>
    );
  }
  const st = getStatus(db, now);
  const stages = (["kustomize", "helm", "hop"] as const).filter((s) => st.renderErrors.some((e) => e.stage === s));
  const failedRoots = st.roots.filter((r) => r.status === "failed");
  const okRoots = st.roots.length - failedRoots.length;

  return (
    <>
      {st.lastSyncError && <p className="banner">The last sync attempt failed before rendering: {st.lastSyncError}</p>}
      {st.scanDisabled && <p className="banner">Scanning is off: {st.scanDisabled}.</p>}
      {st.backup?.lastError && <p className="banner">The last backup failed: {st.backup.lastError}</p>}
      {st.rateLimitedUntil && Date.parse(st.rateLimitedUntil) > Date.parse(now) && (
        <p className="banner">
          The NRP model service asked the scanner to slow down. Scanning resumes at {st.rateLimitedUntil.slice(11, 16)} UTC.
        </p>
      )}

      <h2>Render errors in the latest sync</h2>
      {stages.length === 0 ? (
        <p className="quiet">None. Every source rendered.</p>
      ) : (
        <p className="lede">Anything these sources deploy is missing from the inventory until they render again.</p>
      )}
      {stages.map((stage) => (
        <div key={stage}>
          <h3>{STAGE_TITLE[stage]}</h3>
          <div className="table-wrap">
            <table className="inv">
              <thead>
                <tr>
                  <th scope="col">Cluster / namespace</th>
                  <th scope="col">Source</th>
                  <th scope="col">Message</th>
                </tr>
              </thead>
              <tbody>
                {st.renderErrors
                  .filter((e) => e.stage === stage)
                  .map((e, i) => (
                    <tr key={i}>
                      <td className="where">
                        {e.cluster} <span className="ns">/ {e.namespace}</span>
                      </td>
                      <td className="mono">
                        {e.path}
                        {e.object && <div className="sub">{e.object}</div>}
                      </td>
                      <td className="msg">{e.message}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}

      <h2>Failed scans</h2>
      {st.failedScans.length === 0 ? (
        <p className="quiet">None.</p>
      ) : (
        <div className="table-wrap">
          <table className="inv">
            <thead>
              <tr>
                <th scope="col">Endpoint</th>
                <th scope="col">Failures in a row</th>
                <th scope="col">Last attempt</th>
                <th scope="col">Error</th>
              </tr>
            </thead>
            <tbody>
              {st.failedScans.map((f) => (
                <tr key={f.key}>
                  <td className="mono">{f.key}</td>
                  <td>{f.failures}</td>
                  <td>{formatAgo(f.at, now)}</td>
                  <td className="msg">{f.error}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Next up for scanning</h2>
      {st.queue.length === 0 ? (
        <p className="quiet">Nothing is waiting.</p>
      ) : (
        <ol className="queue">
          {st.queue.map((q) => (
            <li key={q.key}>
              <span className="mono">{q.key}</span> <span className="quiet">{QUEUE_REASON[q.reason]}</span>
            </li>
          ))}
        </ol>
      )}

      <h2>Recent syncs</h2>
      {st.syncRuns.length === 0 ? (
        <p className="quiet">No syncs yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="inv">
            <thead>
              <tr>
                <th scope="col">Commit</th>
                <th scope="col">Started</th>
                <th scope="col">Result</th>
                <th scope="col">Sources rendered</th>
                <th scope="col">Sources failed</th>
              </tr>
            </thead>
            <tbody>
              {st.syncRuns.map((r) => (
                <tr key={r.id}>
                  <td className="mono">{r.commitSha.slice(0, 12)}</td>
                  <td>{formatAgo(r.startedAt, now)}</td>
                  <td className={r.status === "ok" ? undefined : "warn"}>{r.error ? `${r.status}: ${r.error}` : r.status}</td>
                  <td>{r.rootsOk}</td>
                  <td className={r.rootsFailed > 0 ? "warn" : undefined}>{r.rootsFailed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Sources in the latest sync</h2>
      <p className="lede">
        {okRoots} rendered.{" "}
        {failedRoots.length > 0 ? `${failedRoots.length} failed:` : "None failed."}
      </p>
      {failedRoots.length > 0 && (
        <ul className="missing">
          {failedRoots.map((r) => (
            <li key={`${r.cluster}/${r.namespace}/${r.path}`}>
              <span className="mono">{r.path}</span>{" "}
              <span className="quiet">
                {r.cluster} / {r.namespace}, {r.origin === "entrypoint" ? "entry point" : `${r.origin} from ${r.parent ?? "?"}`}
              </span>
            </li>
          ))}
        </ul>
      )}

      <h2>Backups</h2>
      {st.backup ? (
        <p className="lede">
          Snapshots go to <span className="mono">{st.backup.target}</span>.{" "}
          {st.backup.lastOk ? `The last one was uploaded ${formatAgo(st.backup.lastOk, now)}.` : "None uploaded yet."}
        </p>
      ) : (
        <p className="quiet">Off. Set BACKUP_S3_URL on the worker to upload snapshots to a bucket off this cluster.</p>
      )}
    </>
  );
}

export default function StatusPage() {
  return (
    <main className="shell status-page">
      <DocumentTitle title="Status: OSG Inventory" />
      <header className="topbar">
        <p className="brand">
          <Link href="/">OSG Inventory</Link>
        </p>
        <Link href="/">Back to the inventory</Link>
      </header>
      <h1>Status</h1>
      <Suspense fallback={<p className="lede">Loading status…</p>}>
        <Status />
      </Suspense>
    </main>
  );
}

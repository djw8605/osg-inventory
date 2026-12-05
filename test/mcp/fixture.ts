import type { DB } from "@/lib/db/db";
import { upsertEndpoints } from "@/lib/db/endpoints";
import { saveScanFailure, saveScanSuccess } from "@/lib/db/scans";
import { finishSyncRun, recordRenderErrors, recordRoots, setState, startSyncRun } from "@/lib/db/syncRuns";
import type { Component, EndpointRecord } from "@/lib/types";

export const T0 = "2026-11-19T00:00:00.000Z";
const DAY = 86_400_000;

export function rec(key: string, o: Partial<EndpointRecord> = {}): EndpointRecord {
  return {
    key,
    cluster: "tiger",
    namespace: "osg",
    sourceKind: "Ingress",
    sourceName: "x",
    sourcePath: "manifests/production",
    type: "http",
    address: `https://${key.split("/").pop()}`,
    detail: { hosts: [key.split("/").pop()!], paths: ["/"], ports: [{ port: 443, protocol: "TCP" }], tls: true },
    backend: { services: [], workloads: [] },
    primaryImage: "img:1",
    notes: [],
    contextHash: "h",
    ...o,
  };
}

function comp(name: string, version: string | null, o: Partial<Component> = {}): Component {
  return {
    container: "app",
    name,
    displayName: name === "tomcat" ? "Apache Tomcat" : name,
    version,
    role: "server",
    evidence: `${name} evidence`,
    confidence: "high",
    unverified: false,
    ...o,
  };
}

export const KEYS = {
  confirmed: "tiger/osg/Ingress/a/a.example.org",
  noVersion: "tiger/osg/Ingress/b/b.example.org",
  unverified: "tiger/osg/Ingress/c/c.example.org",
  unscanned: "edge/svc/Service/d/d.example.org",
  nginx: "tiger/web/Ingress/e/e.example.org",
};

function idOf(db: DB, key: string): number {
  return (db.prepare("SELECT id FROM endpoints WHERE key=?").get(key) as { id: number }).id;
}

function scan(db: DB, key: string, components: Component[]): void {
  saveScanSuccess(
    db,
    idOf(db, key),
    { model: "qwen3", contextHash: "h", digests: { app: "sha256:abc" }, output: { summary: `Scan of ${key}`, components }, startedAt: T0, finishedAt: T0 },
    7 * DAY,
  );
}

/** A small inventory: tomcat at a confirmed, a missing and an unverified version, one unscanned tomcat, one nginx. */
export function buildInventory(db: DB): void {
  const run = startSyncRun(db, "abc123", "cfg", T0);
  recordRoots(db, run, [
    { cluster: "tiger", namespace: "osg", path: "manifests/production", origin: "entrypoint", status: "ok" },
    { cluster: "tiger", namespace: "broken", path: "manifests/broken", origin: "entrypoint", status: "failed" },
  ]);
  recordRenderErrors(db, run, [{ cluster: "tiger", namespace: "broken", path: "manifests/broken", stage: "kustomize", message: "no such file" }]);
  finishSyncRun(db, run, { status: "ok", rootsOk: 1, rootsFailed: 1 }, T0);
  setState(db, "repo_url", "https://github.com/opensciencegrid/tiger-osg-config");
  setState(db, "scan_disabled", "NRP_MODEL is not set");

  upsertEndpoints(
    db,
    [
      rec(KEYS.confirmed, {
        backend: {
          services: [{ name: "a", port: 8080 }],
          workloads: [
            {
              kind: "Deployment",
              name: "a",
              containers: [
                {
                  name: "app",
                  image: "img:1",
                  primary: true,
                  ports: [{ containerPort: 8080 }],
                  env: [{ name: "DB_PASSWORD", value: "hunter2" }],
                  mounts: [{ mountPath: "/etc/app", configMap: "cfg", configMapData: { "app.conf": "secret=1" } }],
                },
              ],
            },
          ],
        },
      }),
      rec(KEYS.noVersion),
      rec(KEYS.unverified),
      rec(KEYS.unscanned, { cluster: "edge", namespace: "svc", type: "loadbalancer", address: "d.example.org", primaryImage: "docker.io/library/tomcat:9" }),
      rec(KEYS.nginx, { namespace: "web", primaryImage: "nginx:1.25" }),
    ],
    T0,
  );
  scan(db, KEYS.confirmed, [comp("tomcat", "9.0.85"), comp("openjdk", "17.0.2", { role: "runtime" })]);
  scan(db, KEYS.noVersion, [comp("tomcat", null, { confidence: "low" })]);
  scan(db, KEYS.unverified, [comp("tomcat", "9.0.80", { unverified: true, evidence: "" })]);
  scan(db, KEYS.nginx, [comp("nginx", "1.25.3")]);
  saveScanFailure(db, idOf(db, KEYS.nginx), { model: "qwen3", error: "registry timeout", startedAt: T0, finishedAt: T0 });
}

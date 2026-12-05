import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { openDb, type DB } from "@/lib/db/db";
import { markRemoved, upsertEndpoints } from "@/lib/db/endpoints";
import { saveScanFailure, saveScanSuccess } from "@/lib/db/scans";
import { finishSyncRun, recordRenderErrors, recordRoots, setState, startSyncRun } from "@/lib/db/syncRuns";
import { getReadDb } from "@/lib/db/client";
import { getInventory, getStatus } from "@/lib/db/read";
import { slimEndpoint } from "@/lib/view";
import { toCsv, toJson } from "@/lib/export";
import type { EndpointRecord } from "@/lib/types";

const T0 = "2026-11-19T00:00:00.000Z";

function rec(key: string, o: Partial<EndpointRecord> = {}): EndpointRecord {
  return {
    key,
    cluster: "tiger",
    namespace: "osg",
    sourceKind: "Ingress",
    sourceName: "x",
    sourcePath: "manifests/production",
    type: "http",
    address: key,
    detail: { hosts: [key], paths: ["/"], ports: [], tls: true },
    backend: { services: [], workloads: [] },
    primaryImage: "img:1",
    notes: [],
    contextHash: "h",
    ...o,
  };
}

let db: DB;
function idOf(key: string): number {
  return (db.prepare("SELECT id FROM endpoints WHERE key=?").get(key) as { id: number }).id;
}

beforeEach(() => {
  db = openDb(":memory:");
  const run = startSyncRun(db, "abc123", "cfg", T0);
  recordRoots(db, run, [
    { cluster: "tiger", namespace: "osg", path: "manifests/production", origin: "entrypoint", status: "ok" },
    { cluster: "edge", namespace: "svc", path: "helmrelease:remote/cache", origin: "helmrelease", parent: "manifests/tiger/remote", status: "ok" },
  ]);
  recordRenderErrors(db, run, [{ cluster: "tiger", namespace: "x", path: "manifests/x", stage: "kustomize", message: "bad" }]);
  finishSyncRun(db, run, { status: "ok", rootsOk: 2, rootsFailed: 1 }, T0);
  setState(db, "repo_url", "ssh://git@github.com/opensciencegrid/tiger-osg-config.git");

  upsertEndpoints(
    db,
    [
      rec("tiger/osg/Ingress/a/a.org", { address: "https://a.org" }),
      rec("edge/svc/Deployment/cache", { cluster: "edge", namespace: "svc", type: "loadbalancer", address: "cache.example.org", sourcePath: "helmrelease:remote/cache" }),
      rec("tiger/osg/Ingress/gone/gone.org", { address: "https://gone.org" }),
    ],
    T0,
  );
  markRemoved(db, ["tiger/osg/Ingress/a/a.org", "edge/svc/Deployment/cache"], [], T0);
  saveScanSuccess(
    db,
    idOf("tiger/osg/Ingress/a/a.org"),
    {
      model: "qwen3",
      contextHash: "h",
      digests: {},
      output: {
        summary: "A Tomcat app.",
        components: [
          { container: "app", name: "tomcat", displayName: "Apache Tomcat", version: "9.0.85", role: "server", evidence: "jar", confidence: "high", unverified: false },
        ],
      },
      startedAt: T0,
      finishedAt: T0,
    },
    86_400_000,
  );
});

describe("getReadDb", () => {
  test("returns null before the worker has created the DB", () => {
    expect(getReadDb("/nonexistent/dir/x.db")).toBeNull();
  });

  test("opens an existing DB read-only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readdb-"));
    const file = path.join(dir, "inv.db");
    openDb(file).close();
    const ro = getReadDb(file)!;
    expect(ro).not.toBeNull();
    expect(() => ro.prepare("INSERT INTO worker_state (key, value) VALUES ('a','b')").run()).toThrow();
  });
});

describe("getInventory", () => {
  test("header counts, rows with scan data, removed hidden", () => {
    const r = getInventory(db, {}, T0);
    expect(r.header).toMatchObject({
      commitSha: "abc123",
      syncedAt: T0,
      total: 2,
      scanned: 1,
      renderErrors: 1,
      repoUrl: "ssh://git@github.com/opensciencegrid/tiger-osg-config.git",
    });
    expect(r.header.queued).toBe(1);
    expect(r.rows.map((x) => x.key)).toEqual(["edge/svc/Deployment/cache", "tiger/osg/Ingress/a/a.org"]);
    const a = r.rows[1];
    expect(a).toMatchObject({ summary: "A Tomcat app.", model: "qwen3", scannedAt: T0, digests: {} });
    expect(r.rows[0].digests).toEqual({});
    expect(a.components.map((c) => [c.name, c.version])).toEqual([["tomcat", "9.0.85"]]);
    expect(r.rows[0]).toMatchObject({ summary: null, components: [], rootOrigin: "helmrelease", rootParent: "manifests/tiger/remote" });
  });

  test("search, filters and facets", () => {
    expect(getInventory(db, { q: "tomcat<9.0.90" }).rows.map((x) => x.key)).toEqual(["tiger/osg/Ingress/a/a.org"]);
    expect(getInventory(db, { q: "tomcat>9.1" }).rows).toEqual([]);
    expect(getInventory(db, { cluster: "river" }).rows).toHaveLength(0);
    expect(getInventory(db, { cluster: "edge" }).rows.map((x) => x.key)).toEqual(["edge/svc/Deployment/cache"]);
    expect(getInventory(db, { type: "http" }).rows).toHaveLength(1);
    expect(getInventory(db, { namespace: "svc" }).rows).toHaveLength(1);
    const f = getInventory(db, { cluster: "edge" }).facets;
    expect(f).toEqual({ clusters: ["edge", "tiger"], namespaces: ["osg", "svc"], types: ["http", "loadbalancer"], software: ["tomcat"] });
  });

  test("components without a version land in versionUnknown", () => {
    saveScanSuccess(
      db,
      idOf("edge/svc/Deployment/cache"),
      {
        model: "qwen3",
        contextHash: "h",
        digests: {},
        output: {
          summary: "Cache",
          components: [{ container: "c", name: "tomcat", displayName: "Tomcat", version: null, role: "server", evidence: "x", confidence: "low", unverified: false }],
        },
        startedAt: T0,
        finishedAt: T0,
      },
      86_400_000,
    );
    const r = getInventory(db, { q: "tomcat<9.0.90" });
    expect(r.versionUnknown.map((x) => x.key)).toEqual(["edge/svc/Deployment/cache"]);
  });

  test("empty database", () => {
    const empty = openDb(":memory:");
    const r = getInventory(empty, {});
    expect(r.rows).toEqual([]);
    expect(r.header).toMatchObject({ total: 0, scanned: 0, queued: 0, renderErrors: 0 });
    expect(r.header.commitSha).toBeUndefined();
  });

  test("failed scans do not count as scanned", () => {
    saveScanFailure(db, idOf("edge/svc/Deployment/cache"), { error: "x", startedAt: T0, finishedAt: T0 });
    expect(getInventory(db, {}).header.scanned).toBe(1);
  });
});

describe("inventory for the redesigned results", () => {
  test("coverage, scanned flag, scan errors, software facet and missing sources", () => {
    saveScanFailure(db, idOf("edge/svc/Deployment/cache"), { error: "registry unreachable", startedAt: T0, finishedAt: T0 });
    setState(db, "scan_disabled", "NRP_MODEL is not set");
    const r = getInventory(db, {}, T0);
    expect(r.header).toMatchObject({ total: 2, scanned: 1, notScannable: 0, scanDisabled: "NRP_MODEL is not set" });
    const cache = r.rows.find((x) => x.key === "edge/svc/Deployment/cache")!;
    expect(cache).toMatchObject({ scanned: false, lastScanError: "registry unreachable" });
    expect(r.rows.find((x) => x.key === "tiger/osg/Ingress/a/a.org")).toMatchObject({ scanned: true, lastScanError: null });
    expect(r.facets.software).toEqual(["tomcat"]);
    expect(r.missing).toEqual([{ cluster: "tiger", namespace: "x", path: "manifests/x", stage: "kustomize", message: "bad" }]);
  });

  test("a version search reports buckets and how the query was read", () => {
    const r = getInventory(db, { q: "tomcat<9.0.90 nosuchapp:1" }, T0);
    expect(r.query).toEqual({
      text: [],
      components: [
        { name: "tomcat", op: "<", version: "9.0.90" },
        { name: "nosuchapp", op: ":", version: "1" },
      ],
      unidentified: ["nosuchapp"],
    });
    expect(r.notChecked).toEqual([]);
  });

  test("slimEndpoint keeps what the table shows and drops env values and ConfigMap data", () => {
    const ep = getInventory(db, {}, T0).rows[1];
    ep.backend.workloads = [
      {
        kind: "Deployment",
        name: "a",
        containers: [
          {
            name: "app",
            image: "app:1",
            primary: true,
            ports: [{ containerPort: 80 }],
            env: [{ name: "TOKEN", value: "hunter2" }],
            mounts: [{ mountPath: "/etc/app", configMap: "cfg", configMapData: { "app.conf": "password=x" } }],
            command: ["/app"],
          },
        ],
      },
    ];
    const slim = slimEndpoint(ep);
    expect(JSON.stringify(slim)).not.toContain("hunter2");
    expect(JSON.stringify(slim)).not.toContain("password=x");
    const c = slim.backend.workloads[0].containers[0];
    expect(c).toMatchObject({ name: "app", image: "app:1", command: ["/app"], mounts: [{ mountPath: "/etc/app", configMap: "cfg" }] });
    expect(c.env).toEqual([]);
  });
});

describe("export", () => {
  test("CSV has one row per endpoint with the verdict bucket, software and a source link", () => {
    const inv = getInventory(db, { q: "tomcat<9.0.90" }, T0);
    const csv = toCsv(inv, { repoUrl: "https://github.com/o/r", commitSha: "abc123" });
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toBe(
      "verdict,address,hosts,ports,type,cluster,namespace,software,matched,confidence,evidence,image,source,scanned_at,model,notes",
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("confirmed,https://a.org,tiger/osg/Ingress/a/a.org,,http,tiger,osg,"); // fixture hosts = key
    expect(lines[1]).toContain("tomcat 9.0.85");
    expect(lines[1]).toContain("https://github.com/o/r/tree/abc123/manifests/production");
  });

  test("CSV escapes commas, quotes and newlines and neutralizes formula injection", () => {
    const inv = getInventory(db, {}, T0);
    inv.rows[1].summary = 'say "hi", ok';
    inv.rows[1].components[0].evidence = "=HYPERLINK(\"http://evil\")\nline2";
    const csv = toCsv(inv, {});
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")\nline2"`);
  });

  test("JSON carries the buckets and the query", () => {
    const inv = getInventory(db, { q: "tomcat<9.0.90" }, T0);
    const j = JSON.parse(toJson(inv, { repoUrl: "https://github.com/o/r", commitSha: "abc123" }));
    expect(j.query.components[0]).toEqual({ name: "tomcat", op: "<", version: "9.0.90" });
    expect(j.confirmed[0]).toMatchObject({ address: "https://a.org", software: [{ name: "tomcat", version: "9.0.85" }] });
    expect(j.confirmed[0].source).toBe("https://github.com/o/r/tree/abc123/manifests/production");
    expect(JSON.stringify(j)).not.toContain("configMapData");
  });
});

describe("getStatus", () => {
  test("latest run's roots and errors, failed scans, queue reasons, worker state", () => {
    const run2 = startSyncRun(db, "def456", "cfg", "2026-11-19T01:00:00.000Z");
    recordRoots(db, run2, [{ cluster: "tiger", namespace: "osg", path: "manifests/production", origin: "entrypoint", status: "failed" }]);
    recordRenderErrors(db, run2, [
      { cluster: "tiger", namespace: "osg", path: "manifests/production", stage: "kustomize", message: "boom" },
      { cluster: "tiger", namespace: "osg", path: "x", stage: "hop", object: "Kustomization/k", message: "not followed: elsewhere" },
    ]);
    finishSyncRun(db, run2, { status: "ok", rootsOk: 0, rootsFailed: 1 }, "2026-11-19T01:00:00.000Z");
    saveScanFailure(db, idOf("edge/svc/Deployment/cache"), { error: "registry down", startedAt: T0, finishedAt: T0 });
    setState(db, "scan_disabled", "NRP_MODEL is not set");
    setState(db, "rate_limited_until", "2026-11-19T02:00:00.000Z");

    const st = getStatus(db, "2026-11-20T12:00:00.000Z");
    expect(st.syncRuns.map((r) => r.commitSha)).toEqual(["def456", "abc123"]);
    expect(st.syncRuns[0]).toMatchObject({ status: "ok", rootsOk: 0, rootsFailed: 1 });
    expect(st.roots).toEqual([{ cluster: "tiger", namespace: "osg", path: "manifests/production", origin: "entrypoint", status: "failed" }]);
    expect(st.renderErrors.map((e) => e.message)).toEqual(["boom", "not followed: elsewhere"]);
    expect(st.renderErrors[1].object).toBe("Kustomization/k");
    expect(st.failedScans).toEqual([{ key: "edge/svc/Deployment/cache", error: "registry down", at: T0, failures: 1 }]);
    expect(st.queue).toEqual([
      { key: "edge/svc/Deployment/cache", reason: "never" },
      { key: "tiger/osg/Ingress/a/a.org", reason: "stale" },
    ]);
    expect(st.scanDisabled).toBe("NRP_MODEL is not set");
    expect(st.rateLimitedUntil).toBe("2026-11-19T02:00:00.000Z");
  });

  test("empty database", () => {
    const st = getStatus(openDb(":memory:"));
    expect(st).toEqual({
      syncRuns: [],
      roots: [],
      renderErrors: [],
      failedScans: [],
      queue: [],
      scanDisabled: null,
      rateLimitedUntil: null,
      lastSyncError: null,
      backup: null,
    });
  });
});

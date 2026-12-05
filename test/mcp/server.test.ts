/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openDb, type DB } from "@/lib/db/db";
import { upsertEndpoints } from "@/lib/db/endpoints";
import { createServer, openInventoryDb } from "@/mcp/server";
import { KEYS, T0, buildInventory, rec } from "./fixture";

async function connect(db: DB) {
  const server = createServer(db);
  const client = new Client({ name: "test", version: "0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as any;
    const text = r.content[0].text as string;
    return { isError: Boolean(r.isError), text, body: r.isError ? undefined : JSON.parse(text) };
  };
  return { client, server, call, close: () => client.close() };
}

const keys = (rows: { key: string }[]) => rows.map((r) => r.key);

let db: DB;
let mcp: Awaited<ReturnType<typeof connect>>;

beforeEach(async () => {
  db = openDb(":memory:");
  buildInventory(db);
  mcp = await connect(db);
});

afterEach(async () => {
  await mcp.close();
  db.close();
});

describe("tools/list", () => {
  test("four read-only tools whose descriptions teach the query language and the unverified flag", async () => {
    const { tools } = await mcp.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_endpoint", "inventory_status", "search_inventory", "software_versions"]);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
    const search = tools.find((t) => t.name === "search_inventory")!;
    expect(search.description).toContain("= != < <= > >= :");
    expect(search.description).toContain("AND");
    for (const name of ["search_inventory", "get_endpoint", "software_versions"]) {
      expect(tools.find((t) => t.name === name)!.description).toContain("unverified has no cited evidence");
    }
    expect(mcp.client.getInstructions()).toContain("Read-only");
  });
});

describe("search_inventory", () => {
  test("a version query splits rows into confirmed, version unknown and not checked", async () => {
    const { body } = await mcp.call("search_inventory", { query: "tomcat<9.0.90" });
    expect(body.query).toEqual({ text: [], components: [{ name: "tomcat", op: "<", version: "9.0.90" }], unidentified: [] });
    expect(keys(body.confirmed.rows)).toEqual([KEYS.confirmed]);
    expect(keys(body.versionUnknown.rows).sort()).toEqual([KEYS.noVersion, KEYS.unverified].sort());
    expect(keys(body.notChecked.rows)).toEqual([KEYS.unscanned]);
    expect(body.endpoints).toBeUndefined();
    expect(body.coverage).toMatchObject({ commitSha: "abc123", syncedAt: T0, total: 5, scanned: 4, renderErrors: 1 });
    expect(body.missingSources).toEqual([
      { cluster: "tiger", namespace: "broken", path: "manifests/broken", stage: "kustomize", message: "no such file" },
    ]);
    const row = body.confirmed.rows[0];
    expect(row.software).toContainEqual({ name: "tomcat", version: "9.0.85", role: "server", confidence: "high", unverified: false });
    expect(row.software[0].evidence).toBeUndefined();
    expect(row.source).toBe("https://github.com/opensciencegrid/tiger-osg-config/tree/abc123/manifests/production");
    const unverified = body.versionUnknown.rows.find((r: any) => r.key === KEYS.unverified);
    expect(unverified.software[0]).toMatchObject({ version: "9.0.80", unverified: true });
  });

  test("without a software term every match is listed; filters and the limit apply", async () => {
    const all = (await mcp.call("search_inventory", {})).body;
    expect(all.confirmed).toBeUndefined();
    expect(all.endpoints.total).toBe(5);
    expect(all.facets.clusters).toEqual(["edge", "tiger"]);
    expect(all.note).toBeUndefined();

    const cut = (await mcp.call("search_inventory", { limit: 2 })).body;
    expect(cut.endpoints).toMatchObject({ total: 5, truncated: true });
    expect(cut.endpoints.rows).toHaveLength(2);
    expect(cut.note).toContain("2 rows");

    expect(keys((await mcp.call("search_inventory", { cluster: "edge" })).body.endpoints.rows)).toEqual([KEYS.unscanned]);
    expect(keys((await mcp.call("search_inventory", { query: "e.example.org" })).body.endpoints.rows)).toEqual([KEYS.nginx]);
    expect(keys((await mcp.call("search_inventory", { query: "nginx:1.25" })).body.confirmed.rows)).toEqual([KEYS.nginx]);
  });

  test("software no scan has identified is reported", async () => {
    const { body } = await mcp.call("search_inventory", { query: "jetty>=9" });
    expect(body.query.unidentified).toEqual(["jetty"]);
    expect(body.confirmed.total).toBe(0);
  });

  test("a bad limit is rejected", async () => {
    const r = await mcp.call("search_inventory", { limit: 0 });
    expect(r.isError).toBe(true);
  });
});

describe("get_endpoint", () => {
  test("returns evidence, confidence, the scan and the workloads without env values", async () => {
    const { body } = await mcp.call("get_endpoint", { key: KEYS.confirmed });
    expect(body).toMatchObject({ key: KEYS.confirmed, model: "qwen3", scannedAt: T0, scanned: true, lastScanError: null, digests: { app: "sha256:abc" } });
    expect(body.software).toContainEqual({
      container: "app",
      name: "tomcat",
      displayName: "Apache Tomcat",
      version: "9.0.85",
      role: "server",
      evidence: "tomcat evidence",
      confidence: "high",
      unverified: false,
    });
    const container = body.backend.workloads[0].containers[0];
    expect(container.image).toBe("img:1");
    expect(container.env).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("hunter2");
    expect(JSON.stringify(body)).not.toContain("secret=1");
  });

  test("shows the latest scan error", async () => {
    const { body } = await mcp.call("get_endpoint", { key: KEYS.nginx });
    expect(body).toMatchObject({ lastScanError: "registry timeout", scanFailures: 1 });
  });

  test("an unknown key is a tool error, and the server keeps serving", async () => {
    const r = await mcp.call("get_endpoint", { key: "nope/nope" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('No endpoint with key "nope/nope"');
    expect((await mcp.call("get_endpoint", { key: KEYS.nginx })).isError).toBe(false);
  });
});

describe("software_versions", () => {
  test("every version, newest first, with version-unknown and unchecked endpoints", async () => {
    const { body } = await mcp.call("software_versions", { name: "Tomcat" });
    expect(body).toMatchObject({ name: "tomcat", identified: true, displayNames: ["Apache Tomcat"] });
    expect(body.versions.map((v: any) => v.version)).toEqual(["9.0.85", "9.0.80"]);
    expect(body.versions[0].endpoints).toEqual([
      { key: KEYS.confirmed, address: "https://a.example.org", cluster: "tiger", namespace: "osg", container: "app", confidence: "high", unverified: false, confirmed: true },
    ]);
    expect(body.versions[1].endpoints[0]).toMatchObject({ key: KEYS.unverified, unverified: true, confirmed: false });
    expect(keys(body.versionUnknown)).toEqual([KEYS.noVersion]);
    expect(body.notChecked).toEqual([
      { key: KEYS.unscanned, address: "d.example.org", cluster: "edge", namespace: "svc", image: "docker.io/library/tomcat:9" },
    ]);
    expect(body.similar).toBeUndefined();
  });

  test("an unknown name suggests similar ones", async () => {
    const { body } = await mcp.call("software_versions", { name: "tomcat9" });
    expect(body).toMatchObject({ identified: false, versions: [], similar: ["tomcat"] });
  });
});

describe("inventory_status", () => {
  test("sync, render errors, failed scans and the scan-disabled reason", async () => {
    const { body } = await mcp.call("inventory_status");
    expect(body.syncRuns[0]).toMatchObject({ commitSha: "abc123", status: "ok", rootsFailed: 1 });
    expect(body.roots.ok).toBe(1);
    expect(body.roots.failed).toEqual([{ cluster: "tiger", namespace: "broken", path: "manifests/broken", origin: "entrypoint", status: "failed" }]);
    expect(body.renderErrors).toHaveLength(1);
    expect(body.failedScans).toEqual([{ key: KEYS.nginx, error: "registry timeout", at: T0, failures: 1 }]);
    expect(body.scanDisabled).toBe("NRP_MODEL is not set");
    expect(body.coverage.total).toBe(5);
  });
});

describe("openInventoryDb", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-db-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a snapshot copy (rollback journal) opens read-only and cannot be written", async () => {
    const live = openDb(path.join(dir, "live.db"));
    buildInventory(live);
    const snap = path.join(dir, "snapshot.db");
    await live.backup(snap);
    live.close();
    const copy = new Database(snap);
    copy.pragma("journal_mode = DELETE");
    copy.close();
    const before = fs.readFileSync(snap);

    const ro = openInventoryDb(snap);
    expect(ro.readonly).toBe(true);
    expect(() => ro.prepare("INSERT INTO worker_state (key, value) VALUES ('a', 'b')").run()).toThrow(/readonly|query_only/i);
    expect(() => ro.exec("DELETE FROM endpoints")).toThrow();
    const c = await connect(ro);
    const { body } = await c.call("search_inventory", { query: "tomcat<9.0.90" });
    expect(keys(body.confirmed.rows)).toEqual([KEYS.confirmed]);
    await c.close();
    ro.close();

    expect(fs.readFileSync(snap).equals(before)).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(["live.db", "snapshot.db"]);
  });

  test("a live worker database (WAL) opens read-only and sees the worker's later writes", async () => {
    const file = path.join(dir, "inventory.db");
    const live = openDb(file);
    buildInventory(live);
    const ro = openInventoryDb(file);
    const c = await connect(ro);
    expect((await c.call("search_inventory", {})).body.endpoints.total).toBe(5);
    upsertEndpoints(live, [rec("tiger/osg/Ingress/f/f.example.org")], T0);
    expect((await c.call("search_inventory", {})).body.endpoints.total).toBe(6);
    expect(() => ro.prepare("DELETE FROM endpoints").run()).toThrow();
    await c.close();
    ro.close();
    live.close();
  });

  // Root ignores directory permissions (the Docker test target runs as root).
  test.skipIf(process.getuid?.() === 0)("a WAL database in a read-only directory fails with a clear reason", () => {
    const file = path.join(dir, "inventory.db");
    openDb(file).close();
    fs.chmodSync(dir, 0o555);
    try {
      expect(() => openInventoryDb(file)).toThrow(/WAL mode.*snapshot copy/);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  test("a missing file or a database that is not an inventory fails clearly", () => {
    expect(() => openInventoryDb(path.join(dir, "missing.db"))).toThrow(/no inventory database/);
    const other = path.join(dir, "other.db");
    const o = new Database(other);
    o.exec("CREATE TABLE t (x)");
    o.close();
    expect(() => openInventoryDb(other)).toThrow(/not an inventory database/);
    const junk = path.join(dir, "junk.db");
    fs.writeFileSync(junk, "not sqlite at all, just some text that is long enough to have a header");
    expect(() => openInventoryDb(junk)).toThrow();
  });
});

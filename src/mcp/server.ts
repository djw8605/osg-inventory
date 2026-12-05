import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import pkg from "../../package.json";
import { openDb, type DB } from "../lib/db/db";
import { getInventory, getStatus, listEndpointViews, type EndpointView } from "../lib/db/read";
import { jsonRow, type ExportContext } from "../lib/export";
import { mentions, trusted } from "../lib/search";
import { getState, lastSuccessfulSync } from "../lib/db/syncRuns";
import { compareVersions } from "../lib/versions";
import { slimEndpoint } from "../lib/view";

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 500;

/**
 * Opens an inventory database for reading only: a live worker database (WAL) or a snapshot copy.
 * Throws when the file is missing or is not an inventory database.
 */
export function openInventoryDb(file: string): DB {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`no inventory database at ${abs}`);
  const db = openDb(abs, { readonly: true });
  let isInventory: boolean;
  try {
    db.pragma("query_only = ON");
    isInventory = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='endpoints'").get() !== undefined;
  } catch (e) {
    db.close();
    // Reading a WAL database means creating its -wal and -shm files when they are not there yet.
    if (isWal(abs)) {
      throw new Error(
        `cannot read ${abs}: it is in WAL mode and SQLite cannot create its -wal/-shm files beside it ` +
          `(${e instanceof Error ? e.message : String(e)}); make the directory writable or use a snapshot copy`,
      );
    }
    throw e;
  }
  if (!isInventory) {
    db.close();
    throw new Error(`${abs} is not an inventory database (no endpoints table)`);
  }
  return db;
}

/** The SQLite header's read and write format versions are 2 for a WAL database. */
function isWal(file: string): boolean {
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, "r");
  try {
    return fs.readSync(fd, header, 0, 20, 0) === 20 && header[18] === 2 && header[19] === 2;
  } finally {
    fs.closeSync(fd);
  }
}

const QUERY_HELP =
  "Space-separated terms, all must match (AND). `name<op>version` filters software, op one of " +
  "= != < <= > >= : (`:` is a prefix: nginx:1.25 is any 1.25.x), e.g. tomcat<9.0.90, pelican>=7.10. " +
  "Any other term matches address, host, cluster, namespace, image, summary or software name.";

const UNVERIFIED_HELP =
  "A version marked unverified has no cited evidence; unverified and low-confidence versions count as version unknown.";

const INSTRUCTIONS =
  "Read-only view of the OSG inventory: every externally reachable endpoint defined in OSG's GitOps " +
  "repository and the software versions behind it, found by reading container images. " +
  "Start with search_inventory; use get_endpoint for evidence, software_versions for one product " +
  `across the inventory, inventory_status for sync and scan health. ${UNVERIFIED_HELP}`;

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/** An endpoint as a search result: the export's JSON row without evidence text or digests. */
function compactRow(ep: EndpointView, ctx: ExportContext) {
  const r = jsonRow(ep, ctx);
  return {
    key: r.key,
    address: r.address,
    hosts: r.hosts,
    ports: r.ports,
    type: r.type,
    cluster: r.cluster,
    namespace: r.namespace,
    summary: r.summary,
    software: r.software.map((c) => ({
      name: c.name,
      version: c.version,
      role: c.role,
      confidence: c.confidence,
      unverified: c.unverified,
    })),
    image: r.image,
    source: r.source,
    scannedAt: r.scannedAt,
    notes: r.notes,
  };
}

function group(rows: EndpointView[], limit: number, ctx: ExportContext) {
  const shown = rows.slice(0, limit).map((r) => compactRow(r, ctx));
  return rows.length > limit ? { total: rows.length, truncated: true, rows: shown } : { total: rows.length, rows: shown };
}

function brief(ep: EndpointView) {
  return { key: ep.key, address: ep.address, cluster: ep.cluster, namespace: ep.namespace };
}

type Brief = ReturnType<typeof brief>;

interface VersionedEndpoint extends Brief {
  container: string;
  confidence: string;
  unverified: boolean;
  /** Counted as a confirmed match by search_inventory. */
  confirmed: boolean;
}

/** Where source links point: the repository at the last successful sync. */
function exportContext(db: DB): ExportContext {
  return { repoUrl: getState(db, "repo_url") ?? undefined, commitSha: lastSuccessfulSync(db)?.commitSha };
}

export function createServer(db: DB): McpServer {
  const server = new McpServer({ name: "osg-inventory", version: pkg.version }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "search_inventory",
    {
      title: "Search the inventory",
      description:
        "Search endpoints like the inventory web page. " +
        QUERY_HELP +
        " With a software term, results split into confirmed (a trusted version satisfies it), versionUnknown " +
        "(runs it, version missing or not trusted) and notChecked (never scanned, image or name mentions it); " +
        "without one, all matching endpoints are listed. query.unidentified names software no scan has found. " +
        "missingSources failed to render, so their endpoints are absent. " +
        UNVERIFIED_HELP,
      inputSchema: {
        query: z.string().optional().describe("Search terms, e.g. `tomcat<9.0.90 osdf`. Empty lists everything."),
        cluster: z.string().optional().describe("Exact cluster name (see facets.clusters)."),
        namespace: z.string().optional().describe("Exact namespace (see facets.namespaces)."),
        type: z.string().optional().describe("Endpoint type: http, tcp, loadbalancer or host."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .optional()
          .describe(`Rows per group (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`),
      },
      annotations: READ_ONLY,
    },
    async ({ query, cluster, namespace, type, limit }) => {
      const inv = getInventory(db, { q: query, cluster, namespace, type });
      const ctx: ExportContext = { repoUrl: inv.header.repoUrl, commitSha: inv.header.commitSha };
      const n = limit ?? DEFAULT_LIMIT;
      const groups =
        inv.query.components.length === 0
          ? { endpoints: group(inv.rows, n, ctx) }
          : {
              confirmed: group(inv.rows, n, ctx),
              versionUnknown: group(inv.versionUnknown, n, ctx),
              notChecked: group(inv.notChecked, n, ctx),
            };
      const truncated = Object.values(groups).some((g) => "truncated" in g);
      return text({
        coverage: inv.header,
        query: inv.query,
        ...groups,
        ...(truncated ? { note: `Groups are cut at ${n} rows; narrow the search or raise limit (max ${MAX_LIMIT}).` } : {}),
        missingSources: inv.missing,
        facets: inv.facets,
      });
    },
  );

  server.registerTool(
    "get_endpoint",
    {
      title: "Get one endpoint",
      description:
        "One endpoint in full by key (from search_inventory): every software component with its evidence, " +
        "confidence and unverified flag, the scan time and model, the last scan error, and the backing " +
        "workloads (images, commands, ports). " +
        UNVERIFIED_HELP,
      inputSchema: { key: z.string().min(1).describe("Endpoint key, e.g. tiger/osg/Ingress/web/web.example.org.") },
      annotations: READ_ONLY,
    },
    async ({ key }) => {
      const ep = listEndpointViews(db).find((e) => e.key === key);
      if (!ep) throw new Error(`No endpoint with key ${JSON.stringify(key)}. Find keys with search_inventory.`);
      const full = slimEndpoint(ep);
      return text({
        ...jsonRow(full, exportContext(db)),
        software: full.components,
        paths: full.detail.paths,
        tls: full.detail.tls,
        sourceKind: full.sourceKind,
        sourceName: full.sourceName,
        sourcePath: full.sourcePath,
        rootChain: full.rootChain ?? [],
        scanned: full.scanned,
        lastScannedAt: full.lastScannedAt,
        lastScanError: full.lastScanError,
        scanFailures: full.scanFailures,
        nextScanAt: full.nextScanAt,
        needsRescan: full.needsRescan,
        firstSeen: full.firstSeen,
        lastSeen: full.lastSeen,
        backend: full.backend,
      });
    },
  );

  server.registerTool(
    "software_versions",
    {
      title: "Versions of one piece of software",
      description:
        "Every version of one piece of software across the inventory (newest first) and the endpoints " +
        "running each, plus endpoints running it with no version (versionUnknown) and unscanned endpoints " +
        "whose image or name mentions it (notChecked). Each endpoint carries confidence and unverified. " +
        UNVERIFIED_HELP,
      inputSchema: {
        name: z.string().min(1).describe("Software name as search_inventory uses it, e.g. tomcat, nginx, pelican."),
      },
      annotations: READ_ONLY,
    },
    async ({ name }) => {
      const want = name.trim().toLowerCase();
      const all = listEndpointViews(db);
      const byVersion = new Map<string, VersionedEndpoint[]>();
      const displayNames = new Set<string>();
      const versionUnknown: (Brief & { reason: string })[] = [];
      const notChecked: (Brief & { image: string | null })[] = [];
      for (const ep of all) {
        if (!ep.scanned) {
          if (mentions(ep, want)) notChecked.push({ ...brief(ep), image: ep.primaryImage ?? null });
          continue;
        }
        const same = ep.components.filter((c) => c.name.toLowerCase() === want);
        if (same.length === 0 && mentions(ep, want)) {
          versionUnknown.push({ ...brief(ep), reason: "not listed by the scan, but the image or name mentions it" });
        }
        for (const c of same) {
          displayNames.add(c.displayName);
          if (c.version === null) {
            versionUnknown.push({ ...brief(ep), reason: `no version found (${c.container})` });
            continue;
          }
          const list = byVersion.get(c.version) ?? [];
          list.push({
            ...brief(ep),
            container: c.container,
            confidence: c.confidence,
            unverified: c.unverified,
            confirmed: trusted(c),
          });
          byVersion.set(c.version, list);
        }
      }
      const versions = [...byVersion]
        .sort(([a], [b]) => compareVersions(b, a) || a.localeCompare(b))
        .map(([version, endpoints]) => ({ version, endpoints }));
      const found = displayNames.size > 0;
      const similar = found
        ? undefined
        : [...new Set(all.flatMap((e) => e.components.map((c) => c.name)))]
            .filter((n) => n.toLowerCase().includes(want) || want.includes(n.toLowerCase()))
            .sort();
      return text({
        name: want,
        identified: found,
        displayNames: [...displayNames].sort(),
        versions,
        versionUnknown,
        notChecked,
        ...(similar ? { similar } : {}),
      });
    },
  );

  server.registerTool(
    "inventory_status",
    {
      title: "Inventory status",
      description:
        "Health of the inventory: coverage counts, the latest sync runs and sync error, entry points that " +
        "failed, render errors (their endpoints are missing), failed scans, the scan queue, and why " +
        "scanning is off if it is.",
      annotations: READ_ONLY,
    },
    async () => {
      const s = getStatus(db);
      const header = getInventory(db, { q: "" }).header;
      return text({
        coverage: header,
        syncRuns: s.syncRuns.slice(0, 5),
        lastSyncError: s.lastSyncError,
        roots: {
          ok: s.roots.filter((r) => r.status === "ok").length,
          failed: s.roots.filter((r) => r.status === "failed"),
        },
        renderErrors: s.renderErrors,
        failedScans: s.failedScans,
        scanQueue: { due: header.queued, next: s.queue },
        scanDisabled: s.scanDisabled,
        rateLimitedUntil: s.rateLimitedUntil,
      });
    },
  );

  return server;
}

import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { DB } from "../lib/db/db";
import { createServer, openInventoryDb } from "./server";

// stdout carries the MCP protocol: route any stray console output to stderr.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

const USAGE = `Usage: osg-inventory-mcp [--db <path>]

Serves an osg-inventory SQLite database, read-only, as an MCP server on stdio.
The database is --db, else $DB_PATH, else data/inventory.db.`;

function main(): void {
  let values: { db?: string; help?: boolean };
  try {
    ({ values } = parseArgs({ options: { db: { type: "string" }, help: { type: "boolean", short: "h" } } }));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n${USAGE}\n`);
    process.exit(2);
  }
  if (values.help) {
    process.stderr.write(`${USAGE}\n`);
    return;
  }
  const file = values.db ?? process.env.DB_PATH ?? "data/inventory.db";
  let db: DB;
  try {
    db = openInventoryDb(file);
  } catch (e) {
    process.stderr.write(`osg-inventory-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
  const server = createServer(db);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.close().finally(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
  server.connect(new StdioServerTransport()).catch((e) => {
    process.stderr.write(`osg-inventory-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}

main();

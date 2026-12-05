import { defineConfig } from "tsup";

// The worker and the MCP server each ship as one self-contained file so the runtime image needs
// no node_modules of its own: only better-sqlite3 (a native module, already present in Next's
// standalone output) stays external.
export default defineConfig({
  entry: {
    "worker/cli": "src/worker/cli.ts",
    "scripts/seed-config": "src/scripts/seed-config.ts",
    "mcp/cli": "src/mcp/cli.ts",
  },
  format: ["cjs"],
  platform: "node",
  target: "node22",
  outDir: "dist",
  // Bundle every dependency except the native module (noExternal would otherwise win over external).
  noExternal: [/^(?!better-sqlite3$).*/],
  external: ["better-sqlite3"],
  splitting: false,
  clean: true,
  outExtension: () => ({ js: ".cjs" }),
});

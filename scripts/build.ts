// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Build script — two entry points (#99), same target/flags, different externals:
 *
 *  - `dist/four-opencode-jira.js` — the opencode plugin (`main` / `./server`).
 *    Externals stay `["@opencode-ai/*", "@opencode/plugin"]`, i.e. the opencode
 *    host provides `@opencode-ai/plugin` (and zod) exactly as before #99. The
 *    plugin output keeps its previous dependency shape and size.
 *  - `dist/mcp.js` — the stdio MCP server (`./mcp`). Only `@opencode/plugin` is
 *    external here (which this entry never imports), so `@opencode-ai/plugin`
 *    and with it zod ARE bundled: there is no host to provide them, and the tool
 *    schemas and the schema→JSON-Schema conversion must run on one zod instance,
 *    or every `.describe()` disappears (SPIKE-s2 constraint 1).
 *
 * The bundles run LAST so they win over the `tsc` output for the same paths.
 */

import { rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });

// 1. TUI build: tsc preserves JSX → .jsx + .d.ts
await Bun.$`bunx tsc`;

// 2. Bundles: plugin + MCP entry, built after tsc so they win.
const entries = [
  {
    label: "plugin",
    entrypoint: "src/four-opencode-jira.ts",
    // Unchanged from pre-#99: the opencode host provides these.
    external: ["@opencode-ai/*", "@opencode/plugin"],
  },
  {
    label: "mcp",
    entrypoint: "src/mcp.ts",
    // No host: @opencode-ai/plugin + zod must be bundled (one zod instance).
    external: ["@opencode/plugin"],
  },
] as const;

for (const { label, entrypoint, external } of entries) {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    outdir: "dist",
    target: "bun",
    format: "esm",
    external: [...external],
    minify: process.env.NODE_ENV === "production",
  });

  if (!result.success) {
    for (const log of result.logs) console.error(log);
    console.error(`build failed: ${entrypoint}`);
    process.exit(1);
  }

  for (const out of result.outputs) {
    console.log(`  ${label}: ${out.path.padEnd(38)} ${(out.size / 1024).toFixed(2)} KB`);
  }
}

for (const f of ["dist/tui.jsx", "dist/tui.d.ts", "dist/four-opencode-jira.d.ts", "dist/mcp.d.ts"]) {
  const file = Bun.file(f);
  if (await file.exists()) {
    const size = (await file.arrayBuffer()).byteLength;
    console.log(`  ${f.padEnd(46)} ${(size / 1024).toFixed(2)} KB`);
  }
}
console.log(`\n✅ Built (tsc TUI + Bun bundles: plugin, mcp)`);

#!/usr/bin/env bash
#
# Offline live-check for issue #49 (V2/V1 dual entrypoint).
#
# USER-RUN, SELF-CONTAINED, OFFLINE. This script never reads or writes opencode
# configuration. It builds dist from src, then imports the built artifact and
# exercises both entrypoints (V1 `server`, V2 `setup`) against fake contexts.
#
# Usage: bash scripts/live-check-51.sh   (or ./scripts/live-check-51.sh)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v bun >/dev/null 2>&1; then
  echo "ERROR: bun is required but not installed." >&2
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "ERROR: node_modules missing. Run 'bun install' once (online) in $ROOT, then rerun this script." >&2
  exit 1
fi

echo "==> Building dist from src"
bun run build

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cat > "$TMP_DIR/check.ts" <<'EOF'
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const root = process.argv[2];
if (!root) {
  console.error("FAIL: missing repo root argument");
  process.exit(1);
}

const EXPECTED = [
  "jira_add_comment",
  "jira_assign_issue",
  "jira_create_issue",
  "jira_edit_description",
  "jira_extract_issue_key",
  "jira_get_create_meta",
  "jira_get_issue",
  "jira_get_transitions",
  "jira_search_issues",
  "jira_search_users",
  "jira_sync_progress",
  "jira_transition_issue",
  "jira_validate_config",
].sort();

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

const entry = pathToFileURL(join(root, "dist", "four-opencode-jira.js")).href;
const plugin = (await import(entry)).default as any;

if (!plugin) fail("default export missing");
if (plugin.id !== "four-opencode-jira") fail(`unexpected id: ${String(plugin.id)}`);
if (typeof plugin.setup !== "function") fail("setup is not a function");
if (typeof plugin.server !== "function") fail("server is not a function");
console.log("default export: id/setup/server OK");

const cwd = process.cwd();

// ── V1 entrypoint ──────────────────────────────────────────────────────────
const v1 = await plugin.server({
  client: {},
  directory: cwd,
  worktree: cwd,
  project: { worktree: cwd },
});
const v1Names = Object.keys(v1.tool ?? {}).sort();
const hookKeys = Object.keys(v1).filter((key) => key !== "tool").sort();
console.log(`V1 tools (${v1Names.length}): ${v1Names.join(", ")}`);
console.log(`V1 hook keys: ${hookKeys.join(", ")}`);
if (JSON.stringify(hookKeys) !== JSON.stringify(["dispose", "tool.execute.after"])) {
  fail(`V1 hook keys differ: ${hookKeys.join(", ")}`);
}
if (v1Names.length !== 13) fail(`V1 registered ${v1Names.length} tools, expected 13`);
if (JSON.stringify(v1Names) !== JSON.stringify(EXPECTED)) {
  fail("V1 tool names differ from the expected list");
}

// ── V2 entrypoint ──────────────────────────────────────────────────────────
const registered: any[] = [];
const hooks = new Map<string, any>();
const ctx = {
  location: {
    directory: cwd,
    project: { id: "live-check", directory: cwd, canonical: cwd },
  },
  tool: {
    async transform(callback: (editor: { add: (tool: any) => void }) => void) {
      callback({ add: (tool) => registered.push(tool) });
      return { dispose: async () => {} };
    },
    async hook(name: string, callback: any) {
      hooks.set(name, callback);
      return { dispose: async () => {} };
    },
  },
};

const cleanup = await plugin.setup(ctx);
const v2Names = registered.map((tool) => tool.name).sort();
const objectSchemas = registered.filter((tool) => tool.input && tool.input.type === "object").length;
console.log(`V2 tools (${v2Names.length}): ${v2Names.join(", ")}`);
console.log(`V2 schemas: ${objectSchemas}/${registered.length} object schemas`);

if (v2Names.length !== 13) fail(`V2 registered ${v2Names.length} tools, expected 13`);
if (JSON.stringify(v2Names) !== JSON.stringify(EXPECTED)) {
  fail("V2 tool names differ from the expected list");
}
for (const tool of registered) {
  if (!tool.input || tool.input.type !== "object") {
    fail(`${tool.name}: input is not an object schema`);
  }
  if ("$schema" in tool.input) fail(`${tool.name}: schema leaks $schema`);
}
if (!hooks.has("execute.after")) fail("V2 execute.after hook not registered");
if (typeof cleanup !== "function") {
  fail("V2 setup returned no cleanup/disposer function");
}
await cleanup();

console.log("OK: V1 + V2 entrypoints behave");
EOF

echo "==> Running offline V1+V2 entrypoint check"
bun "$TMP_DIR/check.ts" "$ROOT"

cat <<'TEXT'

────────────────────────────────────────────────────────────────────────────
What to look for on your OpenCode V1 (1.19.6)
────────────────────────────────────────────────────────────────────────────
1. The 13 jira_* tools appear in the tool list with identical names:
     jira_get_issue, jira_add_comment, jira_transition_issue,
     jira_extract_issue_key, jira_edit_description, jira_sync_progress,
     jira_validate_config, jira_assign_issue, jira_get_transitions,
     jira_search_users, jira_search_issues, jira_create_issue,
     jira_get_create_meta
2. jira_validate_config runs and reports the config-file check for
   <project>/.opencode/jira.json (plus env-var / API / transition checks).
3. No stray console output and no garbled TUI: the plugin writes nothing to
   stdout/stderr in normal operation.
4. A plugin-init line appears in ~/.cache/opencode/four-opencode-jira/*.jsonl
   ONLY when CC_DEBUG=true is set; with CC_DEBUG unset there is no log file
   activity.
────────────────────────────────────────────────────────────────────────────
TEXT

exit 0

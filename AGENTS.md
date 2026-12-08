# four-opencode-jira — AGENTS.md

Pointer to central standards: `~/ai-shared-rules/AGENTS.md` and meta-repo `four-bytes/opencode-plugins` AGENTS.md.

## Convention
- Source file: `src/four-opencode-jira.ts` (NOT `src/index.ts`)
- npm name: `@four-bytes/four-opencode-jira`
- License: Apache-2.0
- ESM, Bun-targeted, strict TypeScript

## Build Discipline (MANDATORY)
- EVERY code change ends with: version bump in `package.json` + `bun run build`
- No merge without current `dist/`
- `dist/` is gitignored, freshly built on `npm publish`

## Standards
`~/ai-shared-rules/AGENTS.md`

## This Plugin
- Plugin name: four-opencode-jira
- Description: Jira REST API integration tools for opencode agents — 15 tools (get_issue, add_comment, transition, extract_key, edit_description, sync_progress, validate_config, assign, get_transitions, search_users, search_issues, create_issue, get_create_meta, sprint_list, sprint_assign), project-local .opencode/jira.json config, optional hook automation, TUI sidebar. Source: Perplexity P49.
- Status: v0.12.0 (P4, #61) — 15 tools; also a stdio MCP server via `exports["./mcp"]` → `dist/mcp.js` (read-only by default, `--root` mandatory).

## Workflow
Issues → Branch → PR → Merge (feature workflow)

- **Console logging:** Plugins MUST use `_client?.app?.log()` for all logging in plugin mode — `console.log` / `console.warn` / `console.error` is ONLY permitted for the initial startup `"init"` message. Console output in plugin mode breaks the terminal UI.

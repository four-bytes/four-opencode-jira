# @four-bytes/four-opencode-jira

> Jira REST API integration for opencode agents — 15 tools for issues, comments, transitions, assignment, and sprints with TUI sidebar.

[![npm](https://img.shields.io/npm/v/@four-bytes/four-opencode-jira)](https://www.npmjs.com/package/@four-bytes/four-opencode-jira)
[![license](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)
[![bun](https://img.shields.io/badge/runtime-bun-orange)](https://bun.sh)

## Why?

For opencode users who work with Jira — create, search, comment, and transition issues without leaving the terminal. Auto-detects issue keys from branch names. TUI sidebar shows current issue. All comments use ADF (Atlassian Document Format) for proper rendering in Jira Cloud.

## Quickstart

```bash
opencode plugin @four-bytes/four-opencode-jira -g
```

Or manually:

```json
// ~/.config/opencode/opencode.json
{ "plugin": ["file:///home/user/four-opencode-jira/"] }

// ~/.config/opencode/tui.json
{ "plugin": [["/home/user/four-opencode-jira", { "enabled": true, "sidebar": true }]] }
```

Restart opencode.

## Configuration

Create `.opencode/jira.json` in your project:

```json
{
  "projectKey": "PROJ",
  "baseUrl": "https://your-domain.atlassian.net",
  "email": "user@example.com",
  "apiToken": "your-api-token",
  "transitions": { "enabled": true }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `projectKey` | string | `"SESSION"` | Jira project key |
| `defaultIssueType` | string | `"Story"` | Issue type used by `jira_create_issue` when none is given |
| `assigneeAccountId` | string | — | Default Jira account id used by `jira_create_issue` when no assignee is passed (user search may be forbidden for the token) |
| `baseUrl` | string | env `JIRA_BASE_URL` | Jira Cloud URL (inline or env) |
| `email` | string | env `JIRA_EMAIL` | Account email (inline or env) |
| `apiToken` | string | env `JIRA_API_TOKEN` | API token from id.atlassian.com (inline or env) |
| `transitions.enabled` | boolean | `false` | Enable status transitions |
| `comments.enabled` | boolean | `true` | Enable auto-comments |
| `sprint.boardId` | number | — | Agile board id used as the default for the sprint tools |
| `profile` | string | `"write"` | Access profile: `read`/`diagnostic` block all mutations (reads stay allowed) |
| `http.timeoutMs` | number | `30000` | Per-request timeout in milliseconds |
| `http.readRetries` | number | `2` | Extra attempts for GET/read requests only (never mutations) |
| `cache.metadataTtlSeconds` | number | `300` | TTL for the targeted create-metadata cache; `0` disables it |

The legacy `workflow.currentSprint.boardId` is still read as a fallback;
`workflow.currentSprint.id` is obsolete and ignored.

Credentials priority: JSON file > environment variables.

Every request carries an explicit timeout. Network errors and `429`/`502`/`503`/`504`
responses are retried with exponential backoff for idempotent GETs only — mutations
are never retried blindly. Response bodies that feed an error or a debug log are
redacted before they leave the client.

## Tools

| Tool | Description |
|------|-------------|
| `jira_get_issue` | Read issue fields (status, summary, assignee, labels) |
| `jira_search_issues` | Search issues with JQL (text, status, assignee filters), cursor-paged |
| `jira_search_users` | Find users by name/email — returns account IDs for assignment; on a 403 it explains the missing scope and points to account-id assignment (an empty fallback after a 403 is reported as missing scope, not as "no users") |
| `jira_assign_issue` | Assign/unassign issue to user |
| `jira_add_comment` | Add ADF-formatted comment (supports Markdown → ADF conversion) |
| `jira_edit_description` | Edit an issue's description (Markdown → ADF; empty clears it) |
| `jira_transition_issue` | Transition issue to new status with fuzzy name matching |
| `jira_get_transitions` | List available transitions for an issue (read-only) |
| `jira_extract_issue_key` | Detect issue key from branch name, CWD, or text |
| `jira_sync_progress` | Post progress comment + optional status transition |
| `jira_validate_config` | Validate config file, credentials, API connectivity |
| `jira_create_issue` | Create a new issue (summary, markdown description, type, priority, labels, assignee, custom fields); assignee defaults to `assigneeAccountId`; priority is validated against the create metadata (sent by id when known, name otherwise); optionally moves it into a sprint via the Agile API |
| `jira_get_create_meta` | List required fields + allowed values (including priority values) for issue creation in a project/issue type |
| `jira_sprint_list` | List active/future (optionally closed) sprints for an Agile board (read-only) |
| `jira_sprint_assign` | Move issues into an active/future sprint via the Agile API, with per-issue verification; refuses closed sprints |

### `jira_add_comment` — ADF formatting

Comments support Markdown that auto-converts to ADF:

| Markdown | Renders as |
|---|---|
| `**bold**` | Bold text |
| `- item` | Bullet list |
| `1. item` | Ordered list |
| `# Heading` | Heading (levels 1-6) |
| `[text](url)` | Clickable link |
| `> quote` | Blockquote |
| `| col | col |` | Table |
| `---` | Horizontal rule |
| ` ```code``` ` | Code block |

## TUI Sidebar

Shows current Jira issue from git branch name. Clickable issue key opens in browser (Ctrl+click in terminal).

## MCP server (Claude Code and other clients)

All 15 tools exist in this MCP entry, but only the 8 read-only ones are served by
default; the 7 mutating tools appear only with `--allow-write`. The adapter lives
in this repo on purpose: the tool schemas and their Zod → JSON-Schema conversion
must share one `zod` instance, otherwise every `.describe()` silently disappears.
A group inside a multi-server plugin would serialise our schemas with a foreign
zod instance, so this server ships as its own entry (`exports["./mcp"]` →
`dist/mcp.js`).

```bash
# server mode: --root is mandatory
bun dist/mcp.js --root "$CLAUDE_PROJECT_DIR"

# what would be served in the current mode
bun dist/mcp.js --root "$CLAUDE_PROJECT_DIR" --list-tools

# opt in to writes (comment, assign, create, edit description, sync progress, transition, sprint assign)
bun dist/mcp.js --root "$CLAUDE_PROJECT_DIR" --allow-write
```

```jsonc
// .mcp.json — no credentials in this file
{
  "mcpServers": {
    "four-jira": {
      "command": "bun",
      "args": ["/path/to/four-opencode-jira/dist/mcp.js", "--root", "${CLAUDE_PROJECT_DIR}"]
    }
  }
}
```

Configuration and credentials are unchanged: config is read from
`<root>/.opencode/jira.json` and the secrets come from the environment variables
that file names (`baseUrlEnv`/`emailEnv`/`apiTokenEnv`, default `JIRA_BASE_URL`,
`JIRA_EMAIL`, `JIRA_API_TOKEN`) — they are never part of the MCP JSON. Read-only is
the default: the seven mutating tools are not registered at all, so they never appear
in `tools/list`. stdout carries JSON-RPC only; all diagnostics go to stderr.

## Contributing

PRs welcome! See [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
bun install
bun run build
bun test
```

**Requirements:** Bun >= 1.0, opencode with plugin support.

## License

Apache-2.0 — see [LICENSE](LICENSE)

---

> If this plugin saves you time, consider leaving a ⭐ on [GitHub](https://github.com/four-bytes/four-opencode-jira).

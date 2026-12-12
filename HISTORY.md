# Changelog

## [0.15.2] — 2026-12-12

### Fixed

- **The MCP handshake no longer misreports the version.** `SERVER_VERSION` in
  `src/mcp/server.ts` was a hand-synced literal that said `0.14.1`, so
  `serverInfo.version` was wrong for the last two releases (0.15.0, 0.15.1) —
  every client that logged the server version logged a stale one. The constant is
  now read from `package.json` (`import pkg from '../../package.json' with { type:
  'json' }`, `resolveJsonModule` in `tsconfig.json`), the same shape as
  four-opencode-git (#136). `Bun.build` inlines the JSON module into
  `dist/mcp.js`, so the bundle keeps reporting the right version even when it is
  vendored alone as `server/mcp.js` in four-jira, with no `package.json` beside
  it; a runtime file read would have failed exactly there. `tests/mcp-server-version.test.ts`
  pins it at both ends: the constant against `package.json`, the source against
  reintroducing a literal, and a live stdio `initialize` from a temp dir holding
  nothing but a copy of the bundle.

## [0.15.1] — 2026-12-10

### Fixed

- **The shutdown bound now caps the process, not just the exit code.** On the
  drain-timeout path `src/mcp.ts` only set `process.exitCode`, so the live handle
  a wedged `tools/call` owns (a pending Jira socket, a retry timer) kept the
  process alive past `SHUTDOWN_GRACE_MS` (5 s). After the best-effort flush the
  timeout path now arms an unref'd `FORCED_EXIT_MS` (300 ms) timer that calls
  `process.exit(1)`. It is armed on that path only: the success path still sets
  `process.exitCode`, because `process.exit()` there truncates stdout at 128 KiB
  (measured). `main()` takes an optional `MainOptions` (registry, `graceMs`,
  `forceExitMs`, `rootFs`), so the real entry can be run with a wedged tool in a
  child process.
- **The EOF tests rebuild from a walk, not a hand-kept list.** `ensureBundle()`
  in `tests/mcp-stdin-eof.test.ts` named six files and omitted
  `src/tool-registry.ts` (imported by `src/mcp/adapter.ts` and
  `src/mcp/server.ts`), so a change there ran against a stale `dist/mcp.js`. The
  input set is now every `src/**/*.ts` plus `package.json` and
  `scripts/build.ts`, derived by walking; tests pin the walk, the repo set and
  the import graph of `src/mcp.ts` and `src/mcp/*`.
- **The `--root` permission case no longer skips silently under root.**
  `assertRoot` takes an injectable filesystem accessor, so the denied path is
  tested unconditionally through the CLI; one real-`chmod` test stays and prints
  an explicit skip message when it cannot run as root.
- **The EOF harness clears its watchdog.** The 20 s `CHILD_TIMEOUT_MS` timer is
  cleared in a `finally` in `exitWithin`, so a successful batch no longer keeps
  the test process alive for the rest of its budget.
- **Failure-prefix citations tell the truth.** `FAILURE_PREFIXES` in
  `src/mcp/server.ts` names the tool files and no longer cites line numbers
  (they had drifted and some paths were spelled without the `jira-` prefix); the
  catch-alls `Error:`/`Error ` cover many sites and cite none.
- **Comments corrected in `src/mcp/args.ts`:** `R_OK` is about reading what sits
  *beneath* the root (`.opencode/jira.json` and per-call config files; the root
  itself is never listed), `X_OK` is traversal into it, and the `accessSync`
  real-ID vs. read effective-ID divergence is stated with the reason it is
  acceptable (no setuid/setgid binary; the probe is a startup courtesy, not an
  authorization boundary).
- New `tests/fixtures/mcp-never-settling.ts` (the real `main`, a tool that never
  settles and holds a live handle, no abort signal) and a test that proves the
  process ends within bound + force window, exit 1, with the stderr diagnostic.
  Deliberately removing the forced exit makes it hang.

## 0.15.0 — MCP error semantics, readable --root, graceful stdin EOF (#145)

### Fixed

- **MCP failures no longer look like success.** `tools/call` never set
  `isError`, and every tool body catches its own exception and returns a string
  — so `Jira not configured. …`, `Search failed: …` and `Error …` reached the
  model as ordinary answers. A throw from a tool now becomes a result with
  `isError: true` and the message as text (not a JSON-RPC error). Swallowed
  failures are recognised by `FAILURE_PREFIXES` in `src/mcp/server.ts`, one
  explicit documented list measured from the real return statements in
  `src/tools/` and `src/jira-client.ts` (the specific prefixes name the tool
  file; the catch-alls `Error:`/`Error ` cover many sites and cite none).
  Empty answers (`No issues found for JQL: …`, `No users found for …`,
  `No transitions available for …`, the validation report, warnings appended to
  a success) deliberately stay successful results.
- **The `profile` block reaches MCP as an error.** With `--allow-write` and
  `profile: "read"`, the mutating tools are registered, and the client refuses
  every call. The message is built from an exported
  `BLOCKED_MUTATION_PREFIX` (`src/jira-client.ts`) that is also an entry of the
  prefix list, so `tools/list` and the call result no longer disagree. What the
  constant really guarantees is a single definition of the wording: the
  classification itself runs through the generic `Error ` entry, because every
  tool wraps the client message (`Error creating issue: Blocked by Jira access
  profile "read": …`). The explicit entry covers a tool returning that message
  unwrapped.
- **`--root` must be readable and searchable.** `assertRoot` only `stat`-checked
  the path, so a directory that existed but was unreadable started the server
  and degraded into "Jira not configured" / "config missing" on every call.
  `accessSync(root, R_OK | X_OK)` now runs in the same guard and exits 2 before
  the transport opens.
- **stdin EOF awaits in-flight calls.** The shutdown handler called
  `server.close()` and exited, dropping every `tools/call` that was still
  running: with a piped batch the call response never arrived and the process
  exited 0. `InFlightTracker` counts running handlers; `drainInFlight` awaits
  them with a bounded 5 s wait (`SHUTDOWN_GRACE_MS`), then closes and exits — 0
  when everything settled, 1 plus one stderr line naming the backlog when the
  bound expired. The stdout flush awaits a zero-length write callback (ordered
  behind every queued response), honours a `false` return with `'drain'`, and
  because Bun resolves that callback while bytes are still buffered, the success
  path sets `process.exitCode` and lets the loop drain, with an unref'd 1 s
  watchdog (`STDOUT_FLUSH_MS`) armed only while draining.

### Tests

- New `tests/mcp-error-semantics.test.ts`: throw → `isError`, every prefix →
  `isError`, verbatim source strings with counter-examples, the profile block
  against a normal render, empty answers stay clean, drain/tracker and
  flush/watchdog behaviour.
- New `tests/mcp-stdin-eof.test.ts`: spawns `dist/mcp.js`, pipes `initialize` +
  `tools/list` + `jira_validate_config` against a local HTTP server that never
  answers → all three responses and exit 0; a call beyond the 5 s bound → exit
  non-zero with the stderr line.
- `tests/mcp.test.ts` grew the unreadable-root case (chmod 000, restored
  afterwards) and the `profile: "read"` → `isError` case.

## [0.14.1] — 2026-12-08

### Fixed

- `redactSecrets` (#69): the `Basic`/`Bearer` charset now consumes `:` and `#`
  so no token tail survives; the key allowlist covers compound keys
  (`refresh_token`, `accessKey`, `access_key`, `x-api-key`) without a partial
  `token` match.
- Metadata cache (#69): the cache key is partitioned by account (email) as well
  as base URL, so clients with different emails no longer share create-metadata
  entries.

### Tests

- Added redaction tests for `:`, `#` and the compound keys, and HTTP/cache
  edge-case coverage: uncached errors, `body.cancel` on retry, `readRetries`
  clamping/NaN and metadata TTL clamping/NaN, plus cross-account and
  cross-baseUrl isolation (#69).

## [0.14.0] — 2026-12-08

### Added

- Shared HTTP layer (#44): every Jira request carries an explicit
  `AbortSignal.timeout` (configurable via `http.timeoutMs`), so no call can
  hang forever.
- Safe read retries (#44): idempotent GETs retry network/timeout errors and
  `429`/`502`/`503`/`504` responses with exponential backoff
  (`http.readRetries`, default 2). Mutations (`POST`/`PUT`) are never retried.
- Access profiles (#44): `profile` (`write` default, `read`, `diagnostic`).
  `read`/`diagnostic` block all six mutating operations with an actionable
  error while leaving reads available.
- Targeted metadata cache (#44): create-metadata (issue types and fields) is
  cached process-wide and shared across tool calls for
  `cache.metadataTtlSeconds` (default 300; `0` disables).
- Transport options (#44) are clamped to safe ranges (`http.timeoutMs`,
  `http.readRetries`, `cache.metadataTtlSeconds`) so untrusted config values
  cannot disable the timeout or flood retries.
- Retryable response bodies are released before a retry, and exception
  messages are passed through `redactSecrets`.
- `redactSecrets` (#44): `Basic`/`Bearer` values, URL credentials, sensitive
  JSON/assignment keys and query tokens are masked in error messages and debug
  logs.

### Tests

- Coverage for the timeout signal, read retry vs. no-mutation-retry, profile
  blocking, cross-instance metadata caching/TTL, real abort-on-timeout and
  error-body redaction.

## [0.13.1] — 2026-12-08

### Fixed

- `jira_create_issue` (#66): the priority `400` rewrite now runs only when
  create-metadata validation was skipped. When validation succeeded, a
  priority error keeps the generic `Error creating issue:` message so another
  field's real error is not masked.
- `jira_create_issue` (#66): a non-string `assigneeAccountId` in
  `.opencode/jira.json` is ignored instead of crashing on `trim`; creation
  proceeds without an assignee.
- `jira_search_users` (#66): the `403` hint now includes only parsed
  `errorMessages` from the Jira body instead of echoing the raw JSON wrapper.

### Tests

- Extra coverage for the gated priority rewrite, the unrelated-field `400`,
  the non-string `assigneeAccountId`, and the parsed `403` detail.

## [0.13.0] — 2026-12-08

### Added

- `assigneeAccountId` config default (#64): `jira_create_issue` uses the
  configured Jira account id when no `assignee` argument is passed. An explicit
  `assignee` still wins; the user search may be forbidden for the token.

### Fixed

- `jira_search_users` (#64): when `/users/search` returns 403 and the
  `/user/search` fallback answers `200 []`, the empty array is now reported as
  the missing user-search scope (pointing to `assigneeAccountId`) instead of
  looking like "no users". A primary `200` never triggers the fallback.
- `jira_create_issue` (#64): a Jira `400` that mentions the priority is
  rewritten into an actionable message (allowed values, or "could not be
  validated" when create metadata was unavailable) instead of leaking the raw
  `Jira API error 400` body. The issue is not created.

### Changed

- `jira_create_issue` sends `priority: { id }` when the create metadata exposes
  the priority id, and `{ name }` otherwise (#64).
- Version and server version bumped to `0.13.0`.

## [0.12.0] — 2026-12-08

### Added

- `jira_get_create_meta` (#61) lists the system `priority` field's allowed
  values from the create screen metadata (or states that priority is not
  exposed on the screen).
- `jira_create_issue` (#61) validates a supplied `priority` against the create
  metadata before creating the issue. Unknown values are rejected with the
  allowed list and no issue is created; a valid value is sent using the
  canonical Jira name (so lowercase input becomes the exact case).

### Changed

- `jira_create_issue` omits the `priority` field entirely when no priority is
  given and performs no create-metadata request in that case.
- `jira_search_users` (#61): a 403 on `/rest/api/3/users/search` retries
  `/rest/api/3/user/search?query=...&maxResults=50` once. If both end in 403,
  the tool returns an actionable scope/permission message (assign by account
  id or set `assigneeAccountId`) instead of the raw response body.

### Notes

- Priority validation is best effort: when the create metadata is unavailable
  or the issue type cannot be resolved, the user-supplied priority is passed
  through unchanged and creation is not blocked.
- Version and server version bumped to `0.12.0`.

## [0.11.0] — 2026-12-08

### Added

- `jira_sprint_list` (#60) lists a board's active/future (optionally closed)
  sprints through the Jira Agile API (`/rest/agile/1.0/board/{boardId}/sprint`),
  paginated and mapped to `{ id, name, state, startDate, endDate, originBoardId, goal }`.
- `jira_sprint_assign` (#60) moves one or more issues into a sprint via
  `POST /rest/agile/1.0/sprint/{id}/issue`. It fetches the sprint first and
  refuses a closed sprint without issuing the POST, then verifies every issue
  against `GET /sprint/{id}/issue` and reports present/missing per key.
- `jira_create_issue` accepts a `sprint` argument (id or name) and can also
  derive the sprint from `customfield_10020` in `customFields`.

### Changed

- Sprint configuration: `sprint.boardId` is the new default board. Legacy
  `workflow.currentSprint.boardId` is still read; `workflow.currentSprint.id`
  is obsolete.
- `jira_create_issue` no longer sends `customfield_10020` to `POST /issue`
  (Story screens reject it with a 400); it strips the field and assigns the
  sprint through the Agile endpoint after creation.
- MCP exposure grows to 15 tools: 8 read-only by default, 7 mutating behind
  `--allow-write`.

### Notes

- A failed verification request does not hide a successful assignment: the
  result keeps the accepted keys and reports `verificationError` separately.
- Version and server version bumped to `0.11.0`.

## [0.9.0] — 2026-12-02

### Added

- The TUI part now loads in **OpenCode V2 and V1 from one default export** (#55),
  the same dual shape the server entry already uses. V2 (`@opencode/plugin`
  2.4.3) gets `Plugin.define({ id, setup })`: `setup()` claims `sidebar.content`
  through `context.ui.slot({ append, render })` and returns the disposer. V1
  keeps the unchanged `tui` export with `api.slots.register` and the V1 slot
  name `sidebar_content`. Before this, the V2 host rejected the module with
  `Invalid V2 TUI plugin module` because its validator requires `id` plus a
  `setup` function on the default export, and 2.4.3 has no V1 fallback.

### Changed

- One view body serves both hosts. `JiraView` and `SidebarSlot` now take a
  normalised `JiraStatusHost` (`{ theme }`) instead of `TuiPluginApi`;
  `hostFromV1(api)` adapts `api.theme.current`, while V2 passes `context.theme`.
- Colours go through `statusThemeFromOpencode(...)` from
  `@four-bytes/opencode-plugin-lib`, so the same tokens resolve for V1's flat
  `api.theme.current` and V2's nested `ResolvedTheme` (`text.feedback.*.base`,
  `text.muted`, `hue.accent[500]`). No hand-written token reads. The issue
  summary is painted with the host's base text token — V1
  `api.theme.current.text`, V2 `context.theme.text.base` — carried on
  `JiraStatusHost.text`, so it no longer falls back to the renderer's white.
- The refresh interval (15 s) and the 3 s "no jira config" hide timer are
  released with `onCleanup`, not by `onMount`'s return value: in Solid that
  return value lands in the effect node, not in the owner's cleanup list, so a
  disposed slot kept polling Jira.
- `@four-bytes/opencode-plugin-lib` v0.13.0 → **v0.15.1** for the nested V2
  theme resolution.
- No `home.footer` claim: this host build does not lay out a home footer, so a
  claim there would register and render nothing. The V1 plugin never claimed
  `home_bottom` either.

### Notes

- Verified in an isolated V2 host (`opencode 2.4.3` standalone, own `XDG_*`
  homes, pty capture, only jira configured, local Jira REST stub): the sidebar
  paints `JIRA` / `JIRA-123` / the issue summary / `In Progress` / assignee,
  with zero `Invalid V2 TUI plugin module`, `No renderer found`,
  `Cannot find module` and no WARN/ERROR host log lines.
- Disposal was measured in the same host by releasing the slot claim after 6 s:
  the stub logged 1 request in 25 s with `onCleanup` and a second request at
  +15 s without it (pre-fix build), i.e. the interval really does stop.
- The summary follows the theme token, not the renderer default: with
  `theme.name: tokyonight` it renders `#c8d3f5` (`text.base`), while the pre-fix
  bare `<text>` renders `#ffffff` next to the same themed siblings. The default
  theme's `text.base` is `#ffffff`, so the two are indistinguishable there.

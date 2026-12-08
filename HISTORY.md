# Changelog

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

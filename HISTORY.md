# Changelog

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

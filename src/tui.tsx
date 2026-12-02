/** @jsxImportSource @opentui/solid */
import { createSignal, onCleanup, onMount } from "solid-js";
import type { TuiPlugin, TuiPluginApi, TuiThemeCurrent } from "@opencode-ai/plugin/tui";
import { Plugin } from "@opencode/plugin/tui";
import { statusThemeFromOpencode, type OpencodeThemeColors } from "@four-bytes/opencode-plugin-lib";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execSync } from "node:child_process";

const SIDEBAR_ORDER = 60;
const REFRESH_INTERVAL_MS = 15_000;

const [showSidebar, setShowSidebar] = createSignal(true);

// ── Config loader ──────────────────────────────────────────

interface JiraTuiConfig {
  enabled?: boolean;
  projectKey?: string;
  baseUrl?: string;
  email?: string;
  apiToken?: string;
  baseUrlEnv?: string;
  emailEnv?: string;
  apiTokenEnv?: string;
  issueKeyDetection?: { regex?: string };
}

function loadConfig(): JiraTuiConfig | null {
  try {
    const path = join(process.cwd(), '.opencode', 'jira.json');
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

function getBranch(): string {
  try {
    return execSync('git branch --show-current', { encoding: 'utf-8', timeout: 2000 }).trim();
  } catch {
    return '';
  }
}

function extractKey(text: string, regex: string): string | null {
  try {
    const m = text.match(new RegExp(regex, 'i'));
    return m ? m[0].toUpperCase() : null;
  } catch {
    return null;
  }
}

// ── Host adapter ───────────────────────────────────────────
//
// Either host's theme surface: V1 `api.theme.current` (flat @opentui RGBA
// tokens) or V2 `context.theme` (`@opencode/theme` `ResolvedTheme`, nested
// tokens). plugin-lib >= 0.15 `statusThemeFromOpencode` resolves flat first and
// nested second, so no per-host colour mapping lives in this file.

export type HostTheme = OpencodeThemeColors | TuiThemeCurrent;

/** Base text colour: V1 `api.theme.current.text` / V2 `context.theme.text.base`. */
export type HostText = string | TuiThemeCurrent["text"];

/**
 * Normalised host surface — the only thing the view reads, so one render body
 * serves both host generations:
 *
 * - V1: `api.theme.current`
 * - V2: `context.theme`
 */
export interface JiraStatusHost {
  readonly theme: HostTheme;
  /**
   * Carrier for the theme's base text token, so the issue summary is painted
   * with the host colour instead of the renderer default: V1
   * `api.theme.current.text`, V2 `context.theme.text.base`. Same shape as
   * brain's `BrainStatusHost.text`.
   */
  readonly text: HostText;
}

/** Theme for the view, whichever host supplied it. */
function statusTheme(host: JiraStatusHost) {
  // V2's ResolvedTheme is structurally the nested part of OpencodeThemeColors;
  // V1's flat tokens are the flat part. The library resolves flat → nested.
  // The cast is the one place where the two shapes meet; mirroring the library
  // type here would duplicate its token table in this file.
  return statusThemeFromOpencode(host.theme as OpencodeThemeColors);
}

/** V1 host surface → the normalised one. */
export function hostFromV1(api: TuiPluginApi): JiraStatusHost {
  return { theme: api.theme.current, text: api.theme.current.text };
}

// ── View component ─────────────────────────────────────────

function JiraView(props: { host: JiraStatusHost }) {
  const theme = () => statusTheme(props.host);
  const [key, setKey] = createSignal<string | null>(null);
  const [status, setStatus] = createSignal<string | null>(null);
  const [summary, setSummary] = createSignal<string | null>(null);
  const [assignee, setAssignee] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);

  const fetchIssue = async () => {
    const cfg = loadConfig()!;
    const baseUrl = cfg.baseUrl || process.env[cfg.baseUrlEnv || 'JIRA_BASE_URL'];
    const email = cfg.email || process.env[cfg.emailEnv || 'JIRA_EMAIL'];
    const apiToken = cfg.apiToken || process.env[cfg.apiTokenEnv || 'JIRA_API_TOKEN'];
    if (!baseUrl || !email || !apiToken) return;

    const branch = getBranch();
    const regex = cfg.issueKeyDetection?.regex || '[A-Z][A-Z0-9]+-\\d+';
    const newKey = extractKey(branch, regex);
    if (!newKey) {
      setError('no issue');
      return;
    }

    if (newKey !== key()) {
      // Branch/issue changed — clear old state
      setSummary(null);
      setStatus(null);
      setAssignee(null);
      setError(null);
    }

    setKey(newKey);

    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/rest/api/3/issue/${newKey}?fields=summary,status,assignee`, {
        headers: {
          Authorization: `Basic ${btoa(`${email}:${apiToken}`)}`,
          Accept: 'application/json',
        },
      });
      if (!res.ok) {
        setSummary(null);
        setStatus(null);
        setError(res.status === 404 ? 'not found' : `API ${res.status}`);
        return;
      }
      const data = await res.json() as any;
      setSummary(data.fields?.summary?.substring(0, 50) || null);
      setStatus(data.fields?.status?.name || null);
      setAssignee(data.fields?.assignee?.displayName || 'unassigned');
      setError(null);
    } catch {
      setError('unreachable');
    }
  };

  onMount(() => {
    fetchIssue();
    const timer = setInterval(fetchIssue, REFRESH_INTERVAL_MS);
    // `onMount`'s return value is not a cleanup in Solid (`onMount` is
    // `createEffect(() => untrack(fn))`, so the function lands in the effect
    // node's `value`, never in `Owner.cleanups`). Register it explicitly or the
    // interval outlives a disposed slot and keeps fetching.
    onCleanup(() => clearInterval(timer));
  });

  const jiraUrl = () => {
    const k = key();
    const cfg = loadConfig();
    if (!k || !cfg?.baseUrl) return null;
    return `${cfg.baseUrl.replace(/\/+$/, '')}/browse/${k}`;
  };

  // V1 token → V2 token: heading `accent` → `hue.accent[500]`, status
  // `success` → `text.feedback.success.base`, muted `textMuted` →
  // `text.muted`, error `error` → `text.feedback.error.base`. The summary uses
  // the host's base text token (`host.text`), which keeps V1's
  // `<text fg={theme().text}>` behaviour now that the status palette is the
  // library's and carries no base text colour.
  return (
    <box flexDirection="column" gap={0}>
      <box flexDirection="row" justifyContent="space-between" width="100%">
        <text fg={theme().accent}><b>JIRA</b></text>
        <text fg={theme().muted}>
          {key() && jiraUrl() ? <a href={jiraUrl()!}>{key()}</a> : key() || "—"}
        </text>
      </box>
      {key() && !error() && status() && (
        <box flexDirection="column">
          <text fg={props.host.text}>{summary()}</text>
          <box flexDirection="row" justifyContent="space-between" width="100%">
            <text fg={theme().ok}>{status()}</text>
            <text fg={theme().muted}>{assignee()}</text>
          </box>
        </box>
      )}
      {error() && error() !== 'no issue' && (
        <text fg={theme().error}>{error()}</text>
      )}
    </box>
  );
}

/** Sidebar slot body shared by both hosts. */
export function SidebarSlot(props: { host: JiraStatusHost }) {
  if (!showSidebar()) return null;
  const cfg = loadConfig();
  if (!cfg || cfg.enabled === false) {
    const timer = setTimeout(() => setShowSidebar(false), 3000);
    // Same rule as the refresh interval: an unreleased timeout keeps firing
    // after the slot is disposed (and would flip the module-wide signal).
    onCleanup(() => clearTimeout(timer));
    return <text fg={statusTheme(props.host).muted}>no jira config</text>;
  }
  return <JiraView host={props.host} />;
}

// ── V1 entry ───────────────────────────────────────────────
// `api.slots.register` with the V1 slot name `sidebar_content`. Unchanged
// behaviour for OpenCode 1.x TUI hosts.

const tui: TuiPlugin = (api) => {
  const host = hostFromV1(api);
  api.slots.register({
    order: SIDEBAR_ORDER,
    slots: {
      sidebar_content: () => <SidebarSlot host={host} />,
    },
  });
  return Promise.resolve();
};

// ── V2 entry ───────────────────────────────────────────────
// `context.ui.slot` with the V2 slot path `sidebar.content`. V2 has no `order`
// and no V1 slot names. `sidebar_content` → `sidebar.content`.
//
// No `home.footer` claim: this host build does not lay out a home footer, so a
// claim there would register and render nothing. The V1 plugin never claimed
// `home_bottom` either.

export const v2Plugin = Plugin.define({
  id: "four-opencode-jira",
  setup(context) {
    const host: JiraStatusHost = { theme: context.theme, text: context.theme.text.base };
    return context.ui.slot({
      append: "sidebar.content",
      render: () => <SidebarSlot host={host} />,
    });
  },
});

// Dual export: V2 picks `setup`, V1 picks `tui`, both under the same `id`.
export default {
  ...v2Plugin,
  tui,
};

export { tui };

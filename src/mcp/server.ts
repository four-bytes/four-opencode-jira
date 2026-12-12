// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * MCP server over stdio for the four-opencode-jira tool set (#99).
 *
 * Both the transport entry (`src/mcp.ts`) and the in-memory transport test use
 * this factory, so what the test exercises is the code that serves a real client.
 *
 * Deliberately built on the SDK's low-level `Server` instead of `McpServer`:
 * `registerTool()` would re-derive each schema through its own converter, and the
 * point here is to serve the tool's Zod schema through `toJSONSchema(…, {io:'input'})`
 * unchanged (SPIKE-s2 §4.1).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { CallToolRequest, CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolDefinition } from '@opencode-ai/plugin';
import pkg from '../../package.json' with { type: 'json' };
import { BLOCKED_MUTATION_PREFIX } from '../jira-client';
import { JIRA_TOOLS } from '../tool-registry';
import {
  makeToolContext,
  parseToolInput,
  selectTools,
  toCallToolResult,
  toInputSchema,
  toolAccess,
} from './adapter';

export const SERVER_NAME = 'four-opencode-jira';
/**
 * Read from `package.json` instead of a hand-synced literal (#144).
 *
 * `Bun.build` inlines the JSON module: `dist/mcp.js` carries the object literal,
 * so no `package.json` has to sit next to the bundle. A runtime file read would
 * break as soon as the bundle is vendored into another repo (four-jira ships
 * `server/mcp.js` without a package.json beside it).
 */
export const SERVER_VERSION = pkg.version;

export interface McpServerOptions {
  /** Absolute project root — becomes every tool's `ctx.directory`. */
  readonly root: string;
  /** Default true: mutating tools are withheld from the registry entirely. */
  readonly readOnly: boolean;
  /** Injection point for tests; defaults to the plugin's own tool map. */
  readonly registry?: Record<string, ToolDefinition>;
}

export interface BuiltMcpServer {
  readonly server: Server;
  /** Tool names in `tools/list`, in registry order. */
  readonly registered: readonly string[];
  /** Mutating tool names withheld in read-only mode (stderr diagnostics). */
  readonly skipped: readonly string[];
  /** `tools/call` handlers still running — awaited (bounded) on stdin EOF. */
  readonly inFlight: InFlightTracker;
}

export interface ToolPlan {
  readonly registered: ReadonlyArray<readonly [string, ToolDefinition]>;
  readonly registeredNames: readonly string[];
  readonly skipped: readonly string[];
}

// ────────────────────────────────────────────────────────────────
// Failure detection (#145)
// ────────────────────────────────────────────────────────────────

/**
 * Leading text that means "this result is a failure, not an answer".
 *
 * Why this list exists: every tool body catches its own exceptions and returns
 * a *string* (`Jira not configured. …`, `Search failed: …`, `Error …`). The
 * `tools/call` handler therefore cannot tell a failure from a result, and the
 * model saw `jira_get_issue` failing outside a configured project as a normal
 * answer. MCP has no exception channel for a completed call — the only signal
 * is `isError: true` on the result — so failures are recognised by what the
 * tools actually return.
 *
 * Why an explicit list instead of a heuristic: a fuzzy rule ("contains
 * 'error'") also matches legitimate answers (an issue whose summary mentions
 * an error, a validation report that *lists* failed checks). Each entry below
 * is a prefix measured from a real return statement in `src/tools/` or
 * `src/jira-client.ts`; every one has a test in
 * `tests/mcp-error-semantics.test.ts`.
 *
 * **A new failure string must be added here**, or it reaches the model as an
 * ordinary result. The rule for what belongs here: the call could not deliver
 * what was asked (backend failed, argument invalid, integration disabled,
 * credentials missing, operation blocked). An *empty* answer is NOT a failure —
 * `No issues found for JQL: …`, `No users found for …`, `No sprints found …`,
 * `No transitions available for …` and the `# Jira Configuration Validation`
 * report (the report *is* the answer, even when it lists ❌ checks) stay
 * successful results on purpose.
 *
 * Only the leading text is inspected: a failure appended to a multi-line
 * success report (e.g. `Issue created, but sprint assignment failed: …` or
 * `Warning: Transition to "Done" failed: …`) is deliberately not promoted to
 * `isError`, because the operation itself did happen.
 */
export const FAILURE_PREFIXES = [
  // Tool bodies: `Error: …` (catch-all), `Error posting comment: …`,
  // `Error creating issue: …`, `Error updating description: …`,
  // `Error executing transition: …` (src/tools/*). The split by the separator
  // that follows the word is cosmetic, not protective: leading-text matching is
  // a **contract**, not a heuristic. Text that means "failure" starts with one
  // of these prefixes, and a *success* message must therefore not begin with
  // `Error ` — a tool returning successful text that starts with `Error` is a
  // defect to fix at its source, not a reason to weaken this list. These two
  // cover many return sites, so they cite none.
  'Error:',
  'Error ',
  // Integration switched off in `.opencode/jira.json`, in both spellings in use.
  // The files name the site, not the line: line numbers drift with every edit
  // (the previous `file:line` citations were already off), and the tool set
  // carries the guard centrally.
  'Jira integration is disabled in this project.',
  'Jira plugin is disabled.',
  // Missing credentials, in both wordings: `Jira not configured. Missing …` in
  // the tools that need a project, `Jira client not configured.` in the list
  // tools (`jira-assign-issue.ts`, `jira-get-transitions.ts`,
  // `jira-search-issues.ts`, `jira-search-users.ts`, `jira-sprint-assign.ts`,
  // `jira-sprint-list.ts`).
  'Jira not configured.',
  'Jira client not configured.',
  // Feature switched off although the integration is on: comments
  // (`jira-add-comment.ts`, `jira-sync-progress.ts`) and transitions
  // (`jira-transition-issue.ts`).
  "Comments are disabled in this project's Jira config.",
  "Transitions are disabled in this project's Jira config.",
  // Backend calls that failed: `Failed to assign …`, `Failed to assign sprint: …`,
  // `Failed to get transitions for …`, `Failed to search users: …` and
  // `Failed to list sprints: …`.
  'Failed to ',
  // Enhanced-search failure (`jira-search-issues.ts`); the empty result of the
  // same tool (`No issues found for JQL: …`) stays successful.
  'Search failed: ',
  // Argument validation before any request is made:
  // `No valid issue keys given. …` (jira-sprint-assign.ts),
  // `No boardId configured. …` (jira-sprint-list.ts),
  // `Invalid sprint state(s): …` (jira-sprint-list.ts).
  'No valid issue keys given. ',
  'No boardId configured. ',
  'Invalid sprint state(s): ',
  // `Issue type "Story" not found in project …` (jira-get-create-meta.ts); the
  // success of the same tool starts with `Create metadata for …`.
  'Issue type "',
  // The comment was skipped, so the call did not do what it was asked
  // (jira-sync-progress.ts).
  'Rate limit reached: ',
  // The requested transition does not exist (jira-transition-issue.ts). The
  // *empty* answer of the same family (`No transitions available for …`,
  // jira-transition-issue.ts / jira-get-transitions.ts) stays successful.
  'No transition matching "',
  // jira-only (#145): the access profile forbids every mutation
  // (jira-client.ts `blockedMutationMessage`). In practice the tools wrap the
  // client message, so a call reads `Error creating issue: Blocked by Jira
  // access profile "read": …` and the generic `Error ` entry above is what
  // matches. This entry guarantees two things of its own: the wording is
  // imported from `src/jira-client.ts`, so builder and list cannot disagree
  // about the text, and an *unwrapped* return of `blockedMutationMessage()`
  // would still be classified — no tool produces one today.
  BLOCKED_MUTATION_PREFIX,
] as const;

/** True when a tool's returned text reports a failure (see {@link FAILURE_PREFIXES}). */
export function isFailureText(text: string): boolean {
  const head = text.trimStart();
  return FAILURE_PREFIXES.some((prefix) => head.startsWith(prefix));
}

// ────────────────────────────────────────────────────────────────
// In-flight bookkeeping (#145)
// ────────────────────────────────────────────────────────────────

/**
 * Tracks running `tools/call` handlers so stdin EOF can wait for them.
 *
 * Measured before this existed: a piped batch of `initialize` + `tools/list` +
 * a `tools/call` lost the call response and exited 0 — the shutdown handler
 * called `server.close()` without awaiting the handlers, and a truncated run
 * looked like a successful one.
 */
export class InFlightTracker {
  readonly #pending = new Set<Promise<unknown>>();

  /** Number of tracked promises that have not settled yet. */
  size(): number {
    return this.#pending.size;
  }

  /** Keeps `work` counted until it settles, then returns it unchanged. */
  track<T>(work: Promise<T>): Promise<T> {
    const tracked: Promise<T> = work.then(
      (value) => {
        this.#pending.delete(tracked);
        return value;
      },
      (error: unknown) => {
        this.#pending.delete(tracked);
        throw error;
      },
    );
    this.#pending.add(tracked);
    return tracked;
  }

  /**
   * Resolves once nothing is pending — including work that starts while
   * waiting, so a request written just before EOF is not lost either.
   */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.allSettled([...this.#pending]);
    }
  }
}

/**
 * Mode-dependent tool selection, without constructing a server — used by
 * `buildMcpServer` and by the `--list-tools` debug mode.
 */
export function planTools(options: {
  readOnly: boolean;
  registry?: Record<string, ToolDefinition>;
}): ToolPlan {
  const registry = options.registry ?? JIRA_TOOLS;
  const { registered, skipped } = selectTools(registry, { readOnly: options.readOnly });
  return { registered, registeredNames: registered.map(([name]) => name), skipped };
}

export function buildMcpServer(options: McpServerOptions): BuiltMcpServer {
  const { registered, registeredNames, skipped } = planTools(options);

  const byName = new Map<string, ToolDefinition>(registered);
  const listedTools: Tool[] = registered.map(([name, definition]) => ({
    name,
    description: definition.description,
    inputSchema: toInputSchema(definition) as Tool['inputSchema'],
  }));

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listedTools }));

  const inFlight = new InFlightTracker();

  async function callTool(
    request: CallToolRequest,
    signal: AbortSignal | undefined,
  ): Promise<CallToolResult> {
    const name = request.params.name;
    const definition = byName.get(name);
    if (definition === undefined) {
      // Also reached in read-only mode for a mutating tool: it is not registered.
      // Stays a JSON-RPC error: the call never started, so there is no result.
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }

    let input: Parameters<typeof definition.execute>[0];
    try {
      input = parseToolInput(definition, request.params.arguments);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new McpError(ErrorCode.InvalidParams, `Invalid arguments for ${name}: ${message}`);
    }

    let result: unknown;
    try {
      result = await definition.execute(input, makeToolContext(options.root, signal));
    } catch (error) {
      // A throw must become a *result* with isError, not a JSON-RPC error:
      // clients surface the former to the model as a failed tool call and would
      // treat the latter as a protocol fault (#145).
      const message = error instanceof Error ? error.message : String(error);
      return toCallToolResult(message, { isError: true });
    }

    const text = typeof result === 'string'
      ? result
      : (result as { output?: unknown } | null)?.output;
    return toCallToolResult(result, {
      isError: typeof text === 'string' && isFailureText(text),
    });
  }

  server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
    inFlight.track(callTool(request, extra.signal)),
  );

  return {
    server,
    registered: registeredNames,
    skipped,
    inFlight,
  };
}

/** `--list-tools` output: name, access class and the mode-dependent note. */
export function formatToolListing(
  names: readonly string[],
  skipped: readonly string[],
  readOnly: boolean,
): string {
  const mode = readOnly ? 'read-only' : 'allow-write';
  const width = Math.max(...names.map((name) => name.length), 4);
  const lines = [
    `${SERVER_NAME} ${SERVER_VERSION} — tools (${mode}, ${names.length} registered, ${skipped.length} withheld)`,
  ];

  for (const name of names) {
    lines.push(`  ${name.padEnd(width)}  ${toolAccess(name) ?? 'unclassified'}`);
  }
  if (skipped.length > 0) {
    lines.push('', `Withheld in read-only mode (need --allow-write): ${skipped.join(', ')}`);
  }
  if (names.length === 0) lines.push('  (no tools)');
  return lines.join('\n') + '\n';
}

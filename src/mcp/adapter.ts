// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * `ToolDefinition` → MCP adapter (four-bytes/four-opencode-plugins#99).
 *
 * The schema, result and context mappings are NOT re-implemented here: they are
 * the same functions the plugin already uses, imported from `../tool-registry`.
 * MCP is their second consumer.
 *
 * Why in-repo: Zod 4 stores `.describe()` text in a module-level WeakMap keyed
 * by schema identity (SPIKE-s2, measured: 12/12 descriptions lost from an
 * out-of-tree adapter with its own zod copy). This file therefore has to share
 * the tool modules' `@opencode-ai/plugin` instance.
 */

import { tool } from '@opencode-ai/plugin';
import type { ToolContext, ToolDefinition } from '@opencode-ai/plugin';
import { toJsonSchema, toolResultToContent, v1ToolContext } from '../tool-registry';
import type { V2ToolExecutionContext } from '../tool-registry';

// ────────────────────────────────────────────────────────────────
// Schema + result + context
// ────────────────────────────────────────────────────────────────

/**
 * MCP `inputSchema` for one tool: the JSON Schema the plugin already exposes.
 *
 * `toJsonSchema` (`src/tool-registry.ts:49`) uses
 * `toJSONSchema(schema, { io: 'input' })`, which keeps optional/defaulted fields
 * out of `required` — exactly what MCP clients need — and drops the `$schema`
 * dialect marker.
 */
export function toInputSchema(definition: ToolDefinition): Record<string, unknown> {
  return toJsonSchema(definition);
}

/**
 * Re-parses a call's arguments through the tool's original Zod object, so
 * defaults and coercion behave exactly as in opencode (same approach as
 * `toV2Registration` in `src/tool-registry.ts:131`). Throws a `ZodError` on
 * invalid input; the caller maps that to a JSON-RPC `-32602`.
 */
export function parseToolInput(
  definition: ToolDefinition,
  rawArguments: unknown,
): Parameters<typeof definition.execute>[0] {
  const schema = tool.schema.object(definition.args);
  return schema.parse(rawArguments ?? {}) as Parameters<typeof definition.execute>[0];
}

/** A single MCP text content block. */
export interface McpTextContent {
  type: 'text';
  text: string;
}

/** The MCP `tools/call` result shape this adapter emits. */
export interface McpCallToolResult {
  content: McpTextContent[];
}

/**
 * Maps a tool result to MCP content blocks.
 *
 * The text extraction is `toolResultToContent` (`src/tool-registry.ts:62`) —
 * the same function the V2 plugin uses — so MCP and opencode cannot drift.
 * All 15 tools return a plain string today, so nothing beyond the text is lost;
 * `metadata`/`attachments` have no MCP channel on a call result.
 */
export function toCallToolResult(result: unknown): McpCallToolResult {
  return { content: [{ type: 'text', text: toolResultToContent(result) }] };
}

/**
 * Builds the `ctx` the 15 tools expect. There is no `ctx.directory` over MCP,
 * so the server's `--root` is the only source — `v1ToolContext`
 * (`src/tool-registry.ts:81`) is reused as-is with a synthetic V2 context.
 */
export function makeToolContext(root: string, signal?: AbortSignal): ToolContext {
  const context: V2ToolExecutionContext = {
    sessionID: 'mcp',
    messageID: 'mcp',
    agent: 'mcp',
    signal: signal ?? new AbortController().signal,
  };
  return v1ToolContext(root, context);
}

// ────────────────────────────────────────────────────────────────
// Access classification (security-relevant)
// ────────────────────────────────────────────────────────────────

export type ToolAccess = 'read-only' | 'mutating';

/**
 * Tools that change Jira state. Decided from the implementation, not the name:
 * each entry reaches a POST/PUT request against the Jira REST API.
 */
const MUTATING_TOOLS = [
  'jira_add_comment', // POST /issue/{key}/comment
  'jira_assign_issue', // PUT /issue/{key}/assignee
  'jira_create_issue', // POST /issue
  'jira_edit_description', // PUT /issue/{key} (description field)
  'jira_sprint_assign', // POST /sprint/{id}/issue
  'jira_sync_progress', // PUT /issue/{key} (progress field)
  'jira_transition_issue', // POST /issue/{key}/transitions
] as const;

/**
 * Tools that only read: issue/transition/create-meta/search lookups, branch-key
 * extraction and config validation (validation performs GETs only). Listed
 * explicitly so a new tool cannot become read-only by omission — `selectTools`
 * throws when a registered name is missing here.
 */
const READ_ONLY_TOOLS = [
  'jira_get_issue',
  'jira_get_transitions',
  'jira_get_create_meta',
  'jira_search_issues',
  'jira_search_users',
  'jira_extract_issue_key',
  'jira_sprint_list',
  'jira_validate_config',
] as const;

/** Classified names → access. Built once; duplicates are a programming error. */
const ACCESS = new Map<string, ToolAccess>();
for (const name of READ_ONLY_TOOLS) ACCESS.set(name, 'read-only');
for (const name of MUTATING_TOOLS) {
  if (ACCESS.has(name)) throw new Error(`MCP tool classification lists ${name} twice.`);
  ACCESS.set(name, 'mutating');
}

/** Startup error for a malformed configuration — the CLI turns it into exit 2. */
export class McpConfigError extends Error {
  override readonly name = 'McpConfigError';
}

/** Access class of one registered tool name, or `undefined` when unclassified. */
export function toolAccess(name: string): ToolAccess | undefined {
  return ACCESS.get(name);
}

export interface SelectedTools {
  /** `[name, definition]` pairs to register, order preserved from the registry. */
  readonly registered: ReadonlyArray<readonly [string, ToolDefinition]>;
  /** Mutating names withheld in read-only mode — stderr diagnostics only. */
  readonly skipped: readonly string[];
}

/**
 * Filters the registry for the requested mode.
 *
 * Read-only mode removes mutating tools from the registry entirely, so they are
 * absent from `tools/list` rather than rejected at call time (SPIKE-s2 §4.4:
 * an MCP write bypasses Claude's `Edit`/`Write` deny rules, so a hidden tool
 * that is still callable is not a boundary).
 *
 * A registered name without a classification is a startup error: a new tool must
 * be classified by hand, never defaulted into read-only mode.
 */
export function selectTools(
  registry: Record<string, ToolDefinition>,
  options: { readOnly: boolean },
): SelectedTools {
  const registered: Array<readonly [string, ToolDefinition]> = [];
  const skipped: string[] = [];
  const unclassified: string[] = [];

  for (const [name, definition] of Object.entries(registry)) {
    const access = toolAccess(name);
    if (access === undefined) {
      unclassified.push(name);
      continue;
    }
    if (options.readOnly && access === 'mutating') {
      skipped.push(name);
      continue;
    }
    registered.push([name, definition] as const);
  }

  if (unclassified.length > 0) {
    throw new McpConfigError(
      `MCP tool classification is incomplete — classify every tool in src/mcp/adapter.ts ` +
        `(read-only or mutating) before serving it:\n  ${unclassified.join('\n  ')}`,
    );
  }

  return { registered, skipped };
}

// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { Hooks } from '@opencode-ai/plugin';
import { logDebugEvent } from './debug-logger';
import { defaultRateLimiter } from './rate-limiter';

// ────────────────────────────────────────────────────────────────
// Shared hook body
// ────────────────────────────────────────────────────────────────

/**
 * Log a completed Jira tool call. Both runtimes funnel through here so the
 * debug stream looks the same regardless of which OpenCode version is live.
 */
function recordToolExecuteAfter(
  toolName: string,
  sessionID: string,
  hasError: boolean,
): void {
  try {
    // Only track Jira-specific tools
    if (!toolName.startsWith('jira_')) return;

    logDebugEvent('hook.tool_execute_after', {
      tool: toolName,
      sessionId: sessionID.substring(0, 8),
      hasError,
    });
  } catch {
    // Never throw from hooks
  }
}

/** Dispose shared state (rate limiter). Never throws. */
function disposePluginState(): void {
  try {
    defaultRateLimiter.reset('*');
    logDebugEvent('hook.dispose', {});
  } catch {
    // Silent
  }
}

// ────────────────────────────────────────────────────────────────
// V1 hooks (string-keyed hook map)
// ────────────────────────────────────────────────────────────────

/**
 * Build the V1 hooks object for the Jira plugin.
 *
 * ALL hooks are DEFENSIVE:
 * - No auto status changes without config opt-in
 * - Fail silently, never throw
 * - Log via debug-logger
 */
export function createJiraHooks(): Partial<Hooks> {
  return {
    /**
     * tool.execute.after — Log major tool completions.
     * Does NOT auto-comment unless config explicitly allows.
     */
    'tool.execute.after': async (input, output) => {
      // Cheap prefix check first: never scan output for non-Jira tools.
      if (!input.tool.startsWith('jira_')) return;
      try {
        recordToolExecuteAfter(
          input.tool,
          input.sessionID,
          output.output?.includes('Error:') || false,
        );
      } catch {
        // Never throw from hooks
      }
    },

    /**
     * Dispose — cleanup when plugin is unloaded.
     */
    dispose: async () => {
      disposePluginState();
    },
  };
}

// ────────────────────────────────────────────────────────────────
// V2 hooks (domain-method API)
// ────────────────────────────────────────────────────────────────

/** Minimal shape of a single V2 tool result (`Tool.Result` from @opencode/schema/tool). */
export interface V2ToolResult {
  output?: unknown;
  content?: string | ReadonlyArray<{ type: 'text'; text: string } | { type: 'file'; uri: string }>;
}

/**
 * The V2 `tool.execute.after` event (confirmed against @opencode/plugin 2.4.3,
 * `dist/promise/tool.d.ts`): one flat object, unlike V1's `(input, output)`
 * pair. `result`/`error` are discriminated by `status`.
 */
export type V2ToolExecuteAfterEvent = {
  readonly tool: string;
  readonly codemode: boolean;
  readonly sessionID: string;
  readonly agent: string;
  readonly messageID: string;
  readonly id: string;
  readonly input: unknown;
} & (
  | { readonly status: 'completed'; result: V2ToolResult }
  | { readonly status: 'error'; error: { readonly message: string } }
);

/** Structural subset of the V2 plugin context used here. */
export interface V2ToolHookContext {
  tool: {
    hook(
      name: 'execute.after',
      callback: (event: V2ToolExecuteAfterEvent) => Promise<void> | void,
    ): Promise<unknown>;
  };
}

/** Pull the textual payload out of a V2 tool result, for the `Error:` check. */
function v2ResultText(result: V2ToolResult): string {
  if (typeof result.content === 'string') return result.content;
  if (Array.isArray(result.content)) {
    return result.content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('\n');
  }
  if (typeof result.output === 'string') return result.output;
  return '';
}

/**
 * Register the V2 equivalents of `tool.execute.after` on the plugin context.
 * The V1 `dispose` hook has no V2 counterpart; `setup` returns the cleanup.
 */
export async function registerJiraHooksV2(ctx: V2ToolHookContext): Promise<void> {
  await ctx.tool.hook('execute.after', async (event) => {
    // Cheap prefix check first: never build the result text for non-Jira tools.
    if (!event.tool.startsWith('jira_')) return;
    try {
      const hasError =
        event.status === 'error' ||
        (event.status === 'completed' && v2ResultText(event.result).includes('Error:'));
      recordToolExecuteAfter(event.tool, event.sessionID, hasError);
    } catch {
      // Never throw from hooks
    }
  });
}

/** Cleanup returned from V2 `setup` — the replacement for V1 `dispose`. */
export function disposeJiraPlugin(): void {
  disposePluginState();
}

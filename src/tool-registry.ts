// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import type { ToolContext, ToolDefinition } from '@opencode-ai/plugin';
import { jiraGetIssueTool } from './tools/jira-get-issue';
import { jiraAddCommentTool } from './tools/jira-add-comment';
import { jiraTransitionIssueTool } from './tools/jira-transition-issue';
import { jiraExtractIssueKeyTool } from './tools/jira-extract-issue-key';
import { jiraEditDescriptionTool } from './tools/jira-edit-description';
import { jiraSyncProgressTool } from './tools/jira-sync-progress';
import { jiraValidateConfigTool } from './tools/jira-validate-config';
import { jiraAssignIssueTool } from './tools/jira-assign-issue';
import { jiraGetTransitionsTool } from './tools/jira-get-transitions';
import { jiraSearchUsersTool } from './tools/jira-search-users';
import { jiraSearchIssuesTool } from './tools/jira-search-issues';
import { jiraCreateIssueTool } from './tools/jira-create-issue';
import { jiraGetCreateMetaTool } from './tools/jira-get-create-meta';
import { jiraSprintListTool } from './tools/jira-sprint-list';
import { jiraSprintAssignTool } from './tools/jira-sprint-assign';

/**
 * Single source of truth for tool names and implementations. Both the V1
 * `tool` map and the V2 `ctx.tool.transform` registration are built from this,
 * so the two runtimes can never drift apart. Names stay byte-identical.
 */
export const JIRA_TOOLS: Record<string, ToolDefinition> = {
  jira_get_issue: jiraGetIssueTool,
  jira_add_comment: jiraAddCommentTool,
  jira_transition_issue: jiraTransitionIssueTool,
  jira_extract_issue_key: jiraExtractIssueKeyTool,
  jira_edit_description: jiraEditDescriptionTool,
  jira_sync_progress: jiraSyncProgressTool,
  jira_validate_config: jiraValidateConfigTool,
  jira_assign_issue: jiraAssignIssueTool,
  jira_get_transitions: jiraGetTransitionsTool,
  jira_search_users: jiraSearchUsersTool,
  jira_search_issues: jiraSearchIssuesTool,
  jira_create_issue: jiraCreateIssueTool,
  jira_get_create_meta: jiraGetCreateMetaTool,
  jira_sprint_list: jiraSprintListTool,
  jira_sprint_assign: jiraSprintAssignTool,
};

/**
 * Derive the V2 JSON Schema from a V1 tool definition.
 *
 * `io: 'input'` keeps optional/defaulted fields optional, matching the contract
 * the model already sees under V1. The `$schema` dialect marker is noise for
 * the tool registry, and an empty `properties` object is required for tools
 * with no args (`jira_validate_config`).
 */
export function toJsonSchema(def: ToolDefinition): Record<string, unknown> {
  const schema = tool.schema.object(def.args);
  const json = tool.schema.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  if (!json.type) json.type = 'object';
  if (!json.properties) json.properties = {};
  return json;
}

/**
 * V1 tools return a string or a `{ output }` object; V2 always wants the
 * textual payload inside `{ content }`.
 */
export function toolResultToContent(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    const output = (result as { output?: unknown }).output;
    if (typeof output === 'string') return output;
  }
  try {
    return JSON.stringify(result, null, 2) ?? String(result);
  } catch {
    return String(result);
  }
}

/**
 * V2 tool contexts carry no `directory`/`worktree`; they expose `signal`
 * instead of `abort` and have no `metadata`/`ask`. The tool bodies only read
 * `directory` (from the captured load location), so a thin compatibility
 * context keeps the shared tool code identical across runtimes.
 */
export function v1ToolContext(
  directory: string,
  context: V2ToolExecutionContext,
): ToolContext {
  return {
    sessionID: context.sessionID,
    messageID: context.messageID,
    agent: context.agent,
    directory,
    worktree: directory,
    // Lazy: V2 opts a tool into cooperative stop only when the tool body reads
    // `abort`. Reading `context.signal` eagerly would opt every tool in.
    get abort() {
      return context.signal;
    },
    metadata: () => {},
    ask: async () => {},
  };
}

// ────────────────────────────────────────────────────────────────
// V2 (Promise plugin API) registration
// ────────────────────────────────────────────────────────────────

/** Structural subset of the V2 tool context that the adapters need. */
export interface V2ToolExecutionContext {
  readonly sessionID: string;
  readonly messageID: string;
  readonly agent: string;
  readonly signal: AbortSignal;
}

export interface V2ToolRegistration {
  name: string;
  description: string;
  input: Record<string, unknown>;
  execute: (input: unknown, context: V2ToolExecutionContext) => Promise<{ content: string }>;
}

export interface V2ToolEditor {
  add: (registration: V2ToolRegistration) => void;
}

/**
 * Wrap one V1 tool definition as a V2 registration.
 *
 * The V2 `execute` re-parses the input through the original zod object so that
 * defaults and coercion behave exactly as they do in V1, and normalises the
 * result to the V2 `{ content }` shape.
 */
export function toV2Registration(
  name: string,
  definition: ToolDefinition,
  directory: string,
): V2ToolRegistration {
  const argsSchema = tool.schema.object(definition.args);
  return {
    name,
    description: definition.description,
    input: toJsonSchema(definition),
    async execute(rawInput, context) {
      const input = argsSchema.parse(rawInput ?? {}) as Parameters<typeof definition.execute>[0];
      const result = await definition.execute(input, v1ToolContext(directory, context));
      return { content: toolResultToContent(result) };
    },
  };
}

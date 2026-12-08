// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { loadConfig } from '../config';
import { createJiraClient } from '../jira-client';
import { logDebugEvent } from '../debug-logger';
import { boardIdFor, formatSprintLine } from '../sprints';

const ALLOWED_STATES = ['active', 'future', 'closed'] as const;

export const jiraSprintListTool = tool({
  description: 'List active/future (optionally closed) sprints for a Jira Agile board. Uses the Agile API, not JQL.',

  args: {
    boardId: tool.schema.number().optional().describe('Agile board id (default: "sprint.boardId" from .opencode/jira.json)'),
    states: tool.schema.string().optional().describe('Comma-separated sprint states: active,future,closed (default: active,future)'),
  },

  async execute(args, ctx) {
    const boardIdArg = args.boardId as number | undefined;
    const statesRaw = args.states as string | undefined;

    logDebugEvent('jira_sprint_list.start', { boardId: boardIdArg, statesRaw });

    try {
      const config = loadConfig(ctx.directory);
      if (!config.enabled) return 'Jira plugin is disabled. Enable it in .opencode/jira.json.';

      const client = createJiraClient(config);
      if (!client) return 'Jira client not configured. Check credentials in .opencode/jira.json or environment variables.';

      const boardId = boardIdArg ?? boardIdFor(config);
      if (boardId === undefined) {
        return 'No boardId configured. Pass boardId or set "sprint": {"boardId": <id>} in .opencode/jira.json.';
      }

      const states = statesRaw
        ? statesRaw.split(',').map((state) => state.trim().toLowerCase()).filter(Boolean)
        : ['active', 'future'];

      const invalid = states.filter((state) => !ALLOWED_STATES.includes(state as typeof ALLOWED_STATES[number]));
      if (invalid.length > 0) {
        return `Invalid sprint state(s): ${invalid.join(', ')}. Allowed: ${ALLOWED_STATES.join(', ')}.`;
      }

      const result = await client.listSprints(boardId, states);
      if ('error' in result) {
        return `Failed to list sprints: ${result.message}`;
      }

      if (result.sprints.length === 0) {
        return `No sprints found on board ${boardId} for state(s) ${states.join(',')}.`;
      }

      const lines = [`Sprints on board ${boardId} (${states.join(',')}):`];
      for (const sprint of result.sprints) {
        lines.push(`  - ${formatSprintLine(sprint)}`);
      }

      logDebugEvent('jira_sprint_list.success', { boardId, count: result.sprints.length });
      return lines.join('\n');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('jira_sprint_list.error', { error: msg });
      return `Error: ${msg}`;
    }
  },
});

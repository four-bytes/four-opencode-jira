// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { loadConfig } from '../config';
import { createJiraClient } from '../jira-client';
import { logDebugEvent } from '../debug-logger';
import { boardIdFor, parseIssueKeys, resolveSprint } from '../sprints';

export const jiraSprintAssignTool = tool({
  description: 'Move one or more issues into an active/future sprint via the Jira Agile API. Reports success per issue and refuses closed sprints.',

  args: {
    issues: tool.schema.string().describe('Comma-separated issue keys (e.g. "SESSION-1326,SESSION-1328")'),
    sprintId: tool.schema.number().optional().describe('Numeric sprint id to move the issues into'),
    sprint: tool.schema.string().optional().describe('Sprint name or numeric id (resolved via the Agile API)'),
    boardId: tool.schema.number().optional().describe('Agile board id used to resolve a sprint name (default: "sprint.boardId")'),
  },

  async execute(args, ctx) {
    const issuesRaw = args.issues as string;
    const sprintIdArg = args.sprintId as number | undefined;
    const sprintArg = args.sprint as string | undefined;
    const boardIdArg = args.boardId as number | undefined;

    logDebugEvent('jira_sprint_assign.start', { sprintId: sprintIdArg, sprint: sprintArg, boardId: boardIdArg });

    try {
      const issueKeys = parseIssueKeys(issuesRaw);
      if (issueKeys.length === 0) {
        return 'No valid issue keys given. Expected keys like SESSION-123.';
      }

      const config = loadConfig(ctx.directory);
      if (!config.enabled) return 'Jira plugin is disabled. Enable it in .opencode/jira.json.';

      const client = createJiraClient(config);
      if (!client) return 'Jira client not configured. Check credentials in .opencode/jira.json or environment variables.';

      // The `sprint` argument is either a numeric id or a name; config name is
      // intentionally not used as an implicit default.
      let sprintId = sprintIdArg;
      let sprintName: string | undefined;
      if (sprintId === undefined && sprintArg !== undefined && sprintArg.trim() !== '') {
        const trimmed = sprintArg.trim();
        if (/^\d+$/.test(trimmed)) {
          sprintId = Number(trimmed);
        } else {
          sprintName = trimmed;
        }
      }

      const boardId = boardIdArg ?? boardIdFor(config);

      const sprint = await resolveSprint(client, { sprintId, sprintName, boardId });
      if ('error' in sprint) {
        return `Failed to assign sprint: ${sprint.message}`;
      }

      const result = await client.assignIssuesToSprint(sprint.id, issueKeys);
      if ('error' in result) {
        return `Failed to assign sprint: ${result.message}`;
      }

      const lines = [`Sprint "${sprint.name}" (${sprint.id}, ${sprint.state}):`];
      for (const key of result.accepted) {
        if (result.present.includes(key)) {
          lines.push(`  ✅ ${key}`);
        } else if (result.missing.includes(key)) {
          lines.push(`  ❌ ${key} — not in the sprint after assignment`);
        } else if (result.verificationError) {
          lines.push(`  • ${key} — assignment unverified`);
        }
      }
      if (result.verificationError) {
        lines.push(`Verification failed: ${result.verificationError} (assignment request returned success).`);
      }

      logDebugEvent('jira_sprint_assign.success', {
        sprintId: sprint.id,
        accepted: result.accepted.length,
        missing: result.missing.length,
      });
      return lines.join('\n');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('jira_sprint_assign.error', { error: msg });
      return `Error: ${msg}`;
    }
  },
});

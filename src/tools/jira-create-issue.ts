// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { tool } from '@opencode-ai/plugin';
import { loadConfig } from '../config';
import { createJiraClient } from '../jira-client';
import { logDebugEvent } from '../debug-logger';
import { formatComment } from '../comment-formatter';
import { boardIdFor, resolveSprint } from '../sprints';
import { formatPriorityOptions, matchPriority, priorityOptions } from '../create-meta';
import type { CreatedIssue } from '../types';

/** Pull a sprint id out of the shapes Jira uses for `customfield_10020`. */
function toSprintId(value: unknown): number | undefined {
  let candidate: unknown = value;
  if (Array.isArray(candidate)) candidate = candidate[0];
  if (candidate !== null && typeof candidate === 'object' && 'id' in candidate) {
    candidate = (candidate as { id: unknown }).id;
  }
  const id = Number(candidate);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

// ────────────────────────────────────────────────────────────────
// Tool definition
// ────────────────────────────────────────────────────────────────

export const jiraCreateIssueTool = tool({
  description: 'Create a new Jira issue in the configured project. Supports summary, markdown description, issue type, priority, labels, assignee, and custom fields (customFields JSON).',

  args: {
    projectKey: tool.schema.string().describe('Jira project key (e.g. "SESSION")'),
    summary: tool.schema.string().describe('Issue summary/title'),
    description: tool.schema.string().optional().describe('Issue description in markdown (converted to ADF)'),
    issueType: tool.schema.string().optional().describe('Issue type name (default if omitted: config.defaultIssueType, fallback "Story")'),
    priority: tool.schema.string().optional().describe('Priority name (e.g. "High", "Medium", "Low")'),
    labels: tool.schema.string().optional().describe('Comma-separated label names (e.g. "bug,frontend")'),
    assignee: tool.schema.string().optional().describe('Jira account ID of the assignee'),
    customFields: tool.schema.string().optional().describe('Custom field values as a JSON object keyed by field id (e.g. {"customfield_10495": {"value": "High"}}). Select/list fields need {value} or {id}; plain strings pass through.'),
    sprint: tool.schema.string().optional().describe('Sprint id or name to move the created issue into via the Agile API (use this for Stories; the create screen may not accept the sprint field).'),
  },

  async execute(args, ctx) {
    const projectKey = args.projectKey as string;
    const summary = args.summary as string;
    const description = args.description as string | undefined;
    const issueType = args.issueType as string | undefined;
    const priority = args.priority as string | undefined;
    const labelsRaw = args.labels as string | undefined;
    const assigneeArg = (args.assignee as string | undefined)?.trim();
    const customFieldsRaw = args.customFields as string | undefined;
    let sprintRequest = args.sprint as string | undefined;

    logDebugEvent('jira_create_issue.start', { projectKey, summary });

    try {
      const config = loadConfig(ctx.directory);

      if (!config.enabled) {
        return 'Jira integration is disabled in this project.';
      }

      const client = createJiraClient(config);
      if (!client) {
        const missing: string[] = [];
        const hasBaseUrl = config.baseUrl || process.env[config.baseUrlEnv];
        const hasEmail = config.email || process.env[config.emailEnv];
        const hasApiToken = config.apiToken || process.env[config.apiTokenEnv];
        if (!hasBaseUrl) missing.push(config.baseUrlEnv);
        if (!hasEmail) missing.push(config.emailEnv);
        if (!hasApiToken) missing.push(config.apiTokenEnv);
        return `Jira not configured. Missing: ${missing.length ? missing.join(', ') : 'unknown credentials'}.`;
      }

      // An explicit assignee argument wins; otherwise fall back to the
      // configured default account id (empty string falls through). Guard the
      // config value: a non-string entry must not crash the trim call.
      const configuredAssignee = typeof config.assigneeAccountId === 'string'
        ? config.assigneeAccountId.trim()
        : undefined;
      const assignee = assigneeArg || configuredAssignee;

      // Convert markdown description to ADF
      const formatted = description
        ? formatComment('adf', { summary: '', details: description })
        : undefined;
      const descAdf = typeof formatted === 'string'
        ? { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: formatted }] }] }
        : formatted;

      // Parse comma-separated labels into array
      const labels = labelsRaw
        ? labelsRaw.split(',').map(l => l.trim()).filter(Boolean)
        : undefined;

      // Parse custom fields JSON — must be a flat object keyed by field id
      let customFields: Record<string, unknown> | undefined;
      if (customFieldsRaw) {
        try {
          const parsed = JSON.parse(customFieldsRaw);
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return 'Error: customFields must be a JSON object (e.g. {"customfield_10495": {"value": "High"}}).';
          }
          customFields = parsed as Record<string, unknown>;
        } catch {
          return 'Error: customFields is not valid JSON.';
        }
      }

      // Story screens reject customfield_10020 (sprint) with a 400. Pull the
      // sprint out here and assign it through the Agile API after creation.
      if (customFields && 'customfield_10020' in customFields) {
        const extracted = toSprintId(customFields.customfield_10020);
        delete customFields.customfield_10020;
        if (sprintRequest === undefined && extracted !== undefined) {
          sprintRequest = String(extracted);
        }
      }

      // Build params — only include optional fields when they have values
      const resolvedIssueType = issueType || config.defaultIssueType || 'Story';

      // Validate the requested priority against the create screen before
      // creating anything. Best effort: if any metadata request fails or the
      // issue type cannot be resolved, proceed with the user-supplied value
      // and remember that validation was skipped.
      let resolvedPriority = priority;
      let matchedPriorityId: string | undefined;
      let priorityValidationSkipped = false;
      if (priority) {
        try {
          const types = await client.getCreateMetaIssueTypes(projectKey);
          const type = 'error' in types
            ? undefined
            : types.issueTypes.find(t => t.name.toLowerCase() === resolvedIssueType.toLowerCase());

          if (!type) {
            priorityValidationSkipped = true;
          } else {
            const meta = await client.getCreateMetaFields(projectKey, type.id);
            if ('error' in meta) {
              priorityValidationSkipped = true;
            } else {
              const options = priorityOptions(meta.fields);
              if (options.length === 0) {
                priorityValidationSkipped = true;
              } else {
                const match = matchPriority(options, priority);
                if (!match) {
                  const allowed = formatPriorityOptions(options);
                  return `Error: Invalid priority "${priority}". Allowed values for ${projectKey}/${type.name}: ${allowed}. The issue was not created.`;
                }
                resolvedPriority = match.value;
                if (match.id) matchedPriorityId = match.id;
              }
            }
          }
        } catch (err) {
          priorityValidationSkipped = true;
          const msg = err instanceof Error ? err.message : String(err);
          logDebugEvent('jira_create_issue.priority_validation_error', { priority, error: msg });
        }
      }

      const params: {
        projectKey: string;
        summary: string;
        description?: object;
        issueType: string;
        priority?: string;
        priorityId?: string;
        labels?: string[];
        assignee?: string;
        customFields?: Record<string, unknown>;
      } = { projectKey, summary, issueType: resolvedIssueType };

      if (descAdf) params.description = descAdf;
      if (resolvedPriority) params.priority = resolvedPriority;
      if (matchedPriorityId) params.priorityId = matchedPriorityId;
      if (labels && labels.length > 0) params.labels = labels;
      if (assignee) params.assignee = assignee;
      if (customFields) params.customFields = customFields;

      const result = await client.createIssue(params);

      if ('error' in result && result.error) {
        // Only rewrite a priority 400 when we could not validate the value
        // beforehand. If validation ran and succeeded, Jira's message may
        // describe a different field — keep the generic error so the real
        // cause is not masked.
        if (
          priorityValidationSkipped === true &&
          resolvedPriority &&
          result.status === 400 &&
          /priorit/i.test(result.message)
        ) {
          const requested = priority ?? resolvedPriority;
          return `Error: Jira rejected the priority "${requested}". Create metadata was unavailable, so the value could not be validated. Retry with a valid priority or omit the priority argument. The issue was not created.`;
        }

        return `Error creating issue: ${result.message}`;
      }

      const created = result as CreatedIssue;

      // Build the base URL for the browse link
      const baseUrl = config.baseUrl || process.env[config.baseUrlEnv] || '';

      let responseText = `Issue created: ${created.key}\nURL: ${baseUrl}/browse/${created.key}\n\nSummary: ${summary}`;

      if (sprintRequest !== undefined && sprintRequest.trim() !== '') {
        const trimmed = sprintRequest.trim();
        const sprintOpts = /^\d+$/.test(trimmed)
          ? { sprintId: Number(trimmed) }
          : { sprintName: trimmed, boardId: boardIdFor(config) };

        const sprint = await resolveSprint(client, sprintOpts);
        if ('error' in sprint) {
          responseText += `\n\nIssue created, but sprint assignment failed: ${sprint.message}`;
          return responseText;
        }

        const assigned = await client.assignIssuesToSprint(sprint.id, [created.key]);
        if ('error' in assigned) {
          responseText += `\n\nIssue created, but sprint assignment failed: ${assigned.message}`;
          return responseText;
        }

        responseText += `\n\nSprint: ${sprint.name} (${sprint.id}) — issue moved.`;
        if (assigned.missing.length > 0) {
          responseText += `\nWarning: ${created.key} not in the sprint after assignment.`;
        }
        if (assigned.verificationError) {
          responseText += `\nVerification failed: ${assigned.verificationError}`;
        }
      }

      return responseText;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logDebugEvent('jira_create_issue.error', { error: msg });
      return `Error: ${msg}`;
    }
  },
});

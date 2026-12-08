// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { JiraConfig, JiraError, Sprint } from './types';
import type { JiraClient } from './jira-client';

/**
 * Resolve the default Agile board id for the sprint tools.
 *
 * New config wins over the legacy shape; only a finite positive integer is
 * accepted so a stray string in `jira.json` cannot reach a URL.
 */
export function boardIdFor(config: JiraConfig): number | undefined {
  const raw = config.sprint?.boardId ?? config.workflow?.currentSprint?.boardId;
  if (raw === undefined) return undefined;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

/**
 * Parse a comma/whitespace/newline separated issue-key list.
 * Invalid tokens are dropped; the result is unique, uppercased and in input order.
 */
export function parseIssueKeys(raw: string): string[] {
  const keys = new Set<string>();
  for (const token of raw.split(/[\s,]+/)) {
    const key = token.trim().toUpperCase();
    if (/^[A-Z][A-Z0-9]+-\d+$/.test(key)) keys.add(key);
  }
  return [...keys];
}

/**
 * Resolve a sprint by id or, when a board id is known, by exact (case-insensitive)
 * name. Returns the resolved `Sprint` or a structured `JiraError`.
 */
export async function resolveSprint(
  client: JiraClient,
  opts: { sprintId?: number; sprintName?: string; boardId?: number },
): Promise<Sprint | JiraError> {
  if (opts.sprintId !== undefined) {
    return client.getSprint(opts.sprintId);
  }

  if (opts.sprintName) {
    if (opts.boardId === undefined) {
      return {
        error: true,
        status: 0,
        message: 'No boardId configured. Pass boardId or set "sprint": {"boardId": <id>} in .opencode/jira.json.',
      };
    }

    const list = await client.listSprints(opts.boardId, ['active', 'future', 'closed']);
    if ('error' in list) return list;

    const wanted = opts.sprintName.toLowerCase();
    const matches = list.sprints.filter((sprint) => sprint.name.toLowerCase() === wanted);
    if (matches.length === 0) {
      const available = list.sprints.map((sprint) => sprint.name).join(', ') || '(none)';
      return {
        error: true,
        status: 0,
        message: `Sprint "${opts.sprintName}" not found on board ${opts.boardId}. Available: ${available}`,
      };
    }
    // Multiple exact matches: the first (newest listing order) wins.
    return matches[0]!;
  }

  return { error: true, status: 0, message: 'Pass a sprint id or sprint name.' };
}

/** One human-readable sprint line: `5331  active  November 2026  2026-10-26 → 2026-11-08`. */
export function formatSprintLine(sprint: Sprint): string {
  const parts = [String(sprint.id), sprint.state, sprint.name];
  if (sprint.startDate || sprint.endDate) {
    parts.push(`${sprint.startDate ?? '?'} → ${sprint.endDate ?? '?'}`);
  }
  return parts.join('  ');
}

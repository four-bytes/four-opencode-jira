// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

// ---------------------------------------------------------------------------
// Sprint tools — offline. Global fetch is stubbed; config lives in a temp dir.
// ---------------------------------------------------------------------------

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jiraSprintListTool } from '../src/tools/jira-sprint-list';
import { jiraSprintAssignTool } from '../src/tools/jira-sprint-assign';
import { jiraCreateIssueTool } from '../src/tools/jira-create-issue';

const realFetch = globalThis.fetch;
const savedEnv = {
  JIRA_BASE_URL: process.env.JIRA_BASE_URL,
  JIRA_EMAIL: process.env.JIRA_EMAIL,
  JIRA_API_TOKEN: process.env.JIRA_API_TOKEN,
};

const NOVEMBER = {
  id: 5331,
  name: 'November 2026',
  state: 'active',
  startDate: '2026-10-26T00:00:00.000Z',
  endDate: '2026-11-08T00:00:00.000Z',
  originBoardId: 916,
};
const DECEMBER = {
  id: 5400,
  name: 'December 2026',
  state: 'future',
  startDate: '2026-11-09T00:00:00.000Z',
  endDate: '2026-12-20T00:00:00.000Z',
  originBoardId: 916,
};

let boardDir: string;
let noBoardDir: string;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function ctxFor(directory: string) {
  return { directory } as never;
}

/** Stub global fetch; an unrouted request is a hard test failure. */
function installFetch(handler: (url: string, init: RequestInit) => Response | undefined) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    const response = handler(url, init);
    if (!response) throw new Error(`Unexpected fetch: ${init.method ?? 'GET'} ${url}`);
    return response;
  }) as unknown as typeof fetch;
  return calls;
}

beforeAll(() => {
  boardDir = mkdtempSync(join(tmpdir(), 'four-jira-sprint-board-'));
  mkdirSync(join(boardDir, '.opencode'), { recursive: true });
  writeFileSync(
    join(boardDir, '.opencode', 'jira.json'),
    JSON.stringify({ projectKey: 'SESSION', sprint: { boardId: 916 } }),
  );

  noBoardDir = mkdtempSync(join(tmpdir(), 'four-jira-sprint-noboard-'));
  mkdirSync(join(noBoardDir, '.opencode'), { recursive: true });
  writeFileSync(
    join(noBoardDir, '.opencode', 'jira.json'),
    JSON.stringify({ projectKey: 'SESSION' }),
  );

  process.env.JIRA_BASE_URL = 'https://jira.example.com';
  process.env.JIRA_EMAIL = 'user@example.com';
  process.env.JIRA_API_TOKEN = 'secret';
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

afterAll(() => {
  rmSync(boardDir, { recursive: true, force: true });
  rmSync(noBoardDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = realFetch;
});

describe('jira_sprint_list', () => {
  it('lists active/future sprints for the configured board', async () => {
    installFetch((url, init) => {
      if (init.method === 'GET' && url.includes('/rest/agile/1.0/board/916/sprint')) {
        return json({ values: [NOVEMBER, DECEMBER], isLast: true });
      }
      return undefined;
    });

    const out = await jiraSprintListTool.execute({}, ctxFor(boardDir)) as string;

    expect(out).toContain('Sprints on board 916 (active,future):');
    expect(out).toContain('5331');
    expect(out).toContain('November 2026');
    expect(out).toContain('active');
    expect(out).toContain('5400');
    expect(out).toContain('December 2026');
    expect(out).toContain('future');
  });

  it('returns an actionable config hint when no boardId is configured', async () => {
    installFetch(() => {
      throw new Error('fetch must not be called without a boardId');
    });

    const out = await jiraSprintListTool.execute({}, ctxFor(noBoardDir)) as string;

    expect(out).toContain('No boardId configured');
    expect(out).toContain('"sprint": {"boardId": <id>}');
  });
});

describe('jira_sprint_assign', () => {
  it('resolves a sprint by name and moves two issues', async () => {
    installFetch((url, init) => {
      if (init.method === 'GET' && url.includes('/rest/agile/1.0/board/916/sprint')) {
        return json({ values: [NOVEMBER, DECEMBER], isLast: true });
      }
      if (init.method === 'GET' && url.endsWith('/rest/agile/1.0/sprint/5331')) {
        return json(NOVEMBER);
      }
      if (init.method === 'POST' && url.endsWith('/rest/agile/1.0/sprint/5331/issue')) {
        return new Response(null, { status: 204 });
      }
      if (init.method === 'GET' && url.includes('/rest/agile/1.0/sprint/5331/issue?jql=')) {
        return json({ issues: [{ key: 'SESSION-1326' }, { key: 'SESSION-1328' }] });
      }
      return undefined;
    });

    const out = await jiraSprintAssignTool.execute(
      { issues: 'SESSION-1326,SESSION-1328', sprint: 'November 2026' },
      ctxFor(boardDir),
    ) as string;

    expect(out).toContain('Sprint "November 2026" (5331, active):');
    expect(out).toContain('✅ SESSION-1326');
    expect(out).toContain('✅ SESSION-1328');
  });

  it('refuses a closed sprint and does not POST', async () => {
    const calls = installFetch((url, init) => {
      if (init.method === 'GET' && url.endsWith('/rest/agile/1.0/sprint/5331')) {
        return json({ ...NOVEMBER, state: 'closed' });
      }
      return undefined;
    });

    const out = await jiraSprintAssignTool.execute(
      { issues: 'SESSION-1', sprintId: 5331 },
      ctxFor(boardDir),
    ) as string;

    expect(out).toContain('closed');
    expect(calls.some((call) => call.init.method === 'POST')).toBe(false);
  });
});

describe('jira_create_issue sprint handling', () => {
  it('extracts customfield_10020 and assigns via the Agile API', async () => {
    const calls = installFetch((url, init) => {
      if (init.method === 'POST' && url.endsWith('/rest/api/3/issue')) {
        return json({ id: '10001', key: 'SESSION-900', self: 'https://jira.example.com/rest/api/3/issue/10001' }, 201);
      }
      if (init.method === 'GET' && url.endsWith('/rest/agile/1.0/sprint/5331')) {
        return json(NOVEMBER);
      }
      if (init.method === 'POST' && url.endsWith('/rest/agile/1.0/sprint/5331/issue')) {
        return new Response(null, { status: 204 });
      }
      if (init.method === 'GET' && url.includes('/rest/agile/1.0/sprint/5331/issue?jql=')) {
        return json({ issues: [{ key: 'SESSION-900' }] });
      }
      return undefined;
    });

    const out = await jiraCreateIssueTool.execute(
      {
        projectKey: 'SESSION',
        summary: 'Sprint story',
        customFields: JSON.stringify({ customfield_10020: [{ id: 5331 }] }),
      },
      ctxFor(boardDir),
    ) as string;

    const create = calls.find((call) => call.init.method === 'POST' && call.url.endsWith('/rest/api/3/issue'));
    expect(create).toBeDefined();
    const payload = JSON.parse(String(create!.init.body));
    expect(payload.fields.customfield_10020).toBeUndefined();

    expect(calls.some((call) => call.init.method === 'POST' && call.url.endsWith('/rest/agile/1.0/sprint/5331/issue'))).toBe(true);
    expect(out).toContain('Issue created: SESSION-900');
    expect(out).toContain('Sprint: November 2026 (5331) — issue moved.');
  });

  it('resolves a sprint by name after creating the issue', async () => {
    installFetch((url, init) => {
      if (init.method === 'POST' && url.endsWith('/rest/api/3/issue')) {
        return json({ id: '10002', key: 'SESSION-901', self: 'https://jira.example.com/rest/api/3/issue/10002' }, 201);
      }
      if (init.method === 'GET' && url.includes('/rest/agile/1.0/board/916/sprint')) {
        return json({ values: [NOVEMBER, DECEMBER], isLast: true });
      }
      if (init.method === 'GET' && url.endsWith('/rest/agile/1.0/sprint/5331')) {
        return json(NOVEMBER);
      }
      if (init.method === 'POST' && url.endsWith('/rest/agile/1.0/sprint/5331/issue')) {
        return new Response(null, { status: 204 });
      }
      if (init.method === 'GET' && url.includes('/rest/agile/1.0/sprint/5331/issue?jql=')) {
        return json({ issues: [{ key: 'SESSION-901' }] });
      }
      return undefined;
    });

    const out = await jiraCreateIssueTool.execute(
      { projectKey: 'SESSION', summary: 'Named sprint story', sprint: 'November 2026' },
      ctxFor(boardDir),
    ) as string;

    expect(out).toContain('Issue created: SESSION-901');
    expect(out).toContain('Sprint: November 2026 (5331) — issue moved.');
  });
});

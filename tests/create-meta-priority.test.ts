// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

// ---------------------------------------------------------------------------
// Priority handling in jira_get_create_meta / jira_create_issue — offline.
// Global fetch is stubbed; config lives in a temp dir.
// ---------------------------------------------------------------------------

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jiraGetCreateMetaTool } from '../src/tools/jira-get-create-meta';
import { jiraCreateIssueTool } from '../src/tools/jira-create-issue';

const realFetch = globalThis.fetch;
const savedEnv = {
  JIRA_BASE_URL: process.env.JIRA_BASE_URL,
  JIRA_EMAIL: process.env.JIRA_EMAIL,
  JIRA_API_TOKEN: process.env.JIRA_API_TOKEN,
};

let dir: string;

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

const TYPES_MATCH = '/rest/api/3/issue/createmeta/SESSION/issuetypes';
const FIELDS_MATCH = '/rest/api/3/issue/createmeta/SESSION/issuetypes/10001';

function typesResponse(): Response {
  return json({ issueTypes: [{ id: '10001', name: 'Story' }], total: 1 });
}

function fieldsResponse(values: Array<{ id: string; name: string }>): Response {
  return json({
    fields: [{ required: false, fieldId: 'priority', name: 'Priority', allowedValues: values }],
    total: 1,
  });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'four-jira-priority-'));
  mkdirSync(join(dir, '.opencode'), { recursive: true });
  writeFileSync(join(dir, '.opencode', 'jira.json'), JSON.stringify({ projectKey: 'SESSION' }));

  process.env.JIRA_BASE_URL = 'https://jira.example.com';
  process.env.JIRA_EMAIL = 'user@example.com';
  process.env.JIRA_API_TOKEN = 'secret';
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = realFetch;
});

describe('jira_get_create_meta priority values', () => {
  it('lists allowed priority values from the create screen', async () => {
    installFetch((url) => {
      if (url.includes(FIELDS_MATCH)) {
        return fieldsResponse([
          { id: '1', name: 'Highest' },
          { id: '2', name: 'Medium' },
          { id: '3', name: 'Low' },
        ]);
      }
      if (url.includes(TYPES_MATCH)) return typesResponse();
      return undefined;
    });

    const out = await jiraGetCreateMetaTool.execute(
      { projectKey: 'SESSION', issueType: 'Story' },
      ctxFor(dir),
    ) as string;

    expect(out).toContain('Priority values (3):');
    expect(out).toContain('- Highest');
    expect(out).toContain('- Medium');
    expect(out).toContain('- Low');
  });
});

describe('jira_create_issue priority validation', () => {
  it('rejects an unknown priority before creating and lists the allowed values', async () => {
    const calls = installFetch((url, init) => {
      if (init.method === 'GET' && url.includes(FIELDS_MATCH)) {
        return fieldsResponse([{ id: '1', name: 'Highest' }, { id: '3', name: 'Low' }]);
      }
      if (init.method === 'GET' && url.includes(TYPES_MATCH)) return typesResponse();
      if (init.method === 'POST' && url.endsWith('/rest/api/3/issue')) {
        return json({ id: '1', key: 'SESSION-1', self: 'x' }, 201);
      }
      return undefined;
    });

    const out = await jiraCreateIssueTool.execute(
      { projectKey: 'SESSION', summary: 'Test', priority: 'Medium' },
      ctxFor(dir),
    ) as string;

    expect(out).toContain('Invalid priority');
    expect(out).toContain('Highest, Low');
    expect(out).toContain('The issue was not created.');
    expect(calls.some((call) => call.init.method === 'POST' && call.url.endsWith('/rest/api/3/issue'))).toBe(false);
  });

  it('sends the canonical priority name for a case-insensitive match', async () => {
    const calls = installFetch((url, init) => {
      if (init.method === 'GET' && url.includes(FIELDS_MATCH)) {
        return fieldsResponse([{ id: '2', name: 'Medium' }]);
      }
      if (init.method === 'GET' && url.includes(TYPES_MATCH)) return typesResponse();
      if (init.method === 'POST' && url.endsWith('/rest/api/3/issue')) {
        return json({ id: '10', key: 'SESSION-10', self: 'x' }, 201);
      }
      return undefined;
    });

    const out = await jiraCreateIssueTool.execute(
      { projectKey: 'SESSION', summary: 'Test', priority: 'medium' },
      ctxFor(dir),
    ) as string;

    expect(out).toContain('Issue created: SESSION-10');

    const create = calls.find((call) => call.init.method === 'POST' && call.url.endsWith('/rest/api/3/issue'));
    expect(create).toBeDefined();
    const payload = JSON.parse(String(create!.init.body));
    expect(payload.fields.priority).toEqual({ name: 'Medium' });
  });

  it('does not call createmeta and sends no priority when omitted', async () => {
    const calls = installFetch((url, init) => {
      if (init.method === 'POST' && url.endsWith('/rest/api/3/issue')) {
        return json({ id: '11', key: 'SESSION-11', self: 'x' }, 201);
      }
      return undefined;
    });

    const out = await jiraCreateIssueTool.execute(
      { projectKey: 'SESSION', summary: 'No priority' },
      ctxFor(dir),
    ) as string;

    expect(out).toContain('Issue created: SESSION-11');
    expect(calls).toHaveLength(1);
    expect(calls.some((call) => call.url.includes('/createmeta/'))).toBe(false);
    const payload = JSON.parse(String(calls[0]!.init.body));
    expect('priority' in payload.fields).toBe(false);
  });
});

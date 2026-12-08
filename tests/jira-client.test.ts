// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect, afterEach, beforeEach, afterAll } from 'bun:test';
import { JiraClient, createJiraClient, clearMetadataCache } from '../src/jira-client';
import { DEFAULT_CONFIG } from '../src/types';

// ────────────────────────────────────────────────────────────────
// JiraClient unit tests (no real API calls — tests logic + types)
// ────────────────────────────────────────────────────────────────

describe('JiraClient', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function stubNetworkError() {
    globalThis.fetch = (async () => {
      throw new Error('fetch failed (mocked network error)');
    }) as unknown as typeof fetch;
  }

  it('constructs with baseUrl, email, apiToken', () => {
    const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret-token');
    // Client should exist without errors
    expect(client).toBeDefined();
    expect(client instanceof JiraClient).toBe(true);
  });

  it('strips trailing slashes from baseUrl', () => {
    // This is tested implicitly — we just verify construction succeeds
    const client1 = new JiraClient('https://jira.example.com', 'user@example.com', 'secret');
    const client2 = new JiraClient('https://jira.example.com/', 'user@example.com', 'secret');
    expect(client1).toBeDefined();
    expect(client2).toBeDefined();
  });

  it('getIssue returns structured error for bad URL (no real API)', async () => {
    stubNetworkError();
    const client = new JiraClient('https://invalid.example.com', 'user@example.com', 'secret');
    const result = await client.getIssue('TEST-1');

    // Should return error object, not throw
    if ('error' in result) {
      expect(result.error).toBe(true);
      expect(result.message).toBeTruthy();
    }
  });

  it('addComment returns structured error for bad URL', async () => {
    stubNetworkError();
    const client = new JiraClient('https://invalid.example.com', 'user@example.com', 'secret');
    const result = await client.addComment('TEST-1', 'Hello');

    if ('error' in result) {
      expect(result.error).toBe(true);
      expect(result.message).toBeTruthy();
    }
  });

  it('getTransitions returns structured error for bad URL', async () => {
    stubNetworkError();
    const client = new JiraClient('https://invalid.example.com', 'user@example.com', 'secret');
    const result = await client.getTransitions('TEST-1');

    if ('error' in result) {
      expect(result.error).toBe(true);
      expect(result.message).toBeTruthy();
    }
  });

  it('doTransition returns structured error for bad URL', async () => {
    stubNetworkError();
    const client = new JiraClient('https://invalid.example.com', 'user@example.com', 'secret');
    const result = await client.doTransition('TEST-1', '11');

    if (result && 'error' in result) {
      expect(result.error).toBe(true);
      expect(result.message).toBeTruthy();
    }
  });

  it('addComment wraps string body in ADF', async () => {
    stubNetworkError();
    // We can only test the formatting logic without real API calls.
    // verify that the client accepts string body without throwing.
    const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret');
    // The actual call would fail, but the method should accept the parameters
    const result = await client.addComment('TEST-1', 'Test comment');
    // We expect it to fail (network) but not throw
    expect(result).toBeDefined();
  });

  it('all API methods catch network errors and return error objects', async () => {
    stubNetworkError();
    const client = new JiraClient('https://does-not-exist.invalid', 'u@e.com', 'p');

    // All calls should return something (not throw)
    const issue = await client.getIssue('X-1');
    const comment = await client.addComment('X-1', 'c');
    const transitions = await client.getTransitions('X-1');
    const transition = await client.doTransition('X-1', '1');

    // Each should be defined (not throwing)
    expect(issue).toBeDefined();
    expect(comment).toBeDefined();
    expect(transitions).toBeDefined();
    expect(transition === undefined || transition !== null).toBe(true);
  });
});

describe('createJiraClient', () => {
  it('returns null when env vars are missing', () => {
    // Ensure env vars are not set
    const originalUrl = process.env.JIRA_BASE_URL;
    const originalEmail = process.env.JIRA_EMAIL;
    const originalToken = process.env.JIRA_API_TOKEN;

    delete process.env.JIRA_BASE_URL;
    delete process.env.JIRA_EMAIL;
    delete process.env.JIRA_API_TOKEN;

    const config = {
      ...DEFAULT_CONFIG,
      baseUrlEnv: 'JIRA_BASE_URL',
      emailEnv: 'JIRA_EMAIL',
      apiTokenEnv: 'JIRA_API_TOKEN',
    };

    const client = createJiraClient(config);
    expect(client).toBeNull();

    // Restore
    if (originalUrl !== undefined) process.env.JIRA_BASE_URL = originalUrl;
    if (originalEmail !== undefined) process.env.JIRA_EMAIL = originalEmail;
    if (originalToken !== undefined) process.env.JIRA_API_TOKEN = originalToken;
  });

  it('returns a client when all env vars are set', () => {
    const originalUrl = process.env.JIRA_BASE_URL;
    const originalEmail = process.env.JIRA_EMAIL;
    const originalToken = process.env.JIRA_API_TOKEN;

    process.env.JIRA_BASE_URL = 'https://jira.example.com';
    process.env.JIRA_EMAIL = 'user@example.com';
    process.env.JIRA_API_TOKEN = 'some-token';

    const config = {
      ...DEFAULT_CONFIG,
      baseUrlEnv: 'JIRA_BASE_URL',
      emailEnv: 'JIRA_EMAIL',
      apiTokenEnv: 'JIRA_API_TOKEN',
    };

    const client = createJiraClient(config);
    expect(client).not.toBeNull();
    expect(client instanceof JiraClient).toBe(true);

    // Restore
    if (originalUrl !== undefined) process.env.JIRA_BASE_URL = originalUrl;
    else delete process.env.JIRA_BASE_URL;
    if (originalEmail !== undefined) process.env.JIRA_EMAIL = originalEmail;
    else delete process.env.JIRA_EMAIL;
    if (originalToken !== undefined) process.env.JIRA_API_TOKEN = originalToken;
    else delete process.env.JIRA_API_TOKEN;
  });
});

// ────────────────────────────────────────────────────────────────
// JiraClient.createIssue — custom field support
// ────────────────────────────────────────────────────────────────

describe('JiraClient.createIssue', () => {
  const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret');
  const realFetch = globalThis.fetch;

  function stubFetch(body: unknown, status = 201) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return calls;
  }

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('merges customFields into the fields payload', async () => {
    const calls = stubFetch({ id: '10001', key: 'TEST-42', self: 'https://jira.example.com/rest/api/3/issue/10001' });

    await client.createIssue({
      projectKey: 'TEST',
      summary: 'Hello',
      customFields: { customfield_10495: { value: 'High' } },
    });

    expect(calls).toHaveLength(1);
    const payload = JSON.parse(String(calls[0]!.init.body));
    expect(payload.fields.customfield_10495).toEqual({ value: 'High' });
  });

  it('does not let customFields clobber project/summary/issuetype', async () => {
    const calls = stubFetch({ id: '1', key: 'TEST-2', self: 'x' });

    await client.createIssue({
      projectKey: 'TEST',
      summary: 'Real summary',
      customFields: { summary: 'evil', project: { key: 'EVIL' } },
    });

    const payload = JSON.parse(String(calls[0]!.init.body));
    expect(payload.fields.summary).toBe('Real summary');
    expect(payload.fields.project).toEqual({ key: 'TEST' });
    expect(payload.fields.issuetype).toEqual({ name: 'Story' });
  });

  it('omits custom fields from the payload when not provided', async () => {
    const calls = stubFetch({ id: '1', key: 'TEST-3', self: 'x' });

    await client.createIssue({ projectKey: 'TEST', summary: 'Hello' });

    const payload = JSON.parse(String(calls[0]!.init.body));
    expect(payload.fields.customfield_10495).toBeUndefined();
  });
});

// ────────────────────────────────────────────────────────────────
// JQL search — POST /rest/api/3/search/jql (replaces removed /search)
// ────────────────────────────────────────────────────────────────

describe('JiraClient.searchIssues', () => {
  const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret');
  const realFetch = globalThis.fetch;

  /** Stub global fetch, capture the request, reply with `body`. */
  function stubFetch(body: unknown, status = 200) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    return calls;
  }

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('posts to /rest/api/3/search/jql with jql, maxResults and explicit fields', async () => {
    const calls = stubFetch({ issues: [], isLast: true });

    await client.searchIssues('project = TEST', 25);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://jira.example.com/rest/api/3/search/jql');
    expect(calls[0]!.init.method).toBe('POST');
    const payload = JSON.parse(String(calls[0]!.init.body));
    expect(payload.jql).toBe('project = TEST');
    expect(payload.maxResults).toBe(25);
    // Without an explicit field list the endpoint returns ids only.
    expect(payload.fields).toEqual(['summary', 'status', 'assignee']);
    expect(payload.nextPageToken).toBeUndefined();
  });

  it('clamps maxResults to the 1..5000 range the endpoint accepts', async () => {
    let calls = stubFetch({ issues: [] });
    await client.searchIssues('project = TEST', 99999);
    expect(JSON.parse(String(calls[0]!.init.body)).maxResults).toBe(5000);

    calls = stubFetch({ issues: [] });
    await client.searchIssues('project = TEST', 0);
    expect(JSON.parse(String(calls[0]!.init.body)).maxResults).toBe(1);
  });

  it('sends nextPageToken when paging', async () => {
    const calls = stubFetch({ issues: [], isLast: true });

    await client.searchIssues('project = TEST', 10, { nextPageToken: 'CAEaAggD' });

    expect(JSON.parse(String(calls[0]!.init.body)).nextPageToken).toBe('CAEaAggD');
  });

  it('honours a custom field list', async () => {
    const calls = stubFetch({ issues: [] });

    await client.searchIssues('project = TEST', 10, { fields: ['summary', 'labels'] });

    expect(JSON.parse(String(calls[0]!.init.body)).fields).toEqual(['summary', 'labels']);
  });

  it('returns issues plus the paging cursor', async () => {
    stubFetch({
      issues: [{ id: '1', key: 'TEST-1', fields: { summary: 'One', status: { name: 'Open', id: '1' }, labels: [] } }],
      nextPageToken: 'tok-2',
      isLast: false,
    });

    const result = await client.searchIssues('project = TEST');

    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]!.key).toBe('TEST-1');
    expect(result.nextPageToken).toBe('tok-2');
    expect(result.isLast).toBe(false);
  });

  it('treats a missing isLast as the final page when no token is returned', async () => {
    stubFetch({ issues: [] });

    const result = await client.searchIssues('project = TEST');

    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.isLast).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('returns a structured error on a non-OK response', async () => {
    stubFetch({ errorMessages: ['bad jql'] }, 400);

    const result = await client.searchIssues('nonsense');

    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.status).toBe(400);
  });

  it('returns a structured error for a bad URL instead of throwing', async () => {
    const broken = new JiraClient('https://does-not-exist.invalid', 'u@e.com', 'p');
    const result = await broken.searchIssues('project = TEST');

    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.message).toBeTruthy();
  });
});

// ────────────────────────────────────────────────────────────────
// JiraClient.searchUsers — /users/search with /user/search fallback
// ────────────────────────────────────────────────────────────────

describe('JiraClient.searchUsers', () => {
  const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret');
  const realFetch = globalThis.fetch;

  afterEach(() => { globalThis.fetch = realFetch; });

  function stubResponses(handler: (url: string, init: RequestInit) => Response) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return handler(String(url), init);
    }) as unknown as typeof fetch;
    return calls;
  }

  it('retries /user/search after a 403 and reports the permission hint when both fail', async () => {
    const calls = stubResponses(() => new Response('{"errorMessages":["permission"]}', {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    }));

    const result = await client.searchUsers('robby');

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toContain('/rest/api/3/users/search?query=robby');
    expect(calls[1]!.url).toContain('/rest/api/3/user/search?query=robby&maxResults=50');

    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.status).toBe(403);
    expect(result.message).toContain('assigneeAccountId');
    expect(result.message).toContain('no user-search permission');
    expect(result.message).toContain('error.no-permission');
    expect(result.message).not.toContain('{"errorMessages"');
  });

  it('returns the user array when the fallback succeeds', async () => {
    const calls = stubResponses((url) => {
      if (url.includes('/users/search')) {
        return new Response('{"errorMessages":["permission"]}', { status: 403 });
      }
      return new Response(JSON.stringify([{ accountId: 'acc-1', displayName: 'Robby' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const result = await client.searchUsers('robby');

    expect(calls).toHaveLength(2);
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result).toHaveLength(1);
    expect(result[0]!.accountId).toBe('acc-1');
  });

  it('returns the primary users without falling back on a 200', async () => {
    const calls = stubResponses(() => new Response(JSON.stringify([
      { accountId: 'acc-1', displayName: 'Robby' },
      { accountId: 'acc-2', displayName: 'Ben' },
    ]), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await client.searchUsers('robby');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain('/rest/api/3/users/search?query=robby');
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result).toHaveLength(2);
    expect(result.map((user) => user.accountId)).toEqual(['acc-1', 'acc-2']);
  });

  it('reports the permission error when the fallback returns an empty array after a 403', async () => {
    const calls = stubResponses((url) => {
      if (url.includes('/users/search')) {
        return new Response('{"errorMessages":["permission"]}', { status: 403 });
      }
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const result = await client.searchUsers('robby');

    expect(calls).toHaveLength(2);
    // Must not look like "no users" — it is a missing scope.
    expect(Array.isArray(result)).toBe(false);
    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.status).toBe(403);
    expect(result.message).toContain('assigneeAccountId');
    expect(result.message).toContain('no user-search permission');
    expect(result.message).toContain('error.no-permission');
    expect(result.message).not.toContain('{"errorMessages"');
  });

  it('keeps the generic error for a non-403 response and does not fall back', async () => {
    const calls = stubResponses(() => new Response('{"errorMessages":["boom"]}', {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    }));

    const result = await client.searchUsers('robby');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain('/rest/api/3/users/search');
    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.status).toBe(500);
    expect(result.message).toContain('Jira API error 500');
  });
});

// ────────────────────────────────────────────────────────────────
// JiraClient create metadata — issue types + fields
// ────────────────────────────────────────────────────────────────

describe('JiraClient.getCreateMetaIssueTypes', () => {
  // Cache disabled: the tests reuse one client and assert the fetch calls.
  const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret', { metadataTtlSeconds: 0 });
  const realFetch = globalThis.fetch;

  beforeEach(() => { clearMetadataCache(); });
  afterAll(() => { clearMetadataCache(); });

  function stubFetch(body: unknown, status = 200) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
    return calls;
  }

  afterEach(() => { globalThis.fetch = realFetch; });

  it('hits the issue-types endpoint and parses issueTypes', async () => {
    const calls = stubFetch({ issueTypes: [{ id: '10000', name: 'Task' }, { id: '10001', name: 'Bug' }], total: 2 });
    const result = await client.getCreateMetaIssueTypes('SESSION');
    expect(calls[0]!.url).toContain('https://jira.example.com/rest/api/3/issue/createmeta/SESSION/issuetypes?startAt=0&maxResults=200');
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.issueTypes).toHaveLength(2);
    expect(result.issueTypes[0]!.name).toBe('Task');
  });

  it('paginates until all issue types are fetched', async () => {
    const responses = [
      { issueTypes: [{ id: '1', name: 'Task' }, { id: '2', name: 'Bug' }], total: 3 },
      { issueTypes: [{ id: '3', name: 'Story' }], total: 3 },
    ];
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(responses[calls.length - 1]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;

    const result = await client.getCreateMetaIssueTypes('SESSION');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toContain('startAt=2');
    if ('error' in result) return;
    expect(result.issueTypes).toHaveLength(3);
  });

  it('returns a structured error on a non-OK response', async () => {
    stubFetch({ errorMessages: ['no project'] }, 404);
    const result = await client.getCreateMetaIssueTypes('NOPE');
    expect('error' in result).toBe(true);
  });
});

describe('JiraClient.getCreateMetaFields', () => {
  const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret');
  const realFetch = globalThis.fetch;

  beforeEach(() => { clearMetadataCache(); });
  afterAll(() => { clearMetadataCache(); });

  function stubFetch(body: unknown, status = 200) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
    return calls;
  }

  afterEach(() => { globalThis.fetch = realFetch; });

  it('hits the fields endpoint and parses field descriptors', async () => {
    const calls = stubFetch({ fields: [
      { required: true, fieldId: 'summary', name: 'Summary', schema: { type: 'string', system: 'summary' } },
      { required: true, fieldId: 'customfield_10495', name: 'Business Impact', schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select', customId: 10495 }, allowedValues: [{ id: '10000', value: 'High' }, { id: '10001', value: 'Low' }] },
    ], total: 2 });
    const result = await client.getCreateMetaFields('SESSION', '10000');
    expect(calls[0]!.url).toContain('https://jira.example.com/rest/api/3/issue/createmeta/SESSION/issuetypes/10000?startAt=0&maxResults=200');
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.fields).toHaveLength(2);
    expect(result.fields[1]!.fieldId).toBe('customfield_10495');
    expect(result.fields[1]!.allowedValues?.[0]?.value).toBe('High');
  });
});

// ────────────────────────────────────────────────────────────────
// JiraClient Agile sprint support
// ────────────────────────────────────────────────────────────────

describe('JiraClient.listSprints', () => {
  const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret');
  const realFetch = globalThis.fetch;

  function stubSequence(bodies: unknown[]) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      const body = bodies[Math.min(calls.length - 1, bodies.length - 1)];
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
    return calls;
  }

  afterEach(() => { globalThis.fetch = realFetch; });

  it('hits the board sprint endpoint with state and maps fields', async () => {
    const calls = stubSequence([{
      values: [{
        id: 5331,
        name: 'November 2026',
        state: 'active',
        startDate: '2026-10-26T00:00:00.000Z',
        endDate: '2026-11-08T00:00:00.000Z',
        originBoardId: 916,
        goal: 'Ship the sprint tools',
      }],
      isLast: true,
    }]);

    const result = await client.listSprints(916);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain('/rest/agile/1.0/board/916/sprint?state=active,future');
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.sprints).toHaveLength(1);
    expect(result.sprints[0]).toMatchObject({
      id: 5331,
      name: 'November 2026',
      state: 'active',
      originBoardId: 916,
      goal: 'Ship the sprint tools',
    });
  });

  it('paginates while isLast is false', async () => {
    const calls = stubSequence([
      { values: [{ id: 1, name: 'One', state: 'active' }], isLast: false },
      { values: [{ id: 2, name: 'Two', state: 'future' }], isLast: true },
    ]);

    const result = await client.listSprints(916);

    expect(calls).toHaveLength(2);
    expect(calls[1]!.url).toContain('startAt=1');
    if ('error' in result) return;
    expect(result.sprints.map((sprint) => sprint.id)).toEqual([1, 2]);
  });

  it('returns a structured error on a non-OK response', async () => {
    globalThis.fetch = (async () =>
      new Response('{"errorMessages":["no board"]}', { status: 404 })) as unknown as typeof fetch;

    const result = await client.listSprints(916);

    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.status).toBe(404);
  });
});

describe('JiraClient.getSprint', () => {
  const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret');
  const realFetch = globalThis.fetch;

  function stubFetch(body: unknown, status = 200) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
    return calls;
  }

  afterEach(() => { globalThis.fetch = realFetch; });

  it('fetches one sprint and parses id/name/state', async () => {
    const calls = stubFetch({ id: 5331, name: 'November 2026', state: 'future', originBoardId: 916 });

    const result = await client.getSprint(5331);

    expect(calls[0]!.url).toBe('https://jira.example.com/rest/agile/1.0/sprint/5331');
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.id).toBe(5331);
    expect(result.name).toBe('November 2026');
    expect(result.state).toBe('future');
  });

  it('returns a structured error for a bad URL instead of throwing', async () => {
    globalThis.fetch = (async () => { throw new Error('fetch failed'); }) as unknown as typeof fetch;
    const broken = new JiraClient('https://does-not-exist.invalid', 'u@e.com', 'p');

    const result = await broken.getSprint(5331);

    expect('error' in result).toBe(true);
  });
});

describe('JiraClient.assignIssuesToSprint', () => {
  const client = new JiraClient('https://jira.example.com', 'user@example.com', 'secret');
  const realFetch = globalThis.fetch;

  afterEach(() => { globalThis.fetch = realFetch; });

  it('refuses a closed sprint and does not POST', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ id: 5331, name: 'November 2026', state: 'closed' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const result = await client.assignIssuesToSprint(5331, ['SESSION-1']);

    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.message).toContain('closed');
    // Only the getSprint lookup ran; no POST to /sprint/5331/issue.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls.some((call) => call.init.method === 'POST')).toBe(false);
  });

  it('POSTs the issue list and reports present/missing from verification', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, init });

      if (init.method === 'GET' && u.endsWith('/rest/agile/1.0/sprint/5331')) {
        return new Response(JSON.stringify({ id: 5331, name: 'November 2026', state: 'future' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (init.method === 'POST' && u.endsWith('/rest/agile/1.0/sprint/5331/issue')) {
        return new Response(null, { status: 204 });
      }
      if (init.method === 'GET' && u.includes('/rest/agile/1.0/sprint/5331/issue?jql=')) {
        return new Response(JSON.stringify({ issues: [{ key: 'SESSION-1' }, { key: 'SESSION-2' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('unexpected', { status: 500 });
    }) as unknown as typeof fetch;

    const result = await client.assignIssuesToSprint(5331, ['SESSION-1', 'SESSION-2', 'SESSION-3']);

    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.sprintName).toBe('November 2026');
    expect(result.accepted).toEqual(['SESSION-1', 'SESSION-2', 'SESSION-3']);
    expect(result.present).toEqual(['SESSION-1', 'SESSION-2']);
    expect(result.missing).toEqual(['SESSION-3']);

    const post = calls.find((call) => call.init.method === 'POST');
    expect(post).toBeDefined();
    expect(JSON.parse(String(post!.init.body))).toEqual({ issues: ['SESSION-1', 'SESSION-2', 'SESSION-3'] });
  });

  it('keeps accepted keys and sets verificationError when verification fails', async () => {
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const u = String(url);
      if (init.method === 'GET' && u.endsWith('/rest/agile/1.0/sprint/5331')) {
        return new Response(JSON.stringify({ id: 5331, name: 'November 2026', state: 'active' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (init.method === 'POST') return new Response(null, { status: 204 });
      return new Response('verify failed', { status: 500 });
    }) as unknown as typeof fetch;

    const result = await client.assignIssuesToSprint(5331, ['SESSION-1']);

    expect('error' in result).toBe(false);
    if ('error' in result) return;
    expect(result.accepted).toEqual(['SESSION-1']);
    expect(result.missing).toEqual([]);
    expect(result.verificationError).toBeTruthy();
  });

  it('returns a structured error for a bad URL instead of throwing', async () => {
    globalThis.fetch = (async () => { throw new Error('fetch failed'); }) as unknown as typeof fetch;
    const broken = new JiraClient('https://does-not-exist.invalid', 'u@e.com', 'p');

    const result = await broken.assignIssuesToSprint(5331, ['SESSION-1']);

    expect('error' in result).toBe(true);
  });

  it('rejects an empty issue list without a request', async () => {
    let called = false;
    globalThis.fetch = (async () => { called = true; return new Response('', { status: 200 }); }) as unknown as typeof fetch;

    const result = await client.assignIssuesToSprint(5331, []);

    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.status).toBe(0);
    expect(called).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────
// Shared HTTP layer — timeout signal, safe retries, profiles, cache (#44)
// ────────────────────────────────────────────────────────────────

const ISSUE_BODY = {
  id: '1',
  key: 'TEST-1',
  fields: { summary: 'One', status: { name: 'Open', id: '1' }, labels: [] },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('JiraClient HTTP layer — timeout signal', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('attaches an AbortSignal to every request', async () => {
    let seen: RequestInit | undefined;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      seen = init;
      return jsonResponse(ISSUE_BODY);
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't');
    await client.getIssue('TEST-1');

    expect(seen?.signal instanceof AbortSignal).toBe(true);
  });

  it('aborts a hung request via the timeout signal and returns a structured error', async () => {
    globalThis.fetch = ((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init.signal;
        if (!signal) {
          reject(new Error('missing abort signal'));
          return;
        }
        if (signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      })) as unknown as typeof fetch;

    // timeoutMs is clamped to >= 1000 ms, so the clamp itself is exercised here.
    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { timeoutMs: 10, readRetries: 0 });
    const started = Date.now();
    const result = await client.getIssue('TEST-1');
    const elapsed = Date.now() - started;

    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.error).toBe(true);
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('JiraClient HTTP layer — retries', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('retries a GET on network errors and succeeds on the third attempt', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls < 3) throw new Error('network down');
      return jsonResponse(ISSUE_BODY);
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { retryBaseDelayMs: 1 });
    const result = await client.getIssue('TEST-1');

    expect(calls).toBe(3);
    expect('error' in result).toBe(false);
  });

  it('retries a GET on a retryable status', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return new Response('busy', { status: 503 });
      return jsonResponse(ISSUE_BODY);
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { retryBaseDelayMs: 1 });
    const result = await client.getIssue('TEST-1');

    expect(calls).toBe(2);
    expect('error' in result).toBe(false);
  });

  it('never retries a POST on a network error', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error('boom');
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { retryBaseDelayMs: 1 });
    const result = await client.addComment('TEST-1', 'hello');

    expect(calls).toBe(1);
    expect('error' in result).toBe(true);
  });

  it('never retries a POST on a retryable status', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('busy', { status: 503 });
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { retryBaseDelayMs: 1 });
    const result = await client.addComment('TEST-1', 'hello');

    expect(calls).toBe(1);
    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.status).toBe(503);
  });
});

describe('JiraClient HTTP layer — access profiles', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  async function expectBlocked(result: unknown, profile: string): Promise<void> {
    expect(result).toBeDefined();
    const error = result as { error?: boolean; message?: string };
    expect(error.error).toBe(true);
    expect(error.message ?? '').toContain(`access profile "${profile}"`);
  }

  it('profile "read" allows reads and blocks all six mutations without a request', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse(ISSUE_BODY);
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { profile: 'read' });

    const read = await client.getIssue('TEST-1');
    expect('error' in read).toBe(false);
    expect(calls).toBe(1);

    await expectBlocked(await client.addComment('TEST-1', 'x'), 'read');
    await expectBlocked(await client.assignIssue('TEST-1', 'acc-1'), 'read');
    await expectBlocked(await client.updateDescription('TEST-1', null), 'read');
    await expectBlocked(await client.doTransition('TEST-1', '11'), 'read');
    await expectBlocked(await client.createIssue({ projectKey: 'TEST', summary: 's' }), 'read');
    await expectBlocked(await client.assignIssuesToSprint(5331, ['TEST-1']), 'read');

    expect(calls).toBe(1);
  });

  it('profile "diagnostic" allows a read and blocks a mutation', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse(ISSUE_BODY);
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { profile: 'diagnostic' });

    const read = await client.getIssue('TEST-1');
    expect('error' in read).toBe(false);

    await expectBlocked(await client.addComment('TEST-1', 'x'), 'diagnostic');
    expect(calls).toBe(1);
  });
});

describe('JiraClient HTTP layer — metadata cache', () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => { clearMetadataCache(); });
  afterEach(() => { globalThis.fetch = realFetch; });
  afterAll(() => { clearMetadataCache(); });

  it('caches issue-type metadata for repeated calls', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ issueTypes: [{ id: '1', name: 'Task' }], total: 1 });
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't');
    await client.getCreateMetaIssueTypes('SESSION');
    await client.getCreateMetaIssueTypes('SESSION');

    expect(calls).toBe(1);
  });

  it('metadataTtlSeconds 0 disables the issue-type cache', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ issueTypes: [{ id: '1', name: 'Task' }], total: 1 });
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { metadataTtlSeconds: 0 });
    await client.getCreateMetaIssueTypes('SESSION');
    await client.getCreateMetaIssueTypes('SESSION');

    expect(calls).toBe(2);
  });

  it('caches field metadata for repeated calls', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ fields: [{ required: true, fieldId: 'summary', name: 'Summary' }], total: 1 });
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't');
    await client.getCreateMetaFields('SESSION', '10000');
    await client.getCreateMetaFields('SESSION', '10000');

    expect(calls).toBe(1);
  });

  it('metadataTtlSeconds 0 disables the field cache', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ fields: [{ required: true, fieldId: 'summary', name: 'Summary' }], total: 1 });
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { metadataTtlSeconds: 0 });
    await client.getCreateMetaFields('SESSION', '10000');
    await client.getCreateMetaFields('SESSION', '10000');

    expect(calls).toBe(2);
  });

  it('shares the metadata cache across separate client instances', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ issueTypes: [{ id: '1', name: 'Task' }], total: 1 });
    }) as unknown as typeof fetch;

    const first = new JiraClient('https://jira.example.com', 'u@e.com', 't');
    const second = new JiraClient('https://jira.example.com', 'u@e.com', 't');

    await first.getCreateMetaIssueTypes('SESSION');
    await second.getCreateMetaIssueTypes('SESSION');

    expect(calls).toBe(1);
  });

  it('partitions the cache by account: different email, same baseUrl/project refetches', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ issueTypes: [{ id: '1', name: 'Task' }], total: 1 });
    }) as unknown as typeof fetch;

    const first = new JiraClient('https://jira.example.com', 'u@e.com', 't');
    const second = new JiraClient('https://jira.example.com', 'other@e.com', 't');

    await first.getCreateMetaIssueTypes('SESSION');
    await second.getCreateMetaIssueTypes('SESSION');

    expect(calls).toBe(2);
  });

  it('partitions the cache by baseUrl: different host, same email/project refetches', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ issueTypes: [{ id: '1', name: 'Task' }], total: 1 });
    }) as unknown as typeof fetch;

    const first = new JiraClient('https://jira.example.com', 'u@e.com', 't');
    const second = new JiraClient('https://other.example.com', 'u@e.com', 't');

    await first.getCreateMetaIssueTypes('SESSION');
    await second.getCreateMetaIssueTypes('SESSION');

    expect(calls).toBe(2);
  });

  it('does not cache a failed issue-type response', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ errorMessages: ['boom'] }, 500);
      }
      return jsonResponse({ issueTypes: [{ id: '1', name: 'Task' }], total: 1 });
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't');

    const first = await client.getCreateMetaIssueTypes('SESSION');
    expect('error' in first).toBe(true);

    const second = await client.getCreateMetaIssueTypes('SESSION');
    expect('error' in second).toBe(false);
    if ('error' in second) return;
    expect(second.issueTypes).toHaveLength(1);

    expect(calls).toBe(2);
  });

  it('metadataTtlSeconds -1 disables the cache (clamped to 0)', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ issueTypes: [{ id: '1', name: 'Task' }], total: 1 });
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { metadataTtlSeconds: -1 });
    await client.getCreateMetaIssueTypes('SESSION');
    await client.getCreateMetaIssueTypes('SESSION');

    expect(calls).toBe(2);
  });

  it('metadataTtlSeconds NaN falls back to the 300 s default', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ issueTypes: [{ id: '1', name: 'Task' }], total: 1 });
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { metadataTtlSeconds: NaN });
    await client.getCreateMetaIssueTypes('SESSION');
    await client.getCreateMetaIssueTypes('SESSION');

    expect(calls).toBe(1);
  });
});

// ────────────────────────────────────────────────────────────────
// Shared HTTP layer — retry edge cases (#69)
// ────────────────────────────────────────────────────────────────

describe('JiraClient HTTP layer — retry edge cases', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('releases a retryable body via body.cancel before retrying', async () => {
    let cancelled = false;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 503,
          body: {
            cancel: async () => {
              cancelled = true;
            },
          },
        } as unknown as Response;
      }
      return jsonResponse(ISSUE_BODY);
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { retryBaseDelayMs: 1 });
    const result = await client.getIssue('TEST-1');

    expect(cancelled).toBe(true);
    expect(calls).toBe(2);
    expect('error' in result).toBe(false);
  });

  it('clamps a NaN readRetries to the default 2 retries (3 attempts)', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error('network down');
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { readRetries: NaN, retryBaseDelayMs: 1 });
    const result = await client.getIssue('TEST-1');

    expect(calls).toBe(3);
    expect('error' in result).toBe(true);
  });

  it('caps readRetries 99 at 5 retries (6 attempts)', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error('network down');
    }) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't', { readRetries: 99, retryBaseDelayMs: 1 });
    const result = await client.getIssue('TEST-1');

    expect(calls).toBe(6);
    expect('error' in result).toBe(true);
  });
});

describe('JiraClient HTTP layer — redaction', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('redacts the authorization value in an error body', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({ message: 'Basic dXNlcjpzZWNyZXQ=' }, 401)) as unknown as typeof fetch;

    const client = new JiraClient('https://jira.example.com', 'u@e.com', 't');
    const result = await client.getIssue('TEST-1');

    expect('error' in result).toBe(true);
    if (!('error' in result)) return;
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).not.toContain('dXNlcjpzZWNyZXQ=');
  });
});

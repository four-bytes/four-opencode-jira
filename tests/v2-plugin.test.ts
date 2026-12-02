// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

// ---------------------------------------------------------------------------
// Dual entrypoint (V2 setup + V1 server) — plugin-level tests.
//
// No network, no real Jira, no writes outside os.tmpdir(). The V2 fake context
// mirrors the slice of `@opencode/plugin` 2.4.3 that the plugin touches:
// `location`, `tool.transform`, `tool.hook`.
// ---------------------------------------------------------------------------

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../src/four-opencode-jira';
import * as debugLogger from '../src/debug-logger';
import { defaultRateLimiter } from '../src/rate-limiter';
import { JIRA_TOOLS, toV2Registration, type V2ToolRegistration } from '../src/tool-registry';
import { tool } from '@opencode-ai/plugin';

const previousEnv = {
  JIRA_BASE_URL: process.env.JIRA_BASE_URL,
  JIRA_EMAIL: process.env.JIRA_EMAIL,
  JIRA_API_TOKEN: process.env.JIRA_API_TOKEN,
  CC_DEBUG: process.env.CC_DEBUG,
};

const originalFetch = globalThis.fetch;

const workDir = mkdtempSync(join(tmpdir(), 'jira-v2-test-'));

type Hook = (event: unknown) => Promise<void> | void;

/**
 * Fake V2 plugin context. `transform` hands the editor straight to the plugin
 * and `hook` records the callback, matching the real domain API.
 */
function createFakeContext(directory: string) {
  const registered: V2ToolRegistration[] = [];
  const hooks = new Map<string, Hook>();

  const ctx = {
    location: {
      directory,
      project: { id: 'project-id', directory, canonical: directory },
    },
    tool: {
      async transform(callback: (editor: { add: (tool: V2ToolRegistration) => void }) => void) {
        callback({ add: (tool) => registered.push(tool) });
        return { dispose: async () => {} };
      },
      async hook(name: string, callback: Hook) {
        hooks.set(name, callback);
        return { dispose: async () => {} };
      },
    },
  };

  return { ctx, registered, hooks };
}

type V2SetupContext = Parameters<typeof plugin.setup>[0];

/**
 * The fake mirrors only the slice of the V2 plugin context the plugin touches.
 * Cast once here, at the setup boundary, instead of sprinkling casts through
 * every test.
 */
function setupPlugin(ctx: ReturnType<typeof createFakeContext>['ctx']) {
  return plugin.setup(ctx as unknown as V2SetupContext);
}

/** Minimal V2 tool context: the adapter reads only these four fields. */
function makeToolContext() {
  return {
    sessionID: 'session',
    messageID: 'message',
    agent: 'build',
    signal: new AbortController().signal,
  };
}

beforeAll(() => {
  // Guarantee the validate-config tool cannot reach the network and cannot
  // write a debug file outside os.tmpdir().
  delete process.env.JIRA_BASE_URL;
  delete process.env.JIRA_EMAIL;
  delete process.env.JIRA_API_TOKEN;
  delete process.env.CC_DEBUG;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = originalFetch;
  rmSync(workDir, { recursive: true, force: true });
});

describe('default export', () => {
  test('exposes the V2 setup and the V1 server entrypoint under one id', () => {
    expect(plugin.id).toBe('four-opencode-jira');
    expect(typeof plugin.setup).toBe('function');
    expect(typeof plugin.server).toBe('function');
  });
});

describe('V2 setup', () => {
  it('registers the same 13 names as JIRA_TOOLS and the V1 server', async () => {
    const { ctx, registered } = createFakeContext(workDir);
    const cleanup = await setupPlugin(ctx);

    const v1Input = {
      client: {},
      directory: workDir,
      worktree: workDir,
      project: { worktree: workDir },
    } as unknown as Parameters<typeof plugin.server>[0];
    const v1 = await plugin.server(v1Input);

    const expected = Object.keys(JIRA_TOOLS).sort();
    const v2Names = registered.map((tool) => tool.name).sort();
    const v1Names = Object.keys(v1.tool ?? {}).sort();

    expect(v2Names).toEqual(expected);
    expect(v1Names).toEqual(expected);
    // Byte-identical across runtimes.
    expect(v2Names).toEqual(v1Names);

    if (typeof cleanup === 'function') await cleanup();
  });

  it('publishes object schemas with properties and no $schema for all 13 tools', async () => {
    const { ctx, registered } = createFakeContext(workDir);
    const cleanup = await setupPlugin(ctx);

    expect(registered).toHaveLength(13);
    for (const tool of registered) {
      const schema = tool.input as {
        type?: string;
        properties?: unknown;
        $schema?: unknown;
      };
      expect(schema.type, tool.name).toBe('object');
      expect(schema.properties, tool.name).toBeTypeOf('object');
      expect(schema.properties, tool.name).not.toBeNull();
      expect('$schema' in schema, tool.name).toBe(false);
    }

    if (typeof cleanup === 'function') await cleanup();
  });

  it('keeps mandatory args required and no-arg tools empty', async () => {
    const { ctx, registered } = createFakeContext(workDir);
    const cleanup = await setupPlugin(ctx);

    const getIssue = registered.find((tool) => tool.name === 'jira_get_issue');
    const getIssueSchema = getIssue?.input as { required?: string[] };
    expect(getIssueSchema.required).toEqual(['issueKey']);

    const validate = registered.find((tool) => tool.name === 'jira_validate_config');
    const validateSchema = validate?.input as { properties?: Record<string, unknown> };
    expect(validateSchema.properties).toEqual({});

    if (typeof cleanup === 'function') await cleanup();
  });

  it('re-parses zod input and normalises results end-to-end without network', async () => {
    const { ctx, registered } = createFakeContext(workDir);
    const cleanup = await setupPlugin(ctx);

    // Any network attempt is a hard failure.
    globalThis.fetch = (() => {
      throw new Error('fetch must not be called');
    }) as unknown as typeof fetch;

    const validate = registered.find((tool) => tool.name === 'jira_validate_config');
    expect(validate).toBeDefined();

    const result = await validate!.execute({}, makeToolContext());

    expect(typeof result.content).toBe('string');
    // The config path proves the captured `ctx.location.directory` was used.
    expect(result.content).toContain(join(workDir, '.opencode', 'jira.json'));

    if (typeof cleanup === 'function') await cleanup();
  });

  it('coerces through the captured zod schema and rejects malformed input', async () => {
    const { ctx, registered } = createFakeContext(workDir);
    const cleanup = await setupPlugin(ctx);

    // Any network attempt is a hard failure.
    globalThis.fetch = (() => {
      throw new Error('fetch must not be called');
    }) as unknown as typeof fetch;

    // (a) Coercion: `toV2Registration` is the adapter the plugin uses, and it
    // re-parses through the definition's zod object. None of the 13 Jira
    // schemas coerce (they use strict `string()`/`number()`), so probe the
    // adapter with a schema that does and assert the parsed value arrives.
    const probe = toV2Registration(
      'coercion_probe',
      tool({
        description: 'coercion probe',
        args: {
          count: tool.schema.coerce.number(),
          name: tool.schema.string(),
        },
        async execute(args) {
          return `count=${args.count} type=${typeof args.count} name=${args.name}`;
        },
      }),
      workDir,
    );

    await expect(probe.execute({ count: '7', name: 'x' }, makeToolContext())).resolves.toEqual({
      content: 'count=7 type=number name=x',
    });

    // (b) Invalid payload: a real registration rejects through zod instead of
    // proceeding with `undefined` args.
    const getIssue = registered.find((tool) => tool.name === 'jira_get_issue');
    expect(getIssue).toBeDefined();
    await expect(getIssue!.execute({}, makeToolContext())).rejects.toThrow();

    // A numeric string for a strict `number()` field is rejected, not silently
    // coerced.
    const search = registered.find((tool) => tool.name === 'jira_search_issues');
    expect(search).toBeDefined();
    await expect(
      search!.execute({ jql: 'text ~ "x"', maxResults: '10' }, makeToolContext()),
    ).rejects.toThrow();

    if (typeof cleanup === 'function') await cleanup();
  });

  it('cleanup resets the shared rate limiter and stays idempotent', async () => {
    const resetSpy = spyOn(defaultRateLimiter, 'reset');
    try {
      const { ctx } = createFakeContext(workDir);
      const cleanup = await setupPlugin(ctx);

      expect(typeof cleanup).toBe('function');
      expect(() => (cleanup as () => void)()).not.toThrow();
      expect(() => (cleanup as () => void)()).not.toThrow();

      expect(resetSpy).toHaveBeenCalledWith('*');
    } finally {
      resetSpy.mockRestore();
    }
  });

  it('registers the execute.after hook and reports Jira completions only', async () => {
    const { ctx, hooks } = createFakeContext(workDir);
    const cleanup = await setupPlugin(ctx);
    const logSpy = spyOn(debugLogger, 'logDebugEvent');

    try {
      expect(hooks.has('execute.after')).toBe(true);
      const after = hooks.get('execute.after')!;

      const base = {
        codemode: false,
        sessionID: 'session',
        agent: 'build',
        messageID: 'message',
        id: 'call-1',
        input: {},
      };

      await after({ ...base, tool: 'jira_get_issue', status: 'completed', result: { content: 'ok' } });
      await after({ ...base, tool: 'jira_get_issue', status: 'error', error: { message: 'boom' } });
      await after({ ...base, tool: 'bash', status: 'completed', result: { content: 'not jira' } });

      // The hook's effect is observable: both Jira events are logged with the
      // right error flag, and the non-Jira tool is skipped.
      expect(logSpy).toHaveBeenCalledTimes(2);
      expect(logSpy).toHaveBeenNthCalledWith(1, 'hook.tool_execute_after', {
        tool: 'jira_get_issue',
        sessionId: 'session',
        hasError: false,
      });
      expect(logSpy).toHaveBeenNthCalledWith(2, 'hook.tool_execute_after', {
        tool: 'jira_get_issue',
        sessionId: 'session',
        hasError: true,
      });

      // A throwing logger must not escape the hook, but the assertions above
      // prove the hook body actually ran.
      logSpy.mockImplementation(() => {
        throw new Error('log sink down');
      });
      await expect(
        after({ ...base, tool: 'jira_get_issue', status: 'completed', result: { content: 'ok' } }),
      ).resolves.toBeUndefined();
    } finally {
      logSpy.mockRestore();
      if (typeof cleanup === 'function') await cleanup();
    }
  });
});

// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// MCP adapter + server (#99): tool identity against the plugin registry, the
// read-only boundary (a mutating tool must be absent, not merely rejected) and
// the config error path. Runs offline — no Jira, no network.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { JIRA_TOOLS } from '../src/tool-registry';
import { McpConfigError, selectTools, toCallToolResult, toInputSchema } from '../src/mcp/adapter';
import { main } from '../src/mcp';
import type { RootFs } from '../src/mcp/args';
import { buildMcpServer } from '../src/mcp/server';

const MUTATING = [
  'jira_add_comment',
  'jira_assign_issue',
  'jira_create_issue',
  'jira_edit_description',
  'jira_sprint_assign',
  'jira_sync_progress',
  'jira_transition_issue',
] as const;

const READ_ONLY = [
  'jira_extract_issue_key',
  'jira_get_create_meta',
  'jira_get_issue',
  'jira_get_transitions',
  'jira_search_issues',
  'jira_search_users',
  'jira_sprint_list',
  'jira_validate_config',
] as const;

async function connect(options: { root: string; readOnly: boolean }) {
  const built = buildMcpServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);

  const client = new Client({ name: 'four-jira-mcp-test', version: '0.0.0' });
  await client.connect(clientTransport);

  return {
    client,
    built,
    async close() {
      await client.close();
      await built.server.close();
    },
  };
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as { type: string; text: string }[])[0]!.text;
}

let project: string;

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'four-jira-mcp-'));
});

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

describe('mcp adapter', () => {
  test('descriptions and required fields survive the adapter', () => {
    const schema = toInputSchema(JIRA_TOOLS.jira_get_issue!) as {
      type?: string;
      $schema?: string;
      required?: string[];
      properties?: Record<string, { description?: string }>;
    };

    expect(schema.type).toBe('object');
    expect(schema.$schema).toBeUndefined();
    // Descriptions survive only because schema and converter share one zod instance.
    expect(schema.properties?.issueKey?.description).toContain('Jira issue key');
    expect(schema.required).toEqual(['issueKey']);
  });

  test('toCallToolResult maps a string result to one text block', () => {
    expect(toCallToolResult('plain output')).toEqual({
      content: [{ type: 'text', text: 'plain output' }],
    });
  });

  test('selectTools throws on an unclassified tool instead of defaulting it to read-only', () => {
    const registry = { brand_new_tool: JIRA_TOOLS.jira_get_issue! };
    expect(() => selectTools(registry, { readOnly: true })).toThrow(McpConfigError);
  });
});

describe('mcp server over an in-memory transport', () => {
  test('--allow-write registers exactly the plugin tool names', async () => {
    const conn = await connect({ root: project, readOnly: false });
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((tool) => tool.name).sort();

      expect(names).toEqual(Object.keys(JIRA_TOOLS).sort());
      expect(names.length).toBe(15);
      expect(conn.built.skipped).toEqual([]);
    } finally {
      await conn.close();
    }
  });

  test('read-only mode lists 8 tools and withholds every mutating tool', async () => {
    const conn = await connect({ root: project, readOnly: true });
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((tool) => tool.name).sort();

      expect(names).toEqual([...READ_ONLY]);
      expect(conn.built.skipped.length).toBe(7);

      // Absent from tools/list, not merely rejected at call time.
      for (const mutating of MUTATING) {
        expect(names).not.toContain(mutating);
        await expect(
          conn.client.callTool({ name: mutating, arguments: { issueKey: 'SESSION-1' } }),
        ).rejects.toThrow(/Unknown tool/);
      }
    } finally {
      await conn.close();
    }
  });

  test('missing config yields the same actionable message as in opencode', async () => {
    const saved = {
      baseUrl: process.env.JIRA_BASE_URL,
      email: process.env.JIRA_EMAIL,
      token: process.env.JIRA_API_TOKEN,
    };
    delete process.env.JIRA_BASE_URL;
    delete process.env.JIRA_EMAIL;
    delete process.env.JIRA_API_TOKEN;

    const conn = await connect({ root: project, readOnly: true });
    try {
      const result = await conn.client.callTool({
        name: 'jira_get_issue',
        arguments: { issueKey: 'SESSION-1' },
      });

      expect(textOf(result)).toBe(
        'Jira not configured. Missing environment variables: JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN. ' +
          'Run jira_validate_config to check setup.',
      );
      // #145: a swallowed failure must reach the model as a failed call.
      expect(result.isError).toBe(true);
    } finally {
      await conn.close();
      if (saved.baseUrl !== undefined) process.env.JIRA_BASE_URL = saved.baseUrl;
      if (saved.email !== undefined) process.env.JIRA_EMAIL = saved.email;
      if (saved.token !== undefined) process.env.JIRA_API_TOKEN = saved.token;
    }
  });

  // jira-only (#145): with `--allow-write` and `profile: "read"` the mutating
  // tools are advertised in tools/list, and the client refuses every call. That
  // refusal must arrive as `isError: true`, or the two gates disagree.
  test('a mutation blocked by profile "read" comes back as isError', async () => {
    const profileProject = mkdtempSync(join(tmpdir(), 'four-jira-mcp-profile-'));
    mkdirSync(join(profileProject, '.opencode'), { recursive: true });
    writeFileSync(
      join(profileProject, '.opencode', 'jira.json'),
      JSON.stringify({
        enabled: true,
        profile: 'read',
        baseUrl: 'https://jira.example.invalid',
        email: 'test@example.invalid',
        apiToken: 'not-a-real-token',
      }),
    );

    const conn = await connect({ root: profileProject, readOnly: false });
    try {
      // The block happens before any request, so this stays offline.
      const result = await conn.client.callTool({
        name: 'jira_create_issue',
        arguments: { projectKey: 'SESSION', summary: 'blocked by profile' },
      });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('Blocked by Jira access profile "read"');
    } finally {
      await conn.close();
      rmSync(profileProject, { recursive: true, force: true });
    }
  });

  test('invalid arguments come back as a tool error, not a crash', async () => {
    const conn = await connect({ root: project, readOnly: true });
    try {
      await expect(
        conn.client.callTool({ name: 'jira_get_issue', arguments: {} }),
      ).rejects.toThrow(/Invalid arguments for jira_get_issue/);
    } finally {
      await conn.close();
    }
  });

  test(
    'the stdio entry serves tools/list for the read-only set',
    async () => {
      // Prefer the built bundle: only the bundle shares the zod instance whose
      // `.description()` text survives, so the shipped artifact is what matters.
      const dist = join(import.meta.dir, '..', 'dist', 'mcp.js');
      const entry = existsSync(dist) ? dist : join(import.meta.dir, '..', 'src', 'mcp.ts');

      const client = new Client({ name: 'four-jira-mcp-stdio-test', version: '0.0.0' });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [entry, '--root', project],
          stderr: 'pipe',
        }),
      );

      try {
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name).sort()).toEqual([...READ_ONLY]);
      } finally {
        await client.close();
      }
    },
    30000,
  );
});

describe('mcp cli', () => {
  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    return {
      out,
      err,
      io: { stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text) },
    };
  }

  test('exits 2 with a stderr message when --root is missing', async () => {
    const { io, out, err } = capture();
    expect(await main([], io)).toBe(2);
    expect(out.join('')).toBe('');
    expect(err.join('')).toContain('--root is required');
  });

  test('exits 2 when --root does not exist', async () => {
    const { io, err } = capture();
    expect(await main(['--root', join(project, 'nope')], io)).toBe(2);
    expect(err.join('')).toContain('does not exist');
  });

  test('exits 2 when --root is not a directory', async () => {
    const file = join(project, 'a-file.txt');
    writeFileSync(file, 'not a directory\n');

    const { io, err } = capture();
    expect(await main(['--root', file], io)).toBe(2);
    expect(err.join('')).toContain('is not a directory');
  });

  test('rejects unknown flags with exit 2', async () => {
    const { io, err } = capture();
    expect(await main(['--root', project, '--nope'], io)).toBe(2);
    expect(err.join('')).toContain('Unknown flag: --nope');
  });

  // #145: exists-but-unreadable was only `stat`-checked, so the server started
  // and every call degraded into "Jira not configured" / "config missing".
  //
  // #148: the permission case used `test.skipIf(getuid() === 0)` and vanished
  // without a word under root. It is now unconditional: `assertRoot` takes the
  // filesystem accessor, so the denied path is exercised with a fake and the
  // CLI-level exit-2 contract is always covered.
  test('exits 2 when --root exists but cannot be read or searched', async () => {
    const denied: RootFs = {
      statSync: () => ({ isDirectory: () => true }),
      accessSync: () => {
        const error = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      },
    };
    const { io, out, err } = capture();
    expect(await main(['--root', join(project, 'locked')], io, { rootFs: denied })).toBe(2);
    expect(out.join('')).toBe('');
    expect(err.join('')).toContain('permission denied');
    expect(err.join('')).toContain('cannot be accessed');
  });

  // One real-filesystem check stays: the fake above pins the mapping, this one
  // pins that a real chmod-000 directory actually fails the same way. It cannot
  // run as root (root bypasses the mode bits), and it *says so* instead of
  // skipping silently (#148).
  test('exits 2 for a real unreadable directory (skipped with a message as root)', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      console.warn(
        '[skip] running as root: chmod 000 does not deny access; ' +
          'the injected-accessor test above keeps this path covered',
      );
      return;
    }
    const locked = mkdtempSync(join(tmpdir(), 'four-jira-mcp-locked-'));
    chmodSync(locked, 0o000);
    try {
      const { io, out, err } = capture();
      expect(await main(['--root', locked], io)).toBe(2);
      expect(out.join('')).toBe('');
      expect(err.join('')).toContain('permission denied');
    } finally {
      chmodSync(locked, 0o700);
      rmSync(locked, { recursive: true, force: true });
    }
  });

  test('--list-tools reports the read-only set and the withheld tools', async () => {
    const { io, out } = capture();
    expect(await main(['--root', project, '--list-tools'], io)).toBe(0);
    const listing = out.join('');
    expect(listing).toContain('read-only');
    expect(listing).toContain('jira_get_issue');
    expect(listing).toContain('Withheld in read-only mode');
    expect(listing).toContain('jira_create_issue');
  });
});

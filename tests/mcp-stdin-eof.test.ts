// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #145 — stdin EOF must not drop in-flight `tools/call` handlers.
//
// Measured before the fix: a piped batch of `initialize` + `tools/list` + one
// `tools/call` returned the first two responses, never the call response, and
// exited 0 — a truncated run that looked successful.
//
// The child is the built bundle, because that is what a client runs. To keep a
// real tool call *in flight* when stdin closes, `jira_validate_config` talks to
// a local HTTP server that accepts the request and never answers: the call is
// pending until the configured `http.timeoutMs` aborts it. No production test
// hook, no network, and the request ordering stays exactly like a piped batch
// (`write all`, then `end`).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repoRoot = join(import.meta.dir, '..');
const DIST = join(repoRoot, 'dist', 'mcp.js');

/** Hard ceiling for the child, so a regression fails the test instead of hanging. */
const CHILD_TIMEOUT_MS = 20000;

const created: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/** Rebuilds when the bundle is older than the sources this feature touches. */
function ensureBundle(): void {
  const inputs = [
    'src/mcp.ts',
    'src/mcp/server.ts',
    'src/mcp/adapter.ts',
    'src/mcp/args.ts',
    'src/jira-client.ts',
    'package.json',
  ].map((relative) => join(repoRoot, relative));
  const newestInput = Math.max(...inputs.map((path) => statSync(path).mtimeMs));
  if (!existsSync(DIST) || statSync(DIST).mtimeMs < newestInput) {
    execFileSync('bun', ['run', 'build'], { cwd: repoRoot, stdio: 'ignore' });
  }
}

/**
 * A Jira that accepts every request and never answers. The tool call stays
 * pending until `http.timeoutMs` aborts it, which makes "in flight when stdin
 * closes" deterministic instead of a race.
 */
const hangingJira = Bun.serve({
  port: 0,
  fetch() {
    return new Promise<Response>(() => undefined);
  },
});

/**
 * A project whose config points at the hanging Jira. Inline credentials count,
 * so `jira_validate_config` reaches the API instead of stopping at "missing
 * environment variables".
 */
function makeProject(timeoutMs: number): string {
  const dir = makeTempDir('four-jira-mcp-eof-');
  const configDir = join(dir, '.opencode');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, 'jira.json'),
    JSON.stringify(
      {
        enabled: true,
        projectKey: 'SESSION',
        baseUrl: `http://127.0.0.1:${hangingJira.port}`,
        email: 'test@example.invalid',
        apiToken: 'not-a-real-token',
        http: { timeoutMs, readRetries: 0 },
      },
      null,
      2,
    ) + '\n',
  );
  return dir;
}

interface JsonRpcResponse {
  id?: number;
  result?: { content?: { text?: string }[]; isError?: boolean };
}

/**
 * Pipes `initialize` + `tools/list` + `jira_validate_config`, closes stdin
 * immediately, and collects the responses plus the exit code.
 */
async function runPipedBatch(
  project: string,
): Promise<{ code: number; responses: JsonRpcResponse[]; stderr: string }> {
  const bracket = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'four-jira-eof-test', version: '0.0.0' },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'jira_validate_config', arguments: {} },
    },
  ];

  const child = Bun.spawn([process.execPath, DIST, '--root', project], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  child.stdin.write(`${bracket.map((message) => JSON.stringify(message)).join('\n')}\n`);
  await child.stdin.flush();
  child.stdin.end();

  // Start reading before the child exits, so a full pipe buffer cannot block it.
  const stdoutText = new Response(child.stdout).text();
  const stderrText = new Response(child.stderr).text();

  const timeout = new Promise<'timeout'>((resolve) => {
    setTimeout(() => resolve('timeout'), CHILD_TIMEOUT_MS);
  });
  const outcome = await Promise.race([child.exited, timeout]);
  if (outcome === 'timeout') {
    child.kill();
    throw new Error(`dist/mcp.js did not exit within ${CHILD_TIMEOUT_MS} ms after stdin EOF`);
  }

  const responses = (await stdoutText)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as JsonRpcResponse);

  return { code: outcome, responses, stderr: await stderrText };
}

beforeAll(() => {
  ensureBundle();
});

afterAll(() => {
  hangingJira.stop(true);
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

describe('stdin EOF with in-flight tools/call (#145)', () => {
  test(
    'answers every request and exits 0 when the call finishes inside the grace window',
    async () => {
      // 1.2 s of hanging HTTP against a 5 s drain bound: the call is still
      // running when stdin closes, and finishes well inside the grace window.
      const project = makeProject(1200);
      const { code, responses, stderr } = await runPipedBatch(project);
      const ids = responses.map((response) => response.id);

      // All three responses: initialize, tools/list and the in-flight call.
      expect(ids).toEqual([1, 2, 3]);
      const call = responses.find((response) => response.id === 3)!;
      expect(call.result?.isError).not.toBe(true);
      // The report is the answer: the hanging API is reported as a failed
      // check, not swallowed and not a truncated run.
      expect(call.result?.content?.[0]?.text).toContain('# Jira Configuration Validation');
      expect(call.result?.content?.[0]?.text).toContain('**API Reachable:**');
      expect(code).toBe(0);
      expect(stderr).toContain('server ready');
      // Exit 0 must not be accompanied by a truncation claim: the watchdog is
      // only armed while a drain is pending (#145).
      expect(stderr).not.toContain('stdout not drained');
      expect(stderr).not.toContain('may be truncated');
    },
    CHILD_TIMEOUT_MS + 5000,
  );

  test(
    'exits non-zero when the call outlives the shutdown bound',
    async () => {
      // 8 s of hanging HTTP against a 5 s bound: the drain must give up and say
      // so. The pending request then aborts and the process exits non-zero.
      const project = makeProject(8000);
      const { code, responses, stderr } = await runPipedBatch(project);
      const ids = responses.map((response) => response.id);

      expect(ids).toContain(1);
      expect(ids).toContain(2);
      // Measured: the bound path sets exactly 1 (not the drain's timeout value
      // leaking into another code), and the truncated call has no response.
      expect(code).toBe(1);
      expect(ids).not.toContain(3);
      // The exit code alone is not a diagnostic: the bound expiring with work
      // left must be visible on stderr.
      expect(stderr).toContain('shutdown after 5000 ms');
      expect(stderr).toContain('1 call(s) still in flight; exiting 1');
    },
    CHILD_TIMEOUT_MS + 5000,
  );
});

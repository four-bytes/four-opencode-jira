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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';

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

/**
 * Every file whose mtime can change the bundle (#148): all of `src/**\/*.ts`
 * plus the build script and `package.json`.
 *
 * Derived by walking instead of a hand-kept list. The old list named six files
 * and missed `src/tool-registry.ts` — which `src/mcp/adapter.ts` imports for the
 * schema/result/context mapping — so a change there was served from the stale
 * `dist/mcp.js` and the EOF tests measured code that was not the code under test.
 */
export function collectBundleInputs(root: string): string[] {
  const sources = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name));
  return [...sources, join(root, 'package.json'), join(root, 'scripts', 'build.ts')].sort();
}

/** Rebuilds when the bundle is older than any input. */
function ensureBundle(): void {
  const newestInput = Math.max(...collectBundleInputs(repoRoot).map((path) => statSync(path).mtimeMs));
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
 * Waits for the child to exit within `ms`, killing it on the way out.
 *
 * The timer is cleared in `finally` (#148): an uncleared 20 s watchdog kept the
 * *test* process alive for the rest of its budget after every successful batch.
 */
async function exitWithin(
  child: { readonly exited: Promise<number>; kill(): void },
  ms: number,
  label: string,
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<'timeout'>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout('timeout'), ms);
    });
    const outcome = await Promise.race([child.exited, timeout]);
    if (outcome === 'timeout') {
      child.kill();
      throw new Error(`${label} did not exit within ${ms} ms`);
    }
    return outcome;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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

  const code = await exitWithin(child, CHILD_TIMEOUT_MS, 'dist/mcp.js');

  const responses = (await stdoutText)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as JsonRpcResponse);

  return { code, responses, stderr: await stderrText };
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

// #148 — the shutdown bound must cap the *process*, not just pick an exit code.
//
// The fixture runs the real `main` with a tool whose call never settles and
// holds a live handle, and with no `AbortSignal` of its own: nothing but the
// forced exit can end it. The old code set `process.exitCode = 1` and left the
// handle alive, so the child outlived the bound until the harness killed it
// (the 8 s test above only terminates because its own `http.timeoutMs` aborts
// the request — it proves the tool's timeout, not the shutdown bound).
const NEVER_SETTLING_FIXTURE = join(import.meta.dir, 'fixtures', 'mcp-never-settling.ts');
const NEVER_SETTLING_GRACE_MS = 500;
const NEVER_SETTLING_FORCE_MS = 300;
/** Slack on top of bound + force window for spawn and teardown. */
const NEVER_SETTLING_SLACK_MS = 3000;

describe('shutdown timeout caps the process (#148)', () => {
  test(
    'a call that never settles and has no abort still terminates within bound + force window',
    async () => {
      const root = makeTempDir('four-jira-mcp-stuck-');
      const started = performance.now();
      const child = Bun.spawn([process.execPath, NEVER_SETTLING_FIXTURE, root], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const bracket = [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'four-jira-stuck-test', version: '0.0.0' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'jira_get_issue', arguments: {} },
        },
      ];
      child.stdin.write(`${bracket.map((message) => JSON.stringify(message)).join('\n')}\n`);
      await child.stdin.flush();
      child.stdin.end();

      // Read before waiting, so a filled pipe cannot block the child.
      const stdoutText = new Response(child.stdout).text();
      const stderrText = new Response(child.stderr).text();

      const code = await exitWithin(child, CHILD_TIMEOUT_MS, 'the never-settling fixture');
      const elapsed = performance.now() - started;
      const stderr = await stderrText;
      const responses = (await stdoutText)
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as JsonRpcResponse);

      // The forced exit is a non-zero exit, and the bound is named on stderr:
      // a silent kill would be indistinguishable from a crash.
      expect(code).toBe(1);
      expect(stderr).toContain(`shutdown after ${NEVER_SETTLING_GRACE_MS} ms`);
      expect(stderr).toContain('1 call(s) still in flight; exiting 1');
      // Bound + force window is the contract; without the forced exit the live
      // handle keeps the process alive far beyond it (proved by removing the
      // call to `armForcedExit`).
      expect(elapsed).toBeLessThan(
        NEVER_SETTLING_GRACE_MS + NEVER_SETTLING_FORCE_MS + NEVER_SETTLING_SLACK_MS,
      );
      // The call never settled, so only `initialize` is answered.
      expect(responses.map((response) => response.id)).toEqual([1]);
    },
    CHILD_TIMEOUT_MS + 5000,
  );
});

describe('bundle input walk (#148)', () => {
  test('covers every src/**/*.ts plus the build inputs, so a new file cannot be missed', () => {
    const inputs = collectBundleInputs(repoRoot);
    const walked = readdirSync(join(repoRoot, 'src'), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(entry.parentPath, entry.name));

    // The historical omission: `src/mcp/adapter.ts` and `src/mcp/server.ts`
    // import it, the old hand-kept list missed it.
    expect(inputs).toContain(join(repoRoot, 'src', 'tool-registry.ts'));
    expect(inputs).toContain(join(repoRoot, 'src', 'jira-client.ts'));
    expect(inputs).toContain(join(repoRoot, 'package.json'));
    expect(inputs).toContain(join(repoRoot, 'scripts', 'build.ts'));
    for (const source of walked) expect(inputs).toContain(source);
    expect(inputs).toHaveLength(walked.length + 2);
  });

  /**
   * Relative import targets of one file, as absolute paths.
   *
   * A target that already carries an extension stays as it is: since #144
   * `src/mcp/server.ts` imports `../../package.json`, and `package.json` is a
   * bundle input in its own right. Only extensionless targets are `.ts` modules.
   */
  function relativeImportsOf(file: string): string[] {
    return [...readFileSync(file, 'utf8').matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)].map((match) => {
      const target = resolve(dirname(file), match[1]!);
      return extname(target) === '' ? `${target}.ts` : target;
    });
  }

  test('includes every module the MCP entry and src/mcp/* import', () => {
    const inputs = collectBundleInputs(repoRoot);
    const mcpModules = [
      join(repoRoot, 'src', 'mcp.ts'),
      ...readdirSync(join(repoRoot, 'src', 'mcp'))
        .filter((name) => name.endsWith('.ts'))
        .map((name) => join(repoRoot, 'src', 'mcp', name)),
    ];

    // Not a list of names: the entry's real import graph is the requirement, so
    // a module added to the MCP path cannot be served from a stale bundle.
    const missing = mcpModules.flatMap((module) =>
      relativeImportsOf(module).filter((imported) => !inputs.includes(imported)),
    );
    expect(missing).toEqual([]);
  });

  test('a newly added nested source file is picked up without editing a list', () => {
    const root = makeTempDir('four-jira-bundle-walk-');
    mkdirSync(join(root, 'src', 'deep'), { recursive: true });
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'src', 'mcp.ts'), '');
    writeFileSync(join(root, 'src', 'deep', 'brand-new.ts'), '');
    writeFileSync(join(root, 'src', 'notes.md'), '');
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, 'scripts', 'build.ts'), '');

    expect(collectBundleInputs(root).map((path) => relative(root, path))).toEqual([
      'package.json',
      'scripts/build.ts',
      'src/deep/brand-new.ts',
      'src/mcp.ts',
    ]);
  });
});

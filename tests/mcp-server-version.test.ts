// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes
//
// #144: the MCP `serverInfo.version` is derived from `package.json` instead of a
// hand-maintained literal. The literal said 0.14.1 while the package was 0.15.1 —
// two releases of a wrong handshake. It is now asserted at both ends: the exported
// constant matches package.json, and the build inlines the value into
// `dist/mcp.js`. The last test is the reason the literal existed at all: the
// bundle is vendored into four-jira as `server/mcp.js` with no package.json
// beside it, so a runtime file read is not an option.

import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SERVER_NAME, SERVER_VERSION } from '../src/mcp/server';

const repoRoot = join(import.meta.dir, '..');
const DIST = join(repoRoot, 'dist', 'mcp.js');

/** Hard ceiling for the child, so a regression fails the test instead of hanging. */
const CHILD_TIMEOUT_MS = 20000;

const packageJson = (await Bun.file(join(repoRoot, 'package.json')).json()) as {
  readonly version: string;
};

const created: string[] = [];

/**
 * Every file whose mtime can change the bundle — all of `src/**\/*.ts` plus the
 * build script and `package.json` (the JSON module is an input now, #144).
 */
function collectBundleInputs(root: string): string[] {
  const sources = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name));
  return [...sources, join(root, 'package.json'), join(root, 'scripts', 'build.ts')].sort();
}

/** Rebuilds when the bundle is missing or older than any input. */
function ensureBundle(): void {
  const newestInput = Math.max(
    ...collectBundleInputs(repoRoot).map((path) => statSync(path).mtimeMs),
  );
  if (!existsSync(DIST) || statSync(DIST).mtimeMs < newestInput) {
    execFileSync('bun', ['run', 'build'], { cwd: repoRoot, stdio: 'ignore' });
  }
}

interface ServerInfo {
  readonly name: string;
  readonly version: string;
}

/**
 * Copies *only* `dist/mcp.js` into an empty directory — no `package.json`, no
 * `node_modules` — and asks a real stdio server for `serverInfo`.
 *
 * stdin stays open until the answer arrives: closing it right after the write is
 * the truncation race from #114, and it is what a client does not do either.
 */
async function initializeFromIsolatedCopy(): Promise<ServerInfo> {
  const dir = mkdtempSync(join(tmpdir(), 'four-jira-mcp-version-'));
  created.push(dir);
  const bundle = join(dir, 'mcp.js');
  copyFileSync(DIST, bundle);

  const child = Bun.spawn([process.execPath, bundle, '--root', dir], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'four-jira-version-test', version: '0.0.0' },
        },
      })}\n`,
    );
    await child.stdin.flush();

    // Read before awaiting anything else, so a full stdout pipe cannot block the child.
    const stderrText = new Response(child.stderr).text();
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();

    const awaited = (async (): Promise<ServerInfo> => {
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error('the bundle exited before answering initialize');
        buffer += decoder.decode(value, { stream: true });
        for (const line of buffer.split('\n')) {
          if (line.trim() === '') continue;
          const message = JSON.parse(line) as {
            readonly id?: number;
            readonly result?: { readonly serverInfo?: ServerInfo };
          };
          if (message.id === 1) {
            const info = message.result?.serverInfo;
            if (info === undefined) throw new Error('initialize carried no serverInfo');
            return info;
          }
        }
        buffer = '';
      }
    })();

    const timeout = new Promise<'timeout'>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout('timeout'), CHILD_TIMEOUT_MS);
    });

    const outcome = await Promise.race([awaited, timeout]);
    if (outcome === 'timeout') throw new Error('the bundle did not answer initialize in time');

    // Diagnostics only; keeps the pipe from being left unread.
    void stderrText;
    return outcome;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // The server lives until stdin closes (it is a stdio transport); kill it once
    // the answer is in hand.
    child.kill();
    await child.exited;
  }
}

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

test('SERVER_VERSION mirrors package.json', () => {
  // Read from the file, never from a literal copied into this test.
  expect(SERVER_VERSION).toBe(packageJson.version);
  expect(SERVER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});

test('src/mcp/server.ts carries no version literal', async () => {
  const source = await Bun.file(join(repoRoot, 'src', 'mcp', 'server.ts')).text();

  // The guard against reintroducing the hand-synced literal (#144).
  expect(source).not.toMatch(/SERVER_VERSION\s*=\s*['"]\d/);
  // A version literal anywhere in the file would mean the constant is bypassed.
  expect(source).not.toMatch(/['"]\d+\.\d+\.\d+['"]/);
});

test('the built mcp bundle carries the version inline', async () => {
  ensureBundle();
  const bundle = await Bun.file(DIST).text();
  const version = packageJson.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // `package.json` is a bundled JSON module, so its version literal is present…
  expect(bundle).toMatch(new RegExp(`version:\\s*["']${version}["']`));
  // …and `SERVER_VERSION` is read from that inlined object, not assigned a string.
  expect(bundle).not.toMatch(/SERVER_VERSION\s*=\s*["']\d/);
});

test(
  'the vendored copy reports the version on a live initialize',
  async () => {
    ensureBundle();
    const info = await initializeFromIsolatedCopy();

    expect(info.name).toBe(SERVER_NAME);
    expect(info.version).toBe(packageJson.version);
  },
  CHILD_TIMEOUT_MS + 5000,
);

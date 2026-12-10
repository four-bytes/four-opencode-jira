// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * CLI arguments for the `four-opencode-jira` MCP server (#99).
 *
 * No argument-parser dependency: four flags, and every one must fail loudly
 * instead of being silently ignored. Unknown flags and positional arguments are
 * usage errors (exit 2), matching the four-mcp CLI.
 */

import { accessSync, constants, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { McpConfigError } from './adapter';

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export interface McpArgs {
  /** Absolute project root the server owns. `undefined` only for `--help`/`--list-tools`. */
  readonly root: string | undefined;
  /** `true` unless `--allow-write` was passed. */
  readonly readOnly: boolean;
  readonly listTools: boolean;
  readonly help: boolean;
}

function readFlag(argv: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = argv[index]!;
  if (arg === flag) {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('-')) {
      throw new UsageError(`${flag} needs a value.`);
    }
    return { value: next, nextIndex: index + 1 };
  }
  const value = arg.slice(flag.length + 1);
  if (value === '') throw new UsageError(`${flag} needs a value.`);
  return { value, nextIndex: index };
}

export function parseArgs(argv: string[]): McpArgs {
  let root: string | undefined;
  let readOnly = true;
  let listTools = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;

    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--list-tools') {
      listTools = true;
      continue;
    }
    if (arg === '--read-only') {
      readOnly = true;
      continue;
    }
    if (arg === '--allow-write') {
      readOnly = false;
      continue;
    }
    if (arg === '--root' || arg.startsWith('--root=')) {
      const read = readFlag(argv, index, '--root');
      root = read.value;
      index = read.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new UsageError(`Unknown flag: ${arg}`);
    }
    throw new UsageError(`Unexpected argument: ${arg} (the server takes flags only).`);
  }

  return { root, readOnly, listTools, help };
}

/**
 * The two filesystem probes `assertRoot` needs, injectable so the
 * permission-denied path is testable without `chmod` (which is a no-op for
 * root, and that is why the old root test vanished silently — #148).
 */
export interface RootFs {
  statSync(path: string): { isDirectory(): boolean };
  accessSync(path: string, mode: number): void;
}

const realRootFs: RootFs = { statSync, accessSync };

function fileSystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * `--root` is mandatory (SPIKE-s2 constraint 2): the tools read
 * `ctx.directory` with no per-call override, so starting without a root silently
 * answers from the client's cwd — the #82 defect. Refuse to start instead.
 *
 * A directory that merely *exists* is not enough (#145): it must also be
 * searchable and readable. Without that check a chmod-000 root started the
 * server and degraded into "Jira not configured" / "config missing" on every
 * call, which looks like a broken project instead of a broken argument. Both
 * checks run before the transport opens, so the failure is one exit-2 usage
 * error.
 */
export function assertRoot(
  value: string | undefined,
  cwd = process.cwd(),
  fs: RootFs = realRootFs,
): string {
  if (value === undefined || value.trim() === '') {
    throw new UsageError(
      '--root is required: the server must own the project directory it reports on.\n' +
        'Pass it explicitly, e.g. --root "$CLAUDE_PROJECT_DIR" or --root /path/to/project.',
    );
  }

  const absolute = resolve(cwd, value);
  try {
    if (!fs.statSync(absolute).isDirectory()) {
      throw new UsageError(`--root ${absolute} is not a directory.`);
    }
    // Why both bits, and why on the root itself (#148): `X_OK` is traversal —
    // entering the root is what every `readFileSync(<root>/.opencode/jira.json)`
    // and every config lookup needs. `R_OK` is reading what the server reads
    // *beneath* the root, namely `.opencode/jira.json` (config + credentials
    // filename) and any file a tool opens per call. The root directory itself is
    // never listed, so `R_OK` is not about listing. Without the read bit the
    // process can still enter the root but fails on every config read, which is
    // the "Jira not configured" degradation this guard exists to prevent.
    //
    // `accessSync` is evaluated with the *real* UID/GID, while the later
    // `readFileSync` calls run with the *effective* IDs. The two differ only for
    // a setuid/setgid binary, and this CLI is neither; the probe is a startup
    // courtesy that turns a broken argument into one exit-2 message, not an
    // authorization boundary, so the divergence is acceptable. Making the probe
    // effective-ID based would require `process.seteuid` juggling for no gain,
    // and would still not be a security boundary (#148).
    fs.accessSync(absolute, constants.R_OK | constants.X_OK);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const code = fileSystemErrorCode(error);
    if (code === 'EACCES' || code === 'EPERM') {
      throw new UsageError(`--root ${absolute} cannot be accessed: permission denied.`);
    }
    if (code === 'ENOENT') {
      throw new UsageError(`--root ${absolute} does not exist.`);
    }
    throw new UsageError(
      `--root ${absolute} cannot be inspected as a directory${code === undefined ? '' : ` (${code})`}.`,
    );
  }
  return absolute;
}

export const USAGE = `four-opencode-jira MCP server — stdio (JSON-RPC)

Usage:
  four-opencode-jira-mcp --root <dir> [--allow-write]
  four-opencode-jira-mcp --root <dir> --list-tools
  four-opencode-jira-mcp --help

Flags:
  --root <dir>     Project root the server owns. Mandatory; exit 2 when missing,
                   inaccessible or not a directory. Jira config is read from
                   <root>/.opencode/jira.json and credentials from the
                   environment variables named in that file.
  --read-only      Default. Mutating tools are not registered at all, so they
                   are absent from tools/list.
  --allow-write    Opt out of read-only mode and register mutating tools
                   (comment, assign, create, edit description, sync progress,
                   transition, sprint assign).
  --list-tools     Print the tool list for the current mode, then exit 0.
  -h, --help       Print this help, then exit 0.

stdout carries JSON-RPC only. All diagnostics go to stderr.
`;

/** Re-exported so the CLI has a single error type to catch. */
export { McpConfigError };

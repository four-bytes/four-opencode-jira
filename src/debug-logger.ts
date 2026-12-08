// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "./redact";

export interface DebugEvent {
  ts: number;
  type: string;
  [key: string]: unknown;
}

const CACHE_DIR = join(homedir(), ".cache", "opencode", "four-opencode-jira");

function getLogPath(): string {
  const date = new Date().toISOString().split("T")[0];
  return join(CACHE_DIR, `debug-${date}.jsonl`);
}

function ensureDir(): void {
  if (!existsSync(CACHE_DIR)) {
    mkdirSync(CACHE_DIR, { recursive: true });
  }
}

/**
 * Writes a JSON debug event to a daily JSONL file.
 * No-op unless CC_DEBUG === "true". Never throws.
 */
export function logDebugEvent(
  type: string,
  payload: Record<string, unknown>,
): void {
  if (process.env.CC_DEBUG !== "true") return;

  try {
    ensureDir();
    const event: DebugEvent = { ts: Date.now(), type, ...payload };
    const line = redactSecrets(JSON.stringify(event)) + "\n";
    appendFileSync(getLogPath(), line, "utf-8");
  } catch {
    // Silent — never throw from debug logger
  }
}

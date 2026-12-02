// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { Plugin as V1Plugin } from '@opencode-ai/plugin';
import { define } from '@opencode/plugin/promise/plugin';
import { readFileSync } from 'node:fs';
import { JIRA_TOOLS, toV2Registration, type V2ToolEditor } from './tool-registry';
import { createJiraHooks, disposeJiraPlugin, registerJiraHooksV2 } from './hooks';
import { logDebugEvent } from './debug-logger';

const PLUGIN_ID = 'four-opencode-jira';

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

// ────────────────────────────────────────────────────────────────
// V2 (Promise plugin API) — OpenCode >= 2
// ────────────────────────────────────────────────────────────────

const v2Plugin = define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const directory = ctx.location.directory;
    logDebugEvent('plugin.init', { version: readVersion(), runtime: 'v2' });

    await ctx.tool.transform((editor) => {
      // Structural subset of the V2 ToolEditor, cast at this one boundary so the
      // effect-based V2 type graph stays out of the build; the shapes are verified
      // against @opencode/plugin 2.4.3 in tests/v2-plugin.test.ts.
      const target = editor as unknown as V2ToolEditor;
      for (const [name, definition] of Object.entries(JIRA_TOOLS)) {
        target.add(toV2Registration(name, definition, directory));
      }
    });

    await registerJiraHooksV2(ctx);

    // V2 replacement for the V1 `dispose` hook.
    return () => {
      disposeJiraPlugin();
    };
  },
});

// ────────────────────────────────────────────────────────────────
// V1 — the `{ id, server }` form is read by the V1 host and declared by
// @opencode-ai/plugin since 1.15.13; V2 reads the `setup` form above.
// ────────────────────────────────────────────────────────────────

const server: V1Plugin = async (_ctx) => {
  logDebugEvent('plugin.init', { version: readVersion(), runtime: 'v1' });

  return {
    tool: { ...JIRA_TOOLS },
    ...createJiraHooks(),
  };
};

// One default export: V2 calls `setup`, V1 calls `server`.
export default {
  ...v2Plugin,
  server,
};

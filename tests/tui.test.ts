// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

// ---------------------------------------------------------------------------
// TUI entrypoint (V2 `setup` + V1 `tui`) — wiring tests.
//
// No renderer: the host JSX runtime is replaced with a descriptor factory. Most
// tests only inspect that descriptor tree; the disposal tests also run the
// component bodies inside a Solid owner (no renderer) to observe `onMount` /
// `onCleanup`. This pins the dual export shape, the V2 slot claim, the V1 slot
// registration, the normalised host adapter and timer disposal.
// ---------------------------------------------------------------------------

import { describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

interface Descriptor {
  type: unknown;
  props: Record<string, unknown>;
  component?: unknown;
}

mock.module('@opentui/solid/jsx-runtime', () => {
  const make = (type: unknown, props: Record<string, unknown>): Descriptor => ({
    type: typeof type === 'function' ? (type as { name?: string }).name ?? type : type,
    props,
    component: typeof type === 'function' ? type : undefined,
  });
  return { Fragment: Symbol.for('fragment'), jsx: make, jsxs: make, jsxDEV: make };
});

// Bun resolves bare `solid-js` to its server build (the `node` export
// condition), where `onMount`/`createEffect` are no-ops and cleanup could never
// be observed. The TUI host runs the client runtime, so point the plugin's
// `solid-js` imports at that build before loading it.
const solid = (await import('solid-js/dist/solid.js')) as typeof import('solid-js');
mock.module('solid-js', () => solid);
const { createRoot } = solid;

const tuiModule = await import('../src/tui');

/** V2 nested `ResolvedTheme` slice the adapter consumes. */
const nestedTheme = {
  text: {
    base: '#eeeeee',
    muted: '#112233',
    feedback: {
      success: { base: '#00ff00' },
      error: { base: '#ff0000' },
    },
  },
  border: { base: '#445566' },
  hue: { accent: { 500: '#abcdef' } },
};

function makeV2Context() {
  const claims: Record<string, unknown>[] = [];
  const context = {
    theme: nestedTheme,
    renderer: {},
    ui: {
      slot(claim: Record<string, unknown>) {
        claims.push(claim);
        return () => {};
      },
    },
  };
  return { context, claims };
}

/**
 * Run a component body inside a Solid owner, so `onMount`/`onCleanup` actually
 * execute and the returned disposer reaches them. No renderer: the component
 * body is all that runs.
 */
function mountComponent(build: () => unknown): () => void {
  let dispose!: () => void;
  createRoot((rootDispose) => {
    dispose = rootDispose;
    build();
  });
  return dispose;
}

/** Temp cwd with an optional project-local `.opencode/jira.json`. */
function makeWorkspace(config?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), 'jira-tui-'));
  // A repo cwd, so the view's branch probe (`git branch --show-current`) runs
  // cleanly instead of printing "not a git repository" to the test output.
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  if (config) {
    mkdirSync(join(dir, '.opencode'));
    writeFileSync(join(dir, '.opencode', 'jira.json'), JSON.stringify(config));
  }
  return dir;
}

describe('default export', () => {
  test('exposes the V2 setup and the V1 tui entrypoint under one id', () => {
    expect(tuiModule.default.id).toBe('four-opencode-jira');
    expect(typeof tuiModule.default.setup).toBe('function');
    expect(typeof tuiModule.default.tui).toBe('function');
  });
});

describe('V2 slot entry', () => {
  test('claims sidebar.content with append and returns a disposer', () => {
    const { context, claims } = makeV2Context();
    const cleanup = tuiModule.v2Plugin.setup(context as never);

    expect(claims).toHaveLength(1);
    expect(claims[0]!.append).toBe('sidebar.content');
    expect(typeof claims[0]!.render).toBe('function');
    // One claim only: the V2 host never receives the V1 slot name.
    expect(claims[0]!.append).not.toBe('sidebar_content');
    expect(Object.keys(claims[0]!)).toEqual(['append', 'render']);
    expect(typeof cleanup).toBe('function');
  });

  test('hands the V2 nested theme and text token to the shared sidebar body', () => {
    const { context, claims } = makeV2Context();
    tuiModule.v2Plugin.setup(context as never);

    const render = claims[0]!.render as (input: { sessionID: string }) => Descriptor;
    const slot = render({ sessionID: 'session' });

    expect(slot.type).toBe('SidebarSlot');
    // Adapting lives in hostFromV1 only; V2 passes `context.theme` and
    // `text.base` straight through and the view maps colours via
    // statusThemeFromOpencode.
    expect(slot.props.host).toEqual({ theme: nestedTheme, text: nestedTheme.text.base });
  });
});

describe('V1 slot entry', () => {
  test('still registers the V1 sidebar_content slot with order 60', () => {
    const registrations: Record<string, unknown>[] = [];
    const api = {
      theme: { current: { accent: '#abcdef', textMuted: '#112233' } },
      slots: {
        register(registration: Record<string, unknown>) {
          registrations.push(registration);
          return 'slot-id';
        },
      },
    };

    tuiModule.tui(api as never);

    expect(registrations).toHaveLength(1);
    expect(registrations[0]!.order).toBe(60);
    const slots = registrations[0]!.slots as Record<string, unknown>;
    expect(Object.keys(slots)).toEqual(['sidebar_content']);
    // One registration only: the V1 host never receives the V2 slot path.
    expect(slots['sidebar.content']).toBeUndefined();
    expect(typeof slots.sidebar_content).toBe('function');
  });

  test('adapts api.theme.current and its text token to the same host shape', () => {
    const api = {
      theme: { current: { accent: '#abcdef', textMuted: '#112233', text: '#eeeeee' } },
    };

    expect(tuiModule.hostFromV1(api as never)).toEqual({
      theme: api.theme.current,
      text: api.theme.current.text,
    });
  });
});

// ---------------------------------------------------------------------------
// Disposal: Solid does not treat `onMount`'s return value as a cleanup (it
// lands in the effect node's `value`, never in `Owner.cleanups`), so both host
// timers have to be released with `onCleanup`. Otherwise a disposed slot keeps
// polling Jira.
// ---------------------------------------------------------------------------

describe('disposal', () => {
  test('clears the refresh interval when the slot is disposed', () => {
    const workspace = makeWorkspace({
      enabled: true,
      baseUrl: 'http://127.0.0.1:9',
      email: 'verify@example.com',
      apiToken: 'test-token',
    });
    const cwd = process.cwd();

    const started: unknown[] = [];
    const cleared: unknown[] = [];
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const realFetch = globalThis.fetch;
    let fetches = 0;

    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      const id = realSetInterval(fn, ms);
      started.push(id);
      return id;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id?: Parameters<typeof clearInterval>[0]) => {
      cleared.push(id);
      return realClearInterval(id);
    }) as typeof clearInterval;
    globalThis.fetch = (async () => {
      fetches++;
      throw new Error('no network in a unit test');
    }) as unknown as typeof fetch;

    try {
      process.chdir(workspace);
      const host = { theme: nestedTheme, text: nestedTheme.text.base };
      const dispose = mountComponent(() => {
        // SidebarSlot returns the JiraView descriptor; run its body in the same
        // owner, as the renderer would.
        const slot = tuiModule.SidebarSlot({ host }) as unknown as Descriptor;
        (slot.component as (props: Record<string, unknown>) => unknown)(slot.props);
      });

      // Mounted: one 15 s refresh interval, nothing cleared yet.
      expect(started).toHaveLength(1);
      expect(cleared).toHaveLength(0);

      dispose();

      // Disposed: exactly that handle was released.
      expect(cleared).toHaveLength(1);
      expect(cleared[0]).toBe(started[0]!);
      // No branch key in the temp cwd, so the first poll never hit the network.
      expect(fetches).toBe(0);
    } finally {
      process.chdir(cwd);
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
      globalThis.fetch = realFetch;
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  test('clears the 3 s hide timeout when the no-config slot is disposed', () => {
    const workspace = makeWorkspace();
    const cwd = process.cwd();

    const started: unknown[] = [];
    const cleared: unknown[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;

    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = realSetTimeout(fn, ms);
      started.push(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: Parameters<typeof clearTimeout>[0]) => {
      cleared.push(id);
      return realClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      process.chdir(workspace);
      const host = { theme: nestedTheme, text: nestedTheme.text.base };
      let slot!: Descriptor;
      const dispose = mountComponent(() => {
        slot = tuiModule.SidebarSlot({ host }) as unknown as Descriptor;
      });

      // No config → one 3 s hide timer, still pending.
      expect(started).toHaveLength(1);
      expect(cleared).toHaveLength(0);
      expect(slot.type).toBe('text');

      dispose();

      expect(cleared).toHaveLength(1);
      expect(cleared[0]).toBe(started[0]!);
    } finally {
      process.chdir(cwd);
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

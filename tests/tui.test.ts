// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

// ---------------------------------------------------------------------------
// TUI entrypoint (V2 `setup` + V1 `tui`) — wiring tests.
//
// No renderer: the host JSX runtime is replaced with a descriptor factory, so
// the view is never mounted. This pins the dual export shape, the V2 slot
// claim, the V1 slot registration and the normalised host adapter.
// ---------------------------------------------------------------------------

import { describe, expect, mock, test } from 'bun:test';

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

const tuiModule = await import('../src/tui');

/** V2 nested `ResolvedTheme` slice the adapter consumes. */
const nestedTheme = {
  text: {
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
    // One body for both hosts: no home.footer claim (this host lays out none).
    expect(claims[0]!.append).not.toBe('home.footer');
    expect(typeof cleanup).toBe('function');
  });

  test('hands the V2 nested theme to the shared sidebar body unchanged', () => {
    const { context, claims } = makeV2Context();
    tuiModule.v2Plugin.setup(context as never);

    const render = claims[0]!.render as (input: { sessionID: string }) => Descriptor;
    const slot = render({ sessionID: 'session' });

    expect(slot.type).toBe('SidebarSlot');
    // Adapting lives in hostFromV1 only; V2 passes `context.theme` straight
    // through and the view maps colours via statusThemeFromOpencode.
    expect(slot.props.host).toEqual({ theme: nestedTheme });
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
    expect(typeof slots.sidebar_content).toBe('function');
  });

  test('adapts api.theme.current to the same host shape', () => {
    const api = {
      theme: { current: { accent: '#abcdef', textMuted: '#112233' } },
    };

    expect(tuiModule.hostFromV1(api as never)).toEqual({ theme: api.theme.current });
  });
});

// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect } from 'bun:test';
import { tool } from '@opencode-ai/plugin';
import {
  JIRA_TOOLS,
  toJsonSchema,
  toV2Registration,
  toolResultToContent,
  v1ToolContext,
} from '../src/tool-registry';

const EXPECTED_TOOLS = [
  'jira_add_comment',
  'jira_assign_issue',
  'jira_create_issue',
  'jira_edit_description',
  'jira_extract_issue_key',
  'jira_get_create_meta',
  'jira_get_issue',
  'jira_get_transitions',
  'jira_search_issues',
  'jira_search_users',
  'jira_sprint_assign',
  'jira_sprint_list',
  'jira_sync_progress',
  'jira_transition_issue',
  'jira_validate_config',
];

describe('JIRA_TOOLS', () => {
  it('exposes exactly the 15 public tool names', () => {
    expect(Object.keys(JIRA_TOOLS).sort()).toEqual(EXPECTED_TOOLS);
  });

  it('every tool has a description and args', () => {
    for (const [name, def] of Object.entries(JIRA_TOOLS)) {
      expect(def.description.length, name).toBeGreaterThan(0);
      expect(def.args, name).toBeTypeOf('object');
      expect(typeof def.execute, name).toBe('function');
    }
  });
});

describe('toJsonSchema', () => {
  it('emits an object schema whose required fields are the mandatory args', () => {
    const schema = toJsonSchema(JIRA_TOOLS.jira_get_issue);
    expect(schema.type).toBe('object');
    expect(schema.required).toEqual(['issueKey']);
    expect(Object.keys(schema.properties as object)).toEqual(['issueKey']);
  });

  it('keeps optional args optional (io: input)', () => {
    const schema = toJsonSchema(JIRA_TOOLS.jira_create_issue);
    const required = schema.required as string[];
    expect(required).toContain('projectKey');
    expect(required).toContain('summary');
    for (const optional of ['description', 'issueType', 'priority', 'labels', 'assignee', 'customFields']) {
      expect(required).not.toContain(optional);
    }
  });

  it('gives a no-arg tool a valid empty object schema', () => {
    const schema = toJsonSchema(JIRA_TOOLS.jira_validate_config);
    expect(schema.type).toBe('object');
    expect(schema.properties).toEqual({});
  });

  it('drops the $schema dialect marker', () => {
    for (const def of Object.values(JIRA_TOOLS)) {
      expect('$schema' in toJsonSchema(def)).toBe(false);
    }
  });
});

describe('toolResultToContent', () => {
  it('passes strings through', () => {
    expect(toolResultToContent('hello')).toBe('hello');
  });

  it('unwraps { output }', () => {
    expect(toolResultToContent({ output: 'body' })).toBe('body');
  });

  it('stringifies anything else', () => {
    expect(toolResultToContent({ a: 1 })).toBe(JSON.stringify({ a: 1 }, null, 2));
  });
});

describe('v1ToolContext', () => {
  it('fills directory/worktree and maps signal to abort', () => {
    const controller = new AbortController();
    const ctx = v1ToolContext('/proj', {
      sessionID: 'ses_1',
      agent: 'build',
      messageID: 'msg_1',
      signal: controller.signal,
    });
    expect(ctx.directory).toBe('/proj');
    expect(ctx.worktree).toBe('/proj');
    expect(ctx.abort).toBe(controller.signal);
    expect(ctx.sessionID).toBe('ses_1');
  });
});

describe('toV2Registration', () => {
  const makeContext = () => ({
    sessionID: 'ses_1',
    messageID: 'msg_1',
    agent: 'build',
    signal: new AbortController().signal,
  });

  const syntheticDef = () =>
    tool({
      description: 'synthetic',
      args: {
        count: tool.schema.number().default(5),
        name: tool.schema.string(),
      },
      async execute(args) {
        return `count=${args.count} name=${args.name}`;
      },
    });

  it('re-parses input through zod so defaults apply, and returns exactly { content }', async () => {
    const registration = toV2Registration('synthetic', syntheticDef(), '/proj');
    const result = await registration.execute({ name: 'x' }, makeContext());

    // `count` was omitted but the zod default supplied 5.
    expect(result).toEqual({ content: 'count=5 name=x' });
    expect(Object.keys(result)).toEqual(['content']);
    expect(typeof result.content).toBe('string');
  });

  it('normalises a plain string result to { content }', async () => {
    const def = tool({
      description: 'plain',
      args: {},
      async execute() {
        return 'plain';
      },
    });
    const registration = toV2Registration('plain', def, '/proj');

    await expect(registration.execute({}, makeContext())).resolves.toEqual({ content: 'plain' });
  });

  it('normalises a { output } result to { content }', async () => {
    const def = tool({
      description: 'wrapped',
      args: {},
      async execute() {
        return { output: 'body' };
      },
    });
    const registration = toV2Registration('wrapped', def, '/proj');

    await expect(registration.execute({}, makeContext())).resolves.toEqual({ content: 'body' });
  });

  it('emits an object input schema without $schema, defaulted field not required', () => {
    const registration = toV2Registration('synthetic', syntheticDef(), '/proj');
    const schema = registration.input as {
      type?: string;
      $schema?: unknown;
      required?: string[];
      properties?: Record<string, unknown>;
    };

    expect(schema.type).toBe('object');
    expect('$schema' in schema).toBe(false);
    expect(schema.properties).toBeTypeOf('object');
    // `count` has a default, so it must stay out of `required`.
    expect(schema.required).toEqual(['name']);
  });
});

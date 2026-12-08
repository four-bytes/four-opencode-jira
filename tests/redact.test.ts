// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { describe, it, expect } from 'bun:test';
import { redactSecrets } from '../src/redact';

describe('redactSecrets', () => {
  it('masks a Basic authorization value', () => {
    const out = redactSecrets('Basic dXNlcjpzZWNyZXQ=');
    expect(out).toBe('Basic [REDACTED]');
    expect(out).not.toContain('dXNlcjpzZWNyZXQ=');
  });

  it('masks a Bearer token', () => {
    const out = redactSecrets('Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig');
    expect(out).toBe('Bearer [REDACTED]');
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
  });

  it('fully masks a Bearer token that contains "%"', () => {
    const out = redactSecrets('Bearer tok.en-_~%20');
    expect(out).toBe('Bearer [REDACTED]');
    expect(out).not.toContain('%20');
  });

  it('masks URL credentials', () => {
    const https = redactSecrets('https://user:pass@jira.example.com/rest/api/3');
    expect(https).toBe('https://[REDACTED]@jira.example.com/rest/api/3');
    expect(https).not.toContain('user:pass');

    const http = redactSecrets('http://user:pass@localhost:8080/x');
    expect(http).toBe('http://[REDACTED]@localhost:8080/x');
  });

  it('masks an api_key query parameter', () => {
    const out = redactSecrets('https://x/rest?api_key=abc123&page=2');
    expect(out).toBe('https://x/rest?api_key=[REDACTED]&page=2');
    expect(out).not.toContain('abc123');
  });

  it('masks a client_secret JSON value', () => {
    const out = redactSecrets('{"client_secret":"super-secret"}');
    expect(out).toBe('{"client_secret":"[REDACTED]"}');
    expect(out).not.toContain('super-secret');
  });

  it('masks a quoted JSON value for a sensitive key', () => {
    const out = redactSecrets('{"apiToken":"super-secret-value"}');
    expect(out).toBe('{"apiToken":"[REDACTED]"}');
    expect(out).not.toContain('super-secret-value');
  });

  it('leaves a quoted value with embedded quotes syntactically intact', () => {
    const out = redactSecrets('{"password":"a b c"}');
    expect(out).toBe('{"password":"[REDACTED]"}');
  });

  it('masks a bare assignment value', () => {
    const out = redactSecrets('password=hunter2');
    expect(out).toBe('password=[REDACTED]');
    expect(out).not.toContain('hunter2');
  });

  it('masks an api_token query parameter', () => {
    const out = redactSecrets('https://x/rest?api_token=abc123&page=2');
    expect(out).toBe('https://x/rest?api_token=[REDACTED]&page=2');
  });

  it('masks an access_token query parameter', () => {
    const out = redactSecrets('https://x/cb?access_token=xyz789');
    expect(out).toBe('https://x/cb?access_token=[REDACTED]');
  });

  it('masks an authorization JSON value that carries a Basic scheme', () => {
    const out = redactSecrets('{"authorization":"Basic dXNlcjpzZWNyZXQ="}');
    expect(out).toBe('{"authorization":"[REDACTED]"}');
  });

  it('returns plain text untouched', () => {
    const input = 'This is a perfectly ordinary sentence about Jira.';
    expect(redactSecrets(input)).toBe(input);
  });
});

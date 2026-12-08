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

  it('consumes a colon inside a Bearer token', () => {
    const out = redactSecrets('Bearer abc:def');
    expect(out).toBe('Bearer [REDACTED]');
    expect(out).not.toContain(':def');
  });

  it('consumes a hash inside a Bearer token', () => {
    const out = redactSecrets('Bearer abc#def');
    expect(out).toBe('Bearer [REDACTED]');
    expect(out).not.toContain('#def');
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

  it('masks a refresh_token value as a whole key (no partial token match)', () => {
    const out = redactSecrets('{"refresh_token":"refresh-abc"}');
    expect(out).toBe('{"refresh_token":"[REDACTED]"}');
    expect(out).not.toContain('refresh-abc');
  });

  it('masks an accessKey value', () => {
    const out = redactSecrets('{"accessKey":"AKIA-1234"}');
    expect(out).toBe('{"accessKey":"[REDACTED]"}');
    expect(out).not.toContain('AKIA-1234');
  });

  it('masks an x-api-key value', () => {
    const out = redactSecrets('{"x-api-key":"xyz-key"}');
    expect(out).toBe('{"x-api-key":"[REDACTED]"}');
    expect(out).not.toContain('xyz-key');
  });

  it('masks a client_secret value', () => {
    const out = redactSecrets('{"client_secret":"client-abc"}');
    expect(out).toBe('{"client_secret":"[REDACTED]"}');
    expect(out).not.toContain('client-abc');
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

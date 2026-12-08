// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

/**
 * Mask credentials in a free-form string.
 *
 * Pure — no I/O, no globals. Text without a recognised secret is returned
 * unchanged. Covers:
 *  - URL credentials (`https://user:pass@host/...`)
 *  - `Basic <base64>` / `Bearer <token>` authorization values
 *  - JSON / assignment keys (`apiToken`, `api_token`, `access_token`,
 *    `api_key`, `client_secret`, `secret`, `session`, `token`, `password`,
 *    `authorization`) with a quoted or bare value
 *  - query parameters (`token`, `apiToken`, `access_token`)
 */
export function redactSecrets(text: string): string {
  let out = text;

  // URL credentials: `https://user:pass@host/...` → `https://[REDACTED]@host/...`.
  // Runs first so a credential never survives as part of a later match.
  out = out.replace(
    /\b(https?:\/\/)[^/\s@]+@/gi,
    (_match, scheme: string) => `${scheme}[REDACTED]@`,
  );

  // Authorization schemes first: `Basic abc` / `Bearer xyz` → `Basic [REDACTED]`.
  // Running this before the key pass prevents a bare-value match from leaving
  // the token behind (e.g. `authorization: Basic <token>`). The value consumes
  // everything that belongs to opaque tokens — including `:` and `#` — and
  // stops only at whitespace or a delimiter, so no tail survives.
  out = out.replace(
    /\b(Basic|Bearer)[ \t]+[^\s,;"')\]}]+/gi,
    (_match, scheme: string) => `${scheme} [REDACTED]`,
  );

  // JSON objects and `key=value` assignments/query params. The leading group
  // consumes one non-identifier character (or start of string) so `token` is
  // not matched inside `api_token`. Compound keys (refresh_token, accessKey,
  // x-api-key, …) match as a whole, so the inner `token` is never partial.
  out = out.replace(
    /(^|[^A-Za-z0-9_])(["']?)(apiToken|api_token|access_token|refresh_token|client_secret|x-api-key|accessKey|access_key|api_key|authorization|password|token|secret|session)\2([ \t]*[:=][ \t]*)((?:"[^"]*")|(?:'[^']*')|(?:[^\s,}&;]+))/gi,
    (_match, prefix: string, quote: string, key: string, separator: string, value: string) => {
      const masked = value.startsWith('"')
        ? '"[REDACTED]"'
        : value.startsWith("'")
          ? "'[REDACTED]'"
          : '[REDACTED]';
      return `${prefix}${quote}${key}${quote}${separator}${masked}`;
    },
  );

  return out;
}

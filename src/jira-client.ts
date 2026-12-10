// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { AccessProfile, JiraConfig, JiraIssue, CommentResult, Transition, JiraError, CreatedIssue, SearchResult, CreateMetaIssueType, CreateMetaField, CreateMetaIssueTypesResult, CreateMetaFieldsResult, Sprint, SprintListResult, SprintAssignResult } from './types';
import { getCredential } from './config';
import { logDebugEvent } from './debug-logger';
import { redactSecrets } from './redact';

// ────────────────────────────────────────────────────────────────
// JiraClient — Jira REST API v3 wrapper
// ────────────────────────────────────────────────────────────────

/** Hard cap the enhanced-search endpoint enforces on `maxResults`. */
const MAX_SEARCH_RESULTS = 5000;

/**
 * Fields requested by default in a JQL search.
 * `/rest/api/3/search/jql` returns issue ids only unless fields are named.
 */
const DEFAULT_SEARCH_FIELDS = ['summary', 'status', 'assignee'];

/** HTTP statuses that may be retried for idempotent reads. */
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/** Constructor options — all values fall back to safe defaults. */
export interface JiraClientOptions {
  profile?: AccessProfile;
  timeoutMs?: number;
  readRetries?: number;
  metadataTtlSeconds?: number;
  /** Test-only backoff base; production default is 250 ms. */
  retryBaseDelayMs?: number;
}

// ────────────────────────────────────────────────────────────────
// Metadata cache + transport-option clamping
// ────────────────────────────────────────────────────────────────

/**
 * Process-wide create-metadata cache shared by every client instance.
 * Each tool constructs a fresh client, so an instance field would never hit.
 */
const metadataCache = new Map<string, { expiresAt: number; value: unknown }>();

/** Drop all cached create metadata (tests/operators). */
export function clearMetadataCache(): void {
  metadataCache.clear();
}

/** Clamp an untrusted timeout to 1..120 s. */
function clampTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 30000;
  return Math.min(Math.max(Math.round(value), 1000), 120000);
}

/** Clamp an untrusted retry count to 0..5. */
function clampReadRetries(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 2;
  return Math.min(Math.max(Math.trunc(value), 0), 5);
}

/** Clamp an untrusted metadata TTL to 0..86400 s; 0 disables the cache. */
function clampMetadataTtlSeconds(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 300;
  return Math.min(Math.max(value, 0), 86400);
}

/** Clamp an untrusted backoff base to >= 0. */
function clampRetryBaseDelayMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 250;
  return Math.max(0, value);
}

/** Raw sprint payload as returned by the Agile API (`id` may arrive as a string). */
interface AgileSprint {
  id?: number | string;
  name?: string;
  state?: string;
  startDate?: string;
  endDate?: string;
  originBoardId?: number;
  goal?: string;
}

/** Normalise an Agile sprint payload to the tool-facing `Sprint` shape. */
function toSprint(raw: AgileSprint): Sprint {
  const sprint: Sprint = {
    id: Number(raw.id),
    name: raw.name ?? '',
    state: raw.state ?? '',
  };
  if (raw.startDate !== undefined) sprint.startDate = raw.startDate;
  if (raw.endDate !== undefined) sprint.endDate = raw.endDate;
  if (raw.originBoardId !== undefined) sprint.originBoardId = raw.originBoardId;
  if (raw.goal !== undefined) sprint.goal = raw.goal;
  return sprint;
}

/**
 * Extract short, human-readable `errorMessages` from a Jira JSON body.
 * Returns an empty string when the body is not JSON or carries no messages,
 * so callers never echo the raw response wrapper.
 */
function errorMessagesSummary(body: string): string {
  if (!body) return '';
  try {
    const parsed = JSON.parse(body) as { errorMessages?: unknown };
    if (!Array.isArray(parsed.errorMessages)) return '';
    return parsed.errorMessages
      .filter((message): message is string => typeof message === 'string' && message.trim() !== '')
      .slice(0, 3)
      .join('; ')
      .slice(0, 200)
      .trim();
  } catch {
    return '';
  }
}

/** The single actionable 403 message for a token without user-search scope. */
function userSearchForbidden(body: string): JiraError {
  const summary = errorMessagesSummary(body);
  const detail = summary ? ` (${summary})` : '';
  return {
    error: true,
    status: 403,
    message: `Jira denied user search (403 error.no-permission). The API token has no user-search permission. Assign by account id instead: pass the Jira account id to jira_assign_issue, or set "assigneeAccountId" in .opencode/jira.json.${detail}`,
  };
}

/**
 * Stable leading text of every profile-blocked mutation (#145).
 *
 * The MCP server must report this block as `isError: true`, or a
 * `--allow-write` server with `profile: "read"` advertises the mutating tools
 * in `tools/list` and then answers every call with an ordinary result.
 *
 * Being exported guarantees exactly one thing: **one source for the wording**.
 * The message builder below and the prefix list in `src/mcp/server.ts` read
 * this constant, so the two cannot disagree about how the block is spelled.
 *
 * It does **not** carry the classification on its own. Every tool prefixes the
 * client error, so what the MCP client receives is
 * `Error creating issue: Blocked by Jira access profile "read": …`, matched by
 * the generic `Error ` entry of `FAILURE_PREFIXES` — not by this constant. The
 * list entry is belt and braces for a future tool that returns the message
 * unwrapped (no `Error …` in front); a new wrapper without `Error` would need
 * its own prefix.
 */
export const BLOCKED_MUTATION_PREFIX = 'Blocked by Jira access profile "';

/** The actionable message for a mutation the active profile forbids. */
export function blockedMutationMessage(profile: AccessProfile): string {
  return (
    `${BLOCKED_MUTATION_PREFIX}${profile}": this operation changes Jira data. ` +
    'Set "profile": "write" in .opencode/jira.json to allow it.'
  );
}

export class JiraClient {
  private baseUrl: string;
  /** Account identity (email, never the token) used to partition the cache. */
  private accountKey: string;
  private authHeader: string;
  private profile: AccessProfile;
  private timeoutMs: number;
  private readRetries: number;
  private metadataTtlSeconds: number;
  private retryBaseDelayMs: number;

  constructor(baseUrl: string, email: string, apiToken: string, options: JiraClientOptions = {}) {
    // Strip trailing slash from base URL
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.accountKey = email;
    this.authHeader = `Basic ${btoa(`${email}:${apiToken}`)}`;
    this.profile = options.profile ?? 'write';
    this.timeoutMs = clampTimeoutMs(options.timeoutMs);
    this.readRetries = clampReadRetries(options.readRetries);
    this.metadataTtlSeconds = clampMetadataTtlSeconds(options.metadataTtlSeconds);
    this.retryBaseDelayMs = clampRetryBaseDelayMs(options.retryBaseDelayMs);
  }

  // ──────────────────────────────────────────────────────────────
  // Shared HTTP layer
  // ──────────────────────────────────────────────────────────────

  /**
   * The single HTTP entry point. Attaches a timeout signal to every call and
   * retries ONLY idempotent methods (GET or no method) on network errors and
   * on 429/502/503/504, up to `readRetries` extra attempts with exponential
   * backoff. Mutations are never retried.
   */
  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    const idempotent = method === 'GET';
    const attempts = idempotent ? Math.max(1, this.readRetries + 1) : 1;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const requestInit: RequestInit = {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      };

      try {
        const response = await fetch(url, requestInit);
        if (idempotent && RETRYABLE_STATUSES.has(response.status) && attempt < attempts) {
          // Release the unread body before backing off; a cancel failure must not mask the retry.
          try {
            await response.body?.cancel();
          } catch {
            // ignore
          }
          await this.sleep(this.retryBaseDelayMs * 2 ** (attempt - 1));
          continue;
        }
        return response;
      } catch (err) {
        if (idempotent && attempt < attempts) {
          await this.sleep(this.retryBaseDelayMs * 2 ** (attempt - 1));
          continue;
        }
        throw err;
      }
    }

    // Unreachable — the loop always returns or throws.
    throw new Error('Request failed');
  }

  /** Read a non-OK response body with credentials masked. */
  private async readErrorBody(response: Response): Promise<string> {
    return redactSecrets(await response.text());
  }

  /** Backoff helper — setTimeout keeps this independent of the fetch stub. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Return a structured error when the active profile forbids mutations.
   * Reads are allowed for every profile.
   */
  private blockedMutation(): JiraError | null {
    if (this.profile === 'write') return null;
    return {
      error: true,
      status: 403,
      message: blockedMutationMessage(this.profile),
    };
  }

  /** Read a cached metadata value when present and unexpired. */
  private cacheGet<T>(key: string): T | undefined {
    const entry = metadataCache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      metadataCache.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  /** Store a metadata value; a TTL of 0 disables the cache. */
  private cacheSet(key: string, value: unknown): void {
    if (this.metadataTtlSeconds <= 0) return;
    metadataCache.set(key, {
      expiresAt: Date.now() + this.metadataTtlSeconds * 1000,
      value,
    });
  }

  /**
   * Fetch a Jira issue by key.
   * GET /rest/api/3/issue/{issueKey}?fields=summary,status,description,assignee,labels
   */
  async getIssue(issueKey: string): Promise<JiraIssue | JiraError> {
    const url = `${this.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}?fields=summary,status,description,assignee,labels`;

    try {
      const response = await this.request(url, {
        method: 'GET',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
        },
      });

      if (!response.ok) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.getIssue.error', { issueKey, status: response.status, body: body.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${body.substring(0, 200)}`,
        };
      }

      const data = await response.json() as JiraIssue;
      logDebugEvent('jira_client.getIssue.success', { issueKey, summary: data.fields?.summary });
      return data;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.getIssue.exception', { issueKey, error: msg });
      return {
        error: true,
        status: 0,
        message: `Network error: ${msg}`,
      };
    }
  }

  /**
   * Add a comment to a Jira issue using Atlassian Document Format (ADF).
   * POST /rest/api/3/issue/{issueKey}/comment
   */
  async addComment(issueKey: string, body: string | object): Promise<CommentResult | JiraError> {
    const blocked = this.blockedMutation();
    if (blocked) return blocked;

    const url = `${this.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/comment`;

    // If body is a string, wrap it in ADF
    const adfBody = typeof body === 'string'
      ? { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }] }
      : body;

    try {
      const response = await this.request(url, {
        method: 'POST',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ body: adfBody }),
      });

      if (!response.ok) {
        const respBody = await this.readErrorBody(response);
        logDebugEvent('jira_client.addComment.error', { issueKey, status: response.status, body: respBody.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${respBody.substring(0, 200)}`,
        };
      }

      const data = await response.json() as CommentResult;
      logDebugEvent('jira_client.addComment.success', { issueKey, commentId: data.id });
      return data;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.addComment.exception', { issueKey, error: msg });
      return {
        error: true,
        status: 0,
        message: `Network error: ${msg}`,
      };
    }
  }

  /**
   * Get available transitions for a Jira issue.
   * GET /rest/api/3/issue/{issueKey}/transitions
   */
  async getTransitions(issueKey: string): Promise<Transition[] | JiraError> {
    const url = `${this.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`;

    try {
      const response = await this.request(url, {
        method: 'GET',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
        },
      });

      if (!response.ok) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.getTransitions.error', { issueKey, status: response.status, body: body.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${body.substring(0, 200)}`,
        };
      }

      const data = await response.json() as { transitions: Transition[] };
      logDebugEvent('jira_client.getTransitions.success', { issueKey, count: data.transitions?.length || 0 });
      return data.transitions || [];
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.getTransitions.exception', { issueKey, error: msg });
      return {
        error: true,
        status: 0,
        message: `Network error: ${msg}`,
      };
    }
  }

  /**
   * Assign (or unassign) a Jira issue.
   * PUT /rest/api/3/issue/{issueKey}/assignee
   *
   * @param issueKey - The issue key (e.g. "PROJ-42")
   * @param accountId - Jira Cloud account ID, or null to unassign
   */
  async assignIssue(issueKey: string, accountId: string | null): Promise<true | JiraError> {
    const blocked = this.blockedMutation();
    if (blocked) return blocked;

    const url = `${this.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/assignee`;

    try {
      const response = await this.request(url, {
        method: 'PUT',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ accountId }),
      });

      if (response.status !== 204 && !response.ok) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.assignIssue.error', { issueKey, accountId, status: response.status, body: body.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${body.substring(0, 200)}`,
        };
      }

      logDebugEvent('jira_client.assignIssue.success', { issueKey, accountId });
      return true;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.assignIssue.exception', { issueKey, error: msg });
      return { error: true, status: 0, message: `Network error: ${msg}` };
    }
  }

  /**
   * Update the description of a Jira issue.
   * PUT /rest/api/3/issue/{issueKey}
   *
   * @param issueKey - The issue key (e.g. "PROJ-42")
   * @param description - ADF document object, or null to clear the description
   */
  async updateDescription(issueKey: string, description: object | null): Promise<true | JiraError> {
    const blocked = this.blockedMutation();
    if (blocked) return blocked;

    const url = `${this.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}`;

    try {
      const response = await this.request(url, {
        method: 'PUT',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fields: { description } }),
      });

      if (!response.ok && response.status !== 204) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.updateDescription.error', { issueKey, status: response.status, body: body.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${body.substring(0, 200)}`,
        };
      }

      logDebugEvent('jira_client.updateDescription.success', { issueKey });
      return true;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.updateDescription.exception', { issueKey, error: msg });
      return { error: true, status: 0, message: `Network error: ${msg}` };
    }
  }

  /**
   * Test API connectivity by calling /myself.
   * Returns true on success, JiraError on failure.
   */
  async testConnection(): Promise<true | JiraError> {
    const url = `${this.baseUrl}/rest/api/3/myself`;

    try {
      const response = await this.request(url, {
        method: 'GET',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
        },
      });

      if (!response.ok) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.testConnection.error', { status: response.status, body: body.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${body.substring(0, 200)}`,
        };
      }

      logDebugEvent('jira_client.testConnection.success', {});
      return true;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.testConnection.exception', { error: msg });
      return {
        error: true,
        status: 0,
        message: `Network error: ${msg}`,
      };
    }
  }

  /**
   * Execute a transition on a Jira issue.
   * POST /rest/api/3/issue/{issueKey}/transitions
   */
  async doTransition(issueKey: string, transitionId: string): Promise<void | JiraError> {
    const blocked = this.blockedMutation();
    if (blocked) return blocked;

    const url = `${this.baseUrl}/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`;

    try {
      const response = await this.request(url, {
        method: 'POST',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ transition: { id: transitionId } }),
      });

      if (!response.ok && response.status !== 204) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.doTransition.error', { issueKey, transitionId, status: response.status, body: body.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${body.substring(0, 200)}`,
        };
      }

      logDebugEvent('jira_client.doTransition.success', { issueKey, transitionId });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.doTransition.exception', { issueKey, transitionId, error: msg });
      return {
        error: true,
        status: 0,
        message: `Network error: ${msg}`,
      };
    }
  }

  /**
   * Search for Jira users by query string.
   * GET /rest/api/3/users/search?query={query}
   *
   * Some tokens are not permitted to use `/users/search` (403
   * error.no-permission). In that case retry once against
   * `/user/search?query=...&maxResults=50`, which returns the same array shape.
   */
  async searchUsers(query: string): Promise<Array<{ accountId: string; displayName: string; emailAddress?: string }> | JiraError> {
    const headers = { 'Authorization': this.authHeader, 'Accept': 'application/json' };
    const primaryUrl = `${this.baseUrl}/rest/api/3/users/search?query=${encodeURIComponent(query)}`;
    const fallbackUrl = `${this.baseUrl}/rest/api/3/user/search?query=${encodeURIComponent(query)}&maxResults=50`;

    try {
      let endpoint = 'users/search';
      const primary = await this.request(primaryUrl, { method: 'GET', headers });
      const primaryForbidden = primary.status === 403;

      // The primary endpoint answers with users directly — no fallback needed.
      let response = primary;
      if (primaryForbidden) {
        logDebugEvent('jira_client.searchUsers.forbidden', { query, endpoint, status: 403 });
        endpoint = 'user/search';
        response = await this.request(fallbackUrl, { method: 'GET', headers });
      }

      if (!response.ok) {
        const body = await this.readErrorBody(response);

        if (response.status === 403) {
          logDebugEvent('jira_client.searchUsers.forbidden', { query, endpoint, status: 403, body: body.substring(0, 500) });
          return userSearchForbidden(body);
        }

        logDebugEvent('jira_client.searchUsers.error', { query, endpoint, status: response.status, body: body.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${body.substring(0, 200)}`,
        };
      }

      const data = await response.json() as Array<{ accountId: string; displayName: string; emailAddress?: string }>;

      // A 200-with-empty array after the primary was forbidden means the
      // fallback hid the permission problem. Report the scope error rather
      // than pretending there are no matching users.
      if (primaryForbidden && data.length === 0) {
        logDebugEvent('jira_client.searchUsers.empty_fallback', { query, endpoint });
        return userSearchForbidden('');
      }

      logDebugEvent('jira_client.searchUsers.success', { query, endpoint, count: data.length });
      return data;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.searchUsers.exception', { query, error: msg });
      return { error: true, status: 0, message: `Network error: ${msg}` };
    }
  }

  /**
   * Search Jira issues with JQL.
   * POST /rest/api/3/search/jql
   *
   * Replaces GET /rest/api/3/search, which Atlassian removed from Jira Cloud.
   * The enhanced-search endpoint differs in three ways that matter here:
   *  - paging is a cursor (`nextPageToken`), not `startAt`
   *  - the response carries no `total`
   *  - fields must be named explicitly, or only issue ids come back
   */
  async searchIssues(
    jql: string,
    maxResults: number = 10,
    options: { fields?: string[]; nextPageToken?: string } = {},
  ): Promise<SearchResult | JiraError> {
    const url = `${this.baseUrl}/rest/api/3/search/jql`;

    // The endpoint rejects maxResults outside 1..5000.
    const limit = Math.min(Math.max(Math.trunc(maxResults) || 1, 1), MAX_SEARCH_RESULTS);

    const payload: Record<string, unknown> = {
      jql,
      maxResults: limit,
      fields: options.fields ?? DEFAULT_SEARCH_FIELDS,
    };
    if (options.nextPageToken) payload.nextPageToken = options.nextPageToken;

    try {
      // A read, but POST — the shared layer deliberately does not retry it (no blind retries).
      // POST rather than GET — long JQL expressions blow past URL length limits.
      const response = await this.request(url, {
        method: 'POST',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.searchIssues.error', { jql, status: response.status, body: body.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${body.substring(0, 200)}`,
        };
      }

      const data = await response.json() as { issues?: JiraIssue[]; nextPageToken?: string; isLast?: boolean };
      const issues = data.issues || [];
      // `isLast` is not always present — absence of a token means no more pages.
      const isLast = data.isLast ?? !data.nextPageToken;

      logDebugEvent('jira_client.searchIssues.success', { jql, count: issues.length, isLast });
      return { issues, nextPageToken: data.nextPageToken, isLast };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.searchIssues.exception', { jql, error: msg });
      return { error: true, status: 0, message: `Network error: ${msg}` };
    }
  }

  /**
   * List issue types available for issue creation in a project (paginated).
   * GET /rest/api/3/issue/createmeta/{projectIdOrKey}/issuetypes
   */
  async getCreateMetaIssueTypes(projectKey: string): Promise<CreateMetaIssueTypesResult | JiraError> {
    const cacheKey = `${this.baseUrl}|${this.accountKey}|types|${projectKey}`;
    const cached = this.cacheGet<CreateMetaIssueTypesResult>(cacheKey);
    if (cached) return cached;

    const all: CreateMetaIssueType[] = [];
    let startAt = 0;
    const maxResults = 200;

    try {
      while (true) {
        const url = `${this.baseUrl}/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes?startAt=${startAt}&maxResults=${maxResults}`;
        const response = await this.request(url, {
          method: 'GET',
          headers: { 'Authorization': this.authHeader, 'Accept': 'application/json' },
        });

        if (!response.ok) {
          const body = await this.readErrorBody(response);
          logDebugEvent('jira_client.getCreateMetaIssueTypes.error', { projectKey, status: response.status, body: body.substring(0, 500) });
          return { error: true, status: response.status, message: `Jira API error ${response.status}: ${body.substring(0, 200)}` };
        }

        const data = await response.json() as { issueTypes?: CreateMetaIssueType[]; total?: number };
        const items = data.issueTypes ?? [];
        all.push(...items);
        const total = data.total ?? all.length;
        if (items.length === 0 || all.length >= total) break;
        startAt += items.length;
      }

      const result: CreateMetaIssueTypesResult = { issueTypes: all, total: all.length };
      this.cacheSet(cacheKey, result);
      logDebugEvent('jira_client.getCreateMetaIssueTypes.success', { projectKey, count: all.length });
      return result;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.getCreateMetaIssueTypes.exception', { projectKey, error: msg });
      return { error: true, status: 0, message: `Network error: ${msg}` };
    }
  }

  /**
   * Field metadata for creating a specific issue type in a project (paginated).
   * GET /rest/api/3/issue/createmeta/{projectIdOrKey}/issuetypes/{issueTypeId}
   */
  async getCreateMetaFields(projectKey: string, issueTypeId: string): Promise<CreateMetaFieldsResult | JiraError> {
    const cacheKey = `${this.baseUrl}|${this.accountKey}|fields|${projectKey}|${issueTypeId}`;
    const cached = this.cacheGet<CreateMetaFieldsResult>(cacheKey);
    if (cached) return cached;

    const all: CreateMetaField[] = [];
    let startAt = 0;
    const maxResults = 200;

    try {
      while (true) {
        const url = `${this.baseUrl}/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes/${encodeURIComponent(issueTypeId)}?startAt=${startAt}&maxResults=${maxResults}`;
        const response = await this.request(url, {
          method: 'GET',
          headers: { 'Authorization': this.authHeader, 'Accept': 'application/json' },
        });

        if (!response.ok) {
          const body = await this.readErrorBody(response);
          logDebugEvent('jira_client.getCreateMetaFields.error', { projectKey, issueTypeId, status: response.status, body: body.substring(0, 500) });
          return { error: true, status: response.status, message: `Jira API error ${response.status}: ${body.substring(0, 200)}` };
        }

        const data = await response.json() as { fields?: CreateMetaField[]; total?: number };
        const items = data.fields ?? [];
        all.push(...items);
        const total = data.total ?? all.length;
        if (items.length === 0 || all.length >= total) break;
        startAt += items.length;
      }

      const result: CreateMetaFieldsResult = { fields: all, total: all.length };
      this.cacheSet(cacheKey, result);
      logDebugEvent('jira_client.getCreateMetaFields.success', { projectKey, issueTypeId, count: all.length });
      return result;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.getCreateMetaFields.exception', { projectKey, issueTypeId, error: msg });
      return { error: true, status: 0, message: `Network error: ${msg}` };
    }
  }

  /**
   * List sprints for an Agile board (paginated).
   * GET /rest/agile/1.0/board/{boardId}/sprint
   */
  async listSprints(boardId: number, states: string[] = ['active', 'future']): Promise<SprintListResult | JiraError> {
    const all: Sprint[] = [];
    const maxResults = 50;
    // Encode each state, but keep the separating commas literal — the Agile
    // endpoint documents `state=active,future` and accepts the raw comma.
    const stateParam = states.map((state) => encodeURIComponent(state)).join(',');
    let startAt = 0;

    try {
      // Cap the paging loop: a server that never reports isLast must not spin.
      for (let page = 0; page < 20; page += 1) {
        const url = `${this.baseUrl}/rest/agile/1.0/board/${boardId}/sprint?state=${stateParam}&startAt=${startAt}&maxResults=${maxResults}`;
        const response = await this.request(url, {
          method: 'GET',
          headers: { 'Authorization': this.authHeader, 'Accept': 'application/json' },
        });

        if (!response.ok) {
          const body = await this.readErrorBody(response);
          logDebugEvent('jira_client.listSprints.error', { boardId, status: response.status, body: body.substring(0, 500) });
          return { error: true, status: response.status, message: `Jira API error ${response.status}: ${body.substring(0, 200)}` };
        }

        const data = await response.json() as { values?: AgileSprint[]; isLast?: boolean };
        const values = data.values ?? [];
        all.push(...values.map(toSprint));

        // `isLast` is not always present — a non-empty page without it means more pages.
        const hasMore = data.isLast === false || (data.isLast === undefined && values.length > 0);
        if (!hasMore || values.length === 0) break;
        startAt += values.length;
      }

      logDebugEvent('jira_client.listSprints.success', { boardId, count: all.length });
      return { sprints: all };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.listSprints.exception', { boardId, error: msg });
      return { error: true, status: 0, message: `Network error: ${msg}` };
    }
  }

  /**
   * Fetch a single sprint.
   * GET /rest/agile/1.0/sprint/{sprintId}
   */
  async getSprint(sprintId: number): Promise<Sprint | JiraError> {
    const url = `${this.baseUrl}/rest/agile/1.0/sprint/${sprintId}`;

    try {
      const response = await this.request(url, {
        method: 'GET',
        headers: { 'Authorization': this.authHeader, 'Accept': 'application/json' },
      });

      if (!response.ok) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.getSprint.error', { sprintId, status: response.status, body: body.substring(0, 500) });
        return { error: true, status: response.status, message: `Jira API error ${response.status}: ${body.substring(0, 200)}` };
      }

      const data = await response.json() as AgileSprint;
      logDebugEvent('jira_client.getSprint.success', { sprintId, name: data.name });
      return toSprint(data);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.getSprint.exception', { sprintId, error: msg });
      return { error: true, status: 0, message: `Network error: ${msg}` };
    }
  }

  /**
   * Move issues into a sprint through the Agile API and verify each one.
   * POST /rest/agile/1.0/sprint/{sprintId}/issue
   */
  async assignIssuesToSprint(sprintId: number, issueKeys: string[]): Promise<SprintAssignResult | JiraError> {
    const blocked = this.blockedMutation();
    if (blocked) return blocked;

    if (issueKeys.length === 0) {
      return { error: true, status: 0, message: 'No issue keys given.' };
    }

    // A closed sprint rejects moves; check first so we do not POST needlessly.
    const sprint = await this.getSprint(sprintId);
    if ('error' in sprint) return sprint;
    if (sprint.state === 'closed') {
      return {
        error: true,
        status: 400,
        message: `Sprint ${sprintId} ("${sprint.name}") is closed — issues cannot be moved into a closed sprint.`,
      };
    }

    const url = `${this.baseUrl}/rest/agile/1.0/sprint/${sprintId}/issue`;

    try {
      const response = await this.request(url, {
        method: 'POST',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ issues: issueKeys }),
      });

      if (!response.ok) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.assignIssuesToSprint.error', { sprintId, status: response.status, body: body.substring(0, 500) });
        return { error: true, status: response.status, message: `Jira API error ${response.status}: ${body.substring(0, 200)}` };
      }

      // Verify per issue by querying the sprint's contents. A verification
      // failure does not invalidate the (successful) assignment request.
      let present: string[] = [];
      let missing: string[] = [];
      let verificationError: string | undefined;
      try {
        const jql = `key in (${issueKeys.join(', ')})`;
        const maxResults = Math.min(Math.max(issueKeys.length, 1), 5000);
        const verifyUrl = `${this.baseUrl}/rest/agile/1.0/sprint/${sprintId}/issue?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=${maxResults}`;
        const verify = await this.request(verifyUrl, {
          method: 'GET',
          headers: { 'Authorization': this.authHeader, 'Accept': 'application/json' },
        });

        if (!verify.ok) {
          const body = await this.readErrorBody(verify);
          verificationError = `Jira API error ${verify.status}: ${body.substring(0, 200)}`;
        } else {
          const data = await verify.json() as { issues?: Array<{ key: string }> };
          const returned = new Set((data.issues ?? []).map((issue) => issue.key));
          present = issueKeys.filter((key) => returned.has(key));
          missing = issueKeys.filter((key) => !returned.has(key));
        }
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        verificationError = `Network error: ${msg}`;
      }

      logDebugEvent('jira_client.assignIssuesToSprint.success', {
        sprintId,
        accepted: issueKeys.length,
        present: present.length,
        missing: missing.length,
        verificationError: Boolean(verificationError),
      });

      return { sprintId, sprintName: sprint.name, accepted: issueKeys, present, missing, verificationError };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.assignIssuesToSprint.exception', { sprintId, error: msg });
      return { error: true, status: 0, message: `Network error: ${msg}` };
    }
  }

  /**
   * Create a new Jira issue.
   * POST /rest/api/3/issue
   */
  async createIssue(params: {
    projectKey: string;
    summary: string;
    description?: object;
    issueType?: string;
    priority?: string;
    /** Sent as `{ id }` when the create metadata exposed the priority id. */
    priorityId?: string;
    labels?: string[];
    assignee?: string;
    customFields?: Record<string, unknown>;
  }): Promise<CreatedIssue | JiraError> {
    const blocked = this.blockedMutation();
    if (blocked) return blocked;

    const url = `${this.baseUrl}/rest/api/3/issue`;

    // Custom fields merge first so reserved keys (project/summary/issuetype)
    // assigned below cannot be clobbered by caller-supplied values.
    const fields: Record<string, unknown> = { ...(params.customFields ?? {}) };
    fields.project = { key: params.projectKey };
    fields.summary = params.summary;
    fields.issuetype = { name: params.issueType || 'Story' };

    if (params.description) {
      fields.description = params.description;
    }
    if (params.priorityId) {
      fields.priority = { id: params.priorityId };
    } else if (params.priority) {
      fields.priority = { name: params.priority };
    }
    if (params.labels && params.labels.length > 0) {
      fields.labels = params.labels;
    }
    if (params.assignee) {
      fields.assignee = { id: params.assignee };
    }

    logDebugEvent('jira_client.create_issue.start', { projectKey: params.projectKey, summaryLength: params.summary.length });

    try {
      const response = await this.request(url, {
        method: 'POST',
        headers: {
          'Authorization': this.authHeader,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fields }),
      });

      if (!response.ok) {
        const body = await this.readErrorBody(response);
        logDebugEvent('jira_client.create_issue.error', { status: response.status, body: body.substring(0, 500) });
        return {
          error: true,
          status: response.status,
          message: `Jira API error ${response.status}: ${body.substring(0, 200)}`,
        };
      }

      const data = await response.json() as CreatedIssue;
      logDebugEvent('jira_client.create_issue.success', { issueKey: data.key });
      return data;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      logDebugEvent('jira_client.create_issue.exception', { error: msg });
      return {
        error: true,
        status: 0,
        message: `Network error: ${msg}`,
      };
    }
  }
}

// ────────────────────────────────────────────────────────────────
// Factory function
// ────────────────────────────────────────────────────────────────

/**
 * Create a JiraClient from config + environment variables.
 * Returns null if required env vars are missing.
 */
export function createJiraClient(config: JiraConfig): JiraClient | null {
  const baseUrl = getCredential(config, 'baseUrl');
  const email = getCredential(config, 'email');
  const apiToken = getCredential(config, 'apiToken');

  if (!baseUrl || !email || !apiToken) {
    const missing: string[] = [];
    if (!baseUrl) missing.push(config.baseUrlEnv);
    if (!email) missing.push(config.emailEnv);
    if (!apiToken) missing.push(config.apiTokenEnv);
    logDebugEvent('jira_client.create.missing_creds', { missingVars: missing });
    return null;
  }

  logDebugEvent('jira_client.create.success', { baseUrl: baseUrl.replace(/\/\/.*@/, '//***@') });
  return new JiraClient(baseUrl, email, apiToken, {
    profile: config.profile,
    timeoutMs: config.http?.timeoutMs,
    readRetries: config.http?.readRetries,
    metadataTtlSeconds: config.cache?.metadataTtlSeconds,
  });
}

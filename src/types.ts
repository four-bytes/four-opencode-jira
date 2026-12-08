// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

// ────────────────────────────────────────────────────────────────
// Jira Config Types
// ────────────────────────────────────────────────────────────────

export interface IssueKeyDetectionConfig {
  fromBranch: boolean;
  fromCwd: boolean;
  fromPrompt: boolean;
  regex: string;
}

export interface CommentsConfig {
  enabled: boolean;
  mode: 'always' | 'milestones' | 'manual';
  maxPerSession: number;
  dedupeWindowSeconds: number;
  template: 'markdown' | 'plain' | 'adf';
}

export interface TransitionsConfig {
  enabled: boolean;
  mapping: Record<string, string>;
}

export interface SprintConfig {
  boardId?: number;
}

/** How much of the Jira surface the client may touch. */
export type AccessProfile = 'read' | 'write' | 'diagnostic';

/** HTTP transport tuning. */
export interface HttpConfig {
  timeoutMs: number;
  readRetries: number;
}

/** Metadata caching tuning. */
export interface CacheConfig {
  metadataTtlSeconds: number;
}

export interface JiraConfig {
  enabled: boolean;
  projectKey: string;
  /** Issue type used by jira_create_issue when no explicit issueType is given. */
  defaultIssueType: string;
  /** Default Jira account id used by jira_create_issue when no assignee argument is given. */
  assigneeAccountId?: string;
  baseUrlEnv: string;
  emailEnv: string;
  apiTokenEnv: string;
  // Inline credentials (optional, takes priority over env vars)
  baseUrl?: string;
  email?: string;
  apiToken?: string;
  issueKeyDetection: IssueKeyDetectionConfig;
  comments: CommentsConfig;
  transitions: TransitionsConfig;
  /** Active access profile — `read`/`diagnostic` block every mutation. */
  profile?: AccessProfile;
  /** HTTP transport tuning (timeout, safe read retries). */
  http?: HttpConfig;
  /** Metadata cache tuning. */
  cache?: CacheConfig;
  /** Default Agile board used by the sprint tools. */
  sprint?: SprintConfig;
  /**
   * Legacy sprint configuration. Only `boardId` is read; the old
   * `currentSprint.id` field is obsolete.
   */
  workflow?: { currentSprint?: { boardId?: number; name?: string } };
}

export const DEFAULT_CONFIG: JiraConfig = {
  enabled: true,
  projectKey: 'SESSION',
  defaultIssueType: 'Story',
  baseUrlEnv: 'JIRA_BASE_URL',
  emailEnv: 'JIRA_EMAIL',
  apiTokenEnv: 'JIRA_API_TOKEN',
  issueKeyDetection: {
    fromBranch: true,
    fromCwd: true,
    fromPrompt: true,
    regex: '[A-Z][A-Z0-9]+-\\d+',
  },
  comments: {
    enabled: true,
    mode: 'milestones',
    maxPerSession: 3,
    dedupeWindowSeconds: 900,
    template: 'markdown',
  },
  transitions: {
    enabled: false,
    mapping: {
      work_started: 'In Progress',
      done: 'Done',
      blocked: 'Blocked',
    },
  },
  profile: 'write',
  http: {
    timeoutMs: 30000,
    readRetries: 2,
  },
  cache: {
    metadataTtlSeconds: 300,
  },
};

// ────────────────────────────────────────────────────────────────
// Jira API Types
// ────────────────────────────────────────────────────────────────

export interface JiraIssue {
  id: string;
  key: string;
  fields: {
    summary: string;
    status: { name: string; id: string };
    description?: string | object;
    assignee?: { displayName: string; emailAddress: string } | null;
    labels: string[];
  };
}

export interface CommentResult {
  id: string;
  body: unknown;
  created: string;
}

export interface Transition {
  id: string;
  name: string;
}

/**
 * Result of a JQL search via POST /rest/api/3/search/jql.
 *
 * The enhanced-search endpoint pages with an opaque cursor instead of
 * `startAt`, and returns no `total` — use the approximate-count endpoint
 * if a count is needed.
 */
export interface SearchResult {
  issues: JiraIssue[];
  nextPageToken?: string;
  isLast: boolean;
}

export interface CreatedIssue {
  id: string;
  key: string;
  self: string;
}

export interface CreateMetaIssueType {
  id: string;
  name: string;
  subtask?: boolean;
  [key: string]: unknown;
}

export interface CreateMetaField {
  required: boolean;
  fieldId: string;
  name: string;
  hasDefaultValue?: boolean;
  operations?: string[];
  schema?: {
    type?: string;
    system?: string;
    custom?: string;
    customId?: number;
    items?: string;
  };
  allowedValues?: Array<{ id?: string; value?: string; name?: string }>;
}

export interface CreateMetaIssueTypesResult {
  issueTypes: CreateMetaIssueType[];
  total?: number;
}

export interface CreateMetaFieldsResult {
  fields: CreateMetaField[];
  total?: number;
}

export interface JiraError {
  error: true;
  status: number;
  message: string;
}

// ────────────────────────────────────────────────────────────────
// Jira Agile (sprint) Types
// ────────────────────────────────────────────────────────────────

export interface Sprint {
  id: number;
  name: string;
  state: string;
  startDate?: string;
  endDate?: string;
  originBoardId?: number;
  goal?: string;
}

export interface SprintListResult {
  sprints: Sprint[];
}

export interface SprintAssignResult {
  sprintId: number;
  sprintName: string;
  accepted: string[];
  present: string[];
  missing: string[];
  verificationError?: string;
}

// ────────────────────────────────────────────────────────────────
// Issue Key Detection
// ────────────────────────────────────────────────────────────────

export interface IssueKeyResult {
  key: string | null;
  confidence: number;
  source: 'text' | 'branch' | 'cwd' | null;
}

// ────────────────────────────────────────────────────────────────
// Validation
// ────────────────────────────────────────────────────────────────

export interface ValidationField {
  status: 'ok' | 'missing' | 'error';
  message: string;
  detail?: string;
}

export interface ValidationReport {
  configExists: ValidationField;
  configValid: ValidationField;
  envVars: ValidationField;
  apiReachable: ValidationField;
  transitions: ValidationField;
  allOk: boolean;
}

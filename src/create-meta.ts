// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import type { CreateMetaField } from './types';

/** One allowed value for the system `priority` field on a create screen. */
export interface PriorityOption {
  id?: string;
  value: string;
}

/**
 * Extract the allowed priority values from a create-screen field list.
 *
 * The new per-issue-type createmeta endpoints expose `priority` as a regular
 * field with `allowedValues`. Entries without a value are dropped and values
 * are de-duplicated so the list can be shown to the caller as-is.
 */
export function priorityOptions(fields: CreateMetaField[]): PriorityOption[] {
  const field = fields.find(f => f.fieldId === 'priority');
  const allowed = field?.allowedValues ?? [];

  const seen = new Set<string>();
  const options: PriorityOption[] = [];
  for (const value of allowed) {
    const label = value.value ?? value.name;
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const option: PriorityOption = { value: label };
    if (value.id !== undefined) option.id = value.id;
    options.push(option);
  }
  return options;
}

/** Render priority values as a comma-separated list for messages. */
export function formatPriorityOptions(options: PriorityOption[]): string {
  return options.map(option => option.value).join(', ');
}

/** Case-insensitive exact match of a requested priority against the options. */
export function matchPriority(options: PriorityOption[], requested: string): PriorityOption | undefined {
  const needle = requested.trim().toLowerCase();
  return options.find(option => option.value.toLowerCase() === needle);
}

// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2025-2026 Four Bytes

import { createThrottle } from '@four-bytes/opencode-plugin-lib';
import { logDebugEvent } from './debug-logger';

// ────────────────────────────────────────────────────────────────
// RateLimiter — in-memory per-session rate limiter
// ────────────────────────────────────────────────────────────────

/**
 * Per-session rate limiter backed by the shared keyed throttle.
 * Limits and windows are evaluated per call, so config changes apply
 * without rebuilding the limiter.
 */
export class RateLimiter {
  private throttle = createThrottle();

  /**
   * Check whether an action is allowed for a given session.
   *
   * @param sessionId     - Unique session identifier
   * @param limit         - Maximum allowed actions within the window
   * @param windowSeconds - Time window in seconds
   * @returns true if the action is allowed, false if rate-limited
   */
  canComment(sessionId: string, limit: number, windowSeconds: number): boolean {
    const windowMs = windowSeconds * 1000;
    const allowed = this.throttle.allow(sessionId, { limit, windowMs });
    const current = this.throttle.count(sessionId, windowMs);

    if (!allowed) {
      logDebugEvent('rate_limiter.blocked', {
        sessionId: sessionId.substring(0, 8),
        current,
        limit,
        windowSeconds,
      });
      return false;
    }

    logDebugEvent('rate_limiter.allowed', {
      sessionId: sessionId.substring(0, 8),
      current,
      limit,
    });
    return true;
  }

  /**
   * Reset a specific session's tracking.
   */
  reset(sessionId: string): void {
    this.throttle.reset(sessionId);
    logDebugEvent('rate_limiter.reset', { sessionId: sessionId.substring(0, 8) });
  }

  /**
   * Get current count for a session (without recording anything).
   */
  getCount(sessionId: string, windowSeconds: number): number {
    return this.throttle.count(sessionId, windowSeconds * 1000);
  }
}

/**
 * Default singleton instance for plugin-wide use.
 */
export const defaultRateLimiter = new RateLimiter();

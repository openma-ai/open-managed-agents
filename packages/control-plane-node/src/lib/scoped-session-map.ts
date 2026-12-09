export interface ScopedSessionKey {
  workspaceId: string;
  sessionId: string;
}

/** Tenant-safe process-local ownership without delimiter-based composite keys. */
export class ScopedSessionMap<Value> {
  private readonly workspaces = new Map<string, Map<string, Value>>();

  has(input: ScopedSessionKey): boolean {
    return this.workspaces.get(input.workspaceId)?.has(input.sessionId) === true;
  }

  get(input: ScopedSessionKey): Value | undefined {
    return this.workspaces.get(input.workspaceId)?.get(input.sessionId);
  }

  set(input: ScopedSessionKey, value: Value): this {
    let sessions = this.workspaces.get(input.workspaceId);
    if (sessions === undefined) {
      sessions = new Map();
      this.workspaces.set(input.workspaceId, sessions);
    }
    sessions.set(input.sessionId, value);
    return this;
  }

  delete(input: ScopedSessionKey): boolean {
    const sessions = this.workspaces.get(input.workspaceId);
    if (sessions === undefined) return false;
    const deleted = sessions.delete(input.sessionId);
    if (sessions.size === 0) this.workspaces.delete(input.workspaceId);
    return deleted;
  }

  *entries(): IterableIterator<[ScopedSessionKey, Value]> {
    for (const [workspaceId, sessions] of this.workspaces) {
      for (const [sessionId, value] of sessions) {
        yield [{ workspaceId, sessionId }, value];
      }
    }
  }

  get size(): number {
    let total = 0;
    for (const sessions of this.workspaces.values()) total += sessions.size;
    return total;
  }
}

/**
 * Per-(workspaceId, sessionId, attemptId) state map.
 * Prevents a stale attempt from clearing or overwriting a newer attempt's
 * entry, and supports O(1) per-attempt deletion plus owner reconciliation.
 */
export class AttemptScopedSessionMap<Value> {
  private readonly sessions = new ScopedSessionMap<Map<string, Value>>();

  has(scope: ScopedSessionKey, attemptId: string): boolean {
    return this.sessions.get(scope)?.has(attemptId) === true;
  }

  get(scope: ScopedSessionKey, attemptId: string): Value | undefined {
    return this.sessions.get(scope)?.get(attemptId);
  }

  /** Latest entry registered for `scope` (insertion order), or undefined. */
  latest(scope: ScopedSessionKey): Value | undefined {
    const attempts = this.sessions.get(scope);
    if (attempts === undefined || attempts.size === 0) return undefined;
    let last: Value | undefined;
    for (const value of attempts.values()) last = value;
    return last;
  }

  /** All entries currently held for `scope`. */
  forSession(scope: ScopedSessionKey): ReadonlyMap<string, Value> | undefined {
    return this.sessions.get(scope);
  }

  set(scope: ScopedSessionKey, attemptId: string, value: Value): this {
    let attempts = this.sessions.get(scope);
    if (attempts === undefined) {
      attempts = new Map();
      this.sessions.set(scope, attempts);
    }
    attempts.delete(attemptId);
    attempts.set(attemptId, value);
    return this;
  }

  delete(scope: ScopedSessionKey, attemptId: string): boolean {
    const attempts = this.sessions.get(scope);
    if (attempts === undefined) return false;
    const deleted = attempts.delete(attemptId);
    if (attempts.size === 0) this.sessions.delete(scope);
    return deleted;
  }

  deleteIf(scope: ScopedSessionKey, attemptId: string, expected: Value): boolean {
    const attempts = this.sessions.get(scope);
    if (attempts === undefined || attempts.get(attemptId) !== expected) return false;
    attempts.delete(attemptId);
    if (attempts.size === 0) this.sessions.delete(scope);
    return true;
  }

  deleteSession(scope: ScopedSessionKey): boolean {
    return this.sessions.delete(scope);
  }

  *entries(): IterableIterator<[ScopedSessionKey & { attemptId: string }, Value]> {
    for (const [scope, attempts] of this.sessions.entries()) {
      for (const [attemptId, value] of attempts.entries()) {
        yield [{ ...scope, attemptId }, value];
      }
    }
  }

  get size(): number {
    let total = 0;
    for (const [, attempts] of this.sessions.entries()) total += attempts.size;
    return total;
  }
}

// One current token per execution attempt. Harness and every repeated delivery
// to one sandbox share it. A different sandbox rotates through the authority's
// atomic replacement write; no plaintext is persisted and no old hash survives.
// The per-attempt public egress CA certificate PEM (#590) rides in the same
// slot so harness channels and egress relay share one issuance.
import type { SessionExecutionAttemptRef } from "@open-managed-agents/session-runtime/execution-lease";
import type { IssuedSandboxCredential } from "./sandbox-token-authority";

export interface AttemptSandboxTokens {
  token(attempt: SessionExecutionAttemptRef, issue: () => Promise<string>): Promise<string>;
  /** sandbox identifies a physical incarnation, not a relay process or policy. */
  relayDelivery(attempt: SessionExecutionAttemptRef, issue: () => Promise<string>, sandbox?: object | string): Promise<string>;
  credential(attempt: SessionExecutionAttemptRef, issue: () => Promise<IssuedSandboxCredential>): Promise<IssuedSandboxCredential>;
  relayCredential(attempt: SessionExecutionAttemptRef, issue: () => Promise<IssuedSandboxCredential>, sandbox?: object | string): Promise<IssuedSandboxCredential>;
}
interface Held { attempt: string; credential: Promise<IssuedSandboxCredential>; sandbox?: object | string }
export function attemptSandboxTokens(): AttemptSandboxTokens {
  const held = new Map<string, Held>();
  const sessionKey = (a: SessionExecutionAttemptRef) => JSON.stringify([a.workspaceId, a.sessionId]);
  const attemptKey = (a: SessionExecutionAttemptRef) => JSON.stringify([a.executionId, a.attemptId, a.ownerId, a.generation]);
  const current = (a: SessionExecutionAttemptRef) => {
    const entry = held.get(sessionKey(a));
    return entry?.attempt === attemptKey(a) ? entry : undefined;
  };
  const hold = (a: SessionExecutionAttemptRef, issue: () => Promise<IssuedSandboxCredential>, sandbox?: object | string) => {
    const session = sessionKey(a);
    const previous = current(a);
    // Serialize rotations: a slow earlier issue must never commit after the
    // newest incarnation and revoke the token we just handed it.
    const credential = previous === undefined ? issue() : previous.credential.catch(() => undefined).then(issue);
    const entry: Held = { attempt: attemptKey(a), credential, sandbox };
    held.set(session, entry);
    credential.catch(() => { if (held.get(session) === entry) held.delete(session); });
    return credential;
  };
  const relayCredential = (a: SessionExecutionAttemptRef, issue: () => Promise<IssuedSandboxCredential>, sandbox?: object | string) => {
    const entry = current(a);
    if (entry === undefined) return hold(a, issue, sandbox);
    if (entry.sandbox === undefined) { entry.sandbox = sandbox; return entry.credential; }
    return sandbox === undefined || entry.sandbox === sandbox ? entry.credential : hold(a, issue, sandbox);
  };
  const asCredential = (issue: () => Promise<string>) => async (): Promise<IssuedSandboxCredential> => ({
    token: await issue(),
    egressCaCertPem: null,
  });
  return {
    token: (a, issue) => (current(a)?.credential ?? hold(a, asCredential(issue))).then((c) => c.token),
    relayDelivery: (a, issue, sandbox) => relayCredential(a, asCredential(issue), sandbox).then((c) => c.token),
    credential: (a, issue) => current(a)?.credential ?? hold(a, issue),
    relayCredential,
  };
}

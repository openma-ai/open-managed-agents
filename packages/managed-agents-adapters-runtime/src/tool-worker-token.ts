import type { Session } from "@open-managed-agents/managed-agents-application";

export const TOOL_WORKER_TOKEN_PREFIX = "oma_tw_v1.";
export const TOOL_WORKER_TOKEN_PURPOSE = "managed.tool-worker.session-token";
const DEFAULT_TOOL_WORKER_TOKEN_TTL_MS = 30 * 60 * 1000;
const CLOCK_SKEW_TOLERANCE_MS = 60 * 1000;

export interface ToolWorkerSessionTokenCrypto {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

export interface ToolWorkerSessionTokenClaims {
  v: 1;
  workspaceId: string;
  sessionId: Session["id"];
  workerId: string;
  doNameKind: "scoped" | "legacy";
  issuedAt: string;
  expiresAt: string;
}

export type AuthenticateToolWorkerSessionResult =
  | { type: "accepted"; claims: ToolWorkerSessionTokenClaims }
  | { type: "rejected"; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Issue a short-lived AES-GCM sealed bearer scoped to one session's pull-worker routes. */
export async function issueToolWorkerSessionToken(input: {
  crypto: ToolWorkerSessionTokenCrypto;
  workspaceId: string;
  sessionId: Session["id"];
  workerId: string;
  doNameKind: "scoped" | "legacy";
  now?: () => Date;
  ttlMs?: number;
}): Promise<string> {
  if (!isNonEmptyString(input.workspaceId) || !isNonEmptyString(input.sessionId) || !isNonEmptyString(input.workerId)) {
    throw new Error("Tool worker token requires non-empty workspaceId, sessionId, and workerId");
  }
  const ttlMs = input.ttlMs ?? DEFAULT_TOOL_WORKER_TOKEN_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("ttlMs must be a positive integer");
  }
  const now = (input.now ?? (() => new Date()))();
  const claims: ToolWorkerSessionTokenClaims = {
    v: 1,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    workerId: input.workerId,
    doNameKind: input.doNameKind,
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
  };
  const sealed = await input.crypto.encrypt(JSON.stringify(claims));
  return `${TOOL_WORKER_TOKEN_PREFIX}${sealed}`;
}

/** Authenticate an `oma_tw_v1.` bearer and enforce exact session binding and expiry. */
export async function authenticateToolWorkerSessionBearer(input: {
  token: string;
  sessionId: Session["id"];
  crypto: ToolWorkerSessionTokenCrypto;
  now?: () => Date;
}): Promise<AuthenticateToolWorkerSessionResult> {
  if (!isNonEmptyString(input.token) || !input.token.startsWith(TOOL_WORKER_TOKEN_PREFIX)) {
    return { type: "rejected", reason: "Invalid tool worker token prefix" };
  }
  if (!isNonEmptyString(input.sessionId)) {
    return { type: "rejected", reason: "Session ID is required" };
  }
  const ciphertext = input.token.slice(TOOL_WORKER_TOKEN_PREFIX.length);
  if (ciphertext.length === 0) {
    return { type: "rejected", reason: "Empty sealed tool worker token" };
  }
  let parsed: unknown;
  try {
    const plaintext = await input.crypto.decrypt(ciphertext);
    parsed = JSON.parse(plaintext);
  } catch {
    return { type: "rejected", reason: "Invalid or tampered tool worker token" };
  }
  if (
    !isRecord(parsed)
    || parsed.v !== 1
    || !isNonEmptyString(parsed.workspaceId)
    || !isNonEmptyString(parsed.sessionId)
    || !isNonEmptyString(parsed.workerId)
    || (parsed.doNameKind !== "scoped" && parsed.doNameKind !== "legacy")
    || !isNonEmptyString(parsed.issuedAt)
    || !isNonEmptyString(parsed.expiresAt)
  ) {
    return { type: "rejected", reason: "Malformed tool worker token claims" };
  }
  if (parsed.sessionId !== input.sessionId) {
    return { type: "rejected", reason: "Tool worker token session mismatch" };
  }
  const issuedMs = Date.parse(parsed.issuedAt);
  const expiresMs = Date.parse(parsed.expiresAt);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
    return { type: "rejected", reason: "Invalid tool worker token timestamps" };
  }
  const nowMs = (input.now ?? (() => new Date()))().getTime();
  if (expiresMs <= nowMs) {
    return { type: "rejected", reason: "Tool worker token expired" };
  }
  if (issuedMs > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
    return { type: "rejected", reason: "Tool worker token issued in the future" };
  }
  return {
    type: "accepted",
    claims: {
      v: 1,
      workspaceId: parsed.workspaceId,
      sessionId: parsed.sessionId,
      workerId: parsed.workerId,
      doNameKind: parsed.doNameKind,
      issuedAt: parsed.issuedAt,
      expiresAt: parsed.expiresAt,
    },
  };
}

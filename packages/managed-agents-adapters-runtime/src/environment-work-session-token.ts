import {
  ENVIRONMENT_WORK_TOKEN_LENGTH,
  ENVIRONMENT_WORK_TOKEN_PREFIX,
  SEALED_ENVIRONMENT_WORK_TOKEN_PREFIX,
  constantTimeEqualHex,
  environmentWorkSecretMatchesToken,
  generateOpaqueEnvironmentWorkToken,
  isEnvironmentWorkTokenShaped,
  isOpaqueEnvironmentWorkToken,
  isSealedEnvironmentWorkToken,
  opaqueEnvironmentWorkTokenRandomPart,
  opaqueEnvironmentWorkTokenSha256,
  type ResolvedEnvironmentWorkSessionResources,
  type ResolvedEnvironmentWorkTokenRecord,
} from "@open-managed-agents/domain/environment-work";
import type {
  EnvironmentWorkSessionCredentialIssuerPort,
  IssueEnvironmentWorkSessionCredential,
  IssueEnvironmentWorkSessionCredentialResult,
  WorkFinalizationClaim,
  WorkInputClaim,
} from "@open-managed-agents/managed-agents-application";

export {
  ENVIRONMENT_WORK_TOKEN_LENGTH,
  ENVIRONMENT_WORK_TOKEN_PREFIX,
  SEALED_ENVIRONMENT_WORK_TOKEN_PREFIX,
  environmentWorkSecretMatchesToken,
  generateOpaqueEnvironmentWorkToken,
  isEnvironmentWorkTokenShaped,
  isOpaqueEnvironmentWorkToken,
  isSealedEnvironmentWorkToken,
  opaqueEnvironmentWorkTokenRandomPart,
  opaqueEnvironmentWorkTokenSha256,
  type ResolvedEnvironmentWorkSessionResources,
  type ResolvedEnvironmentWorkTokenRecord,
};

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * Default TTL for the positive-only in-process LRU cache of resolved opaque
 * Environment Work tokens (#561).
 *
 * Revocation latency semantics:
 * - Mutations observed by the same process/isolate (generation change, claim
 *   reclaim, Work stop, Session archive/delete, resource attach/detach)
 *   invalidate the local cache immediately.
 * - Mutations executed on another process/isolate take effect within at most
 *   this TTL (30 s by default), and never outlive the token's own `expiresAt`
 *   or the cached claim's `heartbeatTtlSeconds` lease window.
 * - Mid-session resource attaches work immediately even across processes: a
 *   resource-route miss against a cached record re-reads the authoritative row.
 * - Work control (`/ack`, `/heartbeat`, `/stop`), finalization, input feed,
 *   and startup-failure fences always bypass the cache and read live SQL.
 */
export const DEFAULT_ENVIRONMENT_WORK_TOKEN_CACHE_TTL_MS = 30_000;
export const DEFAULT_ENVIRONMENT_WORK_TOKEN_CACHE_MAX_ENTRIES = 4_096;

export interface EnvironmentWorkSessionTokenCrypto {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

export interface EnvironmentWorkSessionTokenIssuerDependencies {
  now(): Date;
  ttlMs?: number;
  apiBaseUrl?: string;
  generateToken?: () => string;
}

/**
 * Authoritative opaque handle issuer for Environment Work `sessions_token`
 * (#561). Issues constant-length (63-char <= 64-char) `sk-ant-req-v2_` handles
 * containing no Session resource snapshots. Only the SHA-256 digest is stored
 * in the database; `bindToClaim` rotates the opaque handle on every claim
 * generation without sealing or re-sealing ciphertext.
 */
export class EnvironmentWorkSessionTokenIssuer
  implements EnvironmentWorkSessionCredentialIssuerPort
{
  readonly #ttlMs: number;
  readonly #generateToken: () => string;

  constructor(
    private readonly dependencies: EnvironmentWorkSessionTokenIssuerDependencies,
  ) {
    this.#ttlMs = dependencies.ttlMs ?? DEFAULT_TTL_MS;
    if (!Number.isSafeInteger(this.#ttlMs) || this.#ttlMs <= 0) {
      throw new Error("Environment Work Session credential ttlMs must be a positive integer");
    }
    this.#generateToken = dependencies.generateToken ?? generateOpaqueEnvironmentWorkToken;
  }

  async issue(
    _input: IssueEnvironmentWorkSessionCredential,
  ): Promise<IssueEnvironmentWorkSessionCredentialResult> {
    const token = this.#generateToken();
    const tokenHash = await opaqueEnvironmentWorkTokenSha256(token);
    if (tokenHash === null) {
      return { type: "rejected", message: "Generated opaque Session credential is malformed" };
    }
    const issuedAt = this.dependencies.now();
    const tokenExpiresAt = new Date(issuedAt.getTime() + this.#ttlMs).toISOString();
    return {
      type: "issued",
      secret: {
        sessionsToken: token,
        tokenHash,
        tokenExpiresAt,
        ...(this.dependencies.apiBaseUrl !== undefined && {
          apiBaseUrl: this.dependencies.apiBaseUrl,
        }),
      },
    };
  }

  async bindToClaim(input: {
    secret: { sessionsToken: string; apiBaseUrl?: string };
    claimedAt: string;
    generation: number;
  }) {
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
      throw new Error("Environment Work claim generation must be a positive integer");
    }
    if (!Number.isFinite(Date.parse(input.claimedAt))) {
      throw new Error("Environment Work claim timestamp is invalid");
    }
    const token = this.#generateToken();
    const tokenHash = await opaqueEnvironmentWorkTokenSha256(token);
    if (tokenHash === null) {
      throw new Error("Generated opaque Session credential is malformed");
    }
    const issuedAt = this.dependencies.now();
    const tokenExpiresAt = new Date(issuedAt.getTime() + this.#ttlMs).toISOString();
    const apiBaseUrl = input.secret.apiBaseUrl ?? this.dependencies.apiBaseUrl;
    return {
      secret: {
        sessionsToken: token,
        tokenHash,
        tokenExpiresAt,
        claimGeneration: input.generation,
        ...(apiBaseUrl !== undefined && { apiBaseUrl }),
      },
    };
  }
}

export interface EnvironmentWorkTokenCacheOptions {
  /** Positive entry TTL in ms (default 30_000). */
  ttlMs?: number;
  /** Maximum cached token hashes before LRU eviction (default 4_096). */
  maxEntries?: number;
}

interface CacheEntry {
  record: ResolvedEnvironmentWorkTokenRecord;
  expiresAtMs: number;
  sessionKey: string;
  workKey: string;
}

/**
 * Positive-only in-process LRU cache keyed by opaque token SHA-256 hash.
 * Caches only live, post-ACK (`starting` / `active`), non-archived Work token
 * resolutions so repeated hot-path requests hit the database at most once per
 * token per TTL. Negative/rejected decisions are never cached.
 */
export class EnvironmentWorkTokenCache {
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, CacheEntry>();
  readonly #bySession = new Map<string, Set<string>>();
  readonly #byWork = new Map<string, Set<string>>();

  constructor(options: EnvironmentWorkTokenCacheOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_ENVIRONMENT_WORK_TOKEN_CACHE_TTL_MS;
    this.#maxEntries = options.maxEntries ?? DEFAULT_ENVIRONMENT_WORK_TOKEN_CACHE_MAX_ENTRIES;
    if (!Number.isSafeInteger(this.#ttlMs) || this.#ttlMs <= 0) {
      throw new Error("EnvironmentWorkTokenCache ttlMs must be a positive integer");
    }
    if (!Number.isSafeInteger(this.#maxEntries) || this.#maxEntries <= 0) {
      throw new Error("EnvironmentWorkTokenCache maxEntries must be a positive integer");
    }
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(tokenHash: string, nowMs: number): ResolvedEnvironmentWorkTokenRecord | null {
    const entry = this.#entries.get(tokenHash);
    if (entry === undefined) return null;
    if (nowMs >= entry.expiresAtMs) {
      this.invalidateTokenHash(tokenHash);
      return null;
    }
    // Promote to MRU.
    this.#entries.delete(tokenHash);
    this.#entries.set(tokenHash, entry);
    return entry.record;
  }

  set(record: ResolvedEnvironmentWorkTokenRecord, nowMs: number): void {
    if (
      (record.state !== "starting" && record.state !== "active")
      || record.session.archivedAt !== null
      || record.claim === null
    ) {
      return;
    }
    const tokenExpiresAtMs = Date.parse(record.expiresAt);
    const claimedAtMs = Date.parse(record.claim.claimedAt);
    const leaseExpiresAtMs = claimedAtMs + record.heartbeatTtlSeconds * 1_000;
    const expiresAtMs = Math.min(nowMs + this.#ttlMs, tokenExpiresAtMs, leaseExpiresAtMs);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return;

    if (this.#entries.has(record.tokenHash)) {
      this.invalidateTokenHash(record.tokenHash);
    }
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.invalidateTokenHash(oldest);
    }

    const sessionKey = `${record.workspaceId}\0${record.sessionId}`;
    const workKey = `${record.workspaceId}\0${record.workId}`;
    this.#entries.set(record.tokenHash, {
      record,
      expiresAtMs,
      sessionKey,
      workKey,
    });
    let sessionHashes = this.#bySession.get(sessionKey);
    if (sessionHashes === undefined) {
      sessionHashes = new Set();
      this.#bySession.set(sessionKey, sessionHashes);
    }
    sessionHashes.add(record.tokenHash);
    let workHashes = this.#byWork.get(workKey);
    if (workHashes === undefined) {
      workHashes = new Set();
      this.#byWork.set(workKey, workHashes);
    }
    workHashes.add(record.tokenHash);
  }

  invalidateTokenHash(tokenHash: string): void {
    const entry = this.#entries.get(tokenHash);
    if (entry === undefined) return;
    this.#entries.delete(tokenHash);
    const sessionHashes = this.#bySession.get(entry.sessionKey);
    if (sessionHashes !== undefined) {
      sessionHashes.delete(tokenHash);
      if (sessionHashes.size === 0) this.#bySession.delete(entry.sessionKey);
    }
    const workHashes = this.#byWork.get(entry.workKey);
    if (workHashes !== undefined) {
      workHashes.delete(tokenHash);
      if (workHashes.size === 0) this.#byWork.delete(entry.workKey);
    }
  }

  invalidateWork(workspaceId: string, workId: string): void {
    const hashes = this.#byWork.get(`${workspaceId}\0${workId}`);
    if (hashes === undefined) return;
    for (const hash of [...hashes]) {
      this.invalidateTokenHash(hash);
    }
  }

  invalidateSession(workspaceId: string, sessionId: string): void {
    const hashes = this.#bySession.get(`${workspaceId}\0${sessionId}`);
    if (hashes === undefined) return;
    for (const hash of [...hashes]) {
      this.invalidateTokenHash(hash);
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#bySession.clear();
    this.#byWork.clear();
  }
}

export interface SealedEnvironmentWorkSessionCredentialIssuerDependencies {
  crypto: EnvironmentWorkSessionTokenCrypto;
  now(): Date;
  ttlMs?: number;
  apiBaseUrl?: string;
}

interface EnvironmentWorkSessionTokenClaims {
  version: 1;
  workspaceId: string;
  environmentId: string;
  sessionId: string;
  workId: string;
  issuedAt: string;
  expiresAt: string;
  claimedAt: string | null;
  generation: number | null;
  skills: Array<{ skillId: string; version: string }>;
  files: Array<{ fileId: string }>;
  memoryStores: Array<{
    memoryStoreId: string;
    access: "read_only" | "read_write";
  }>;
}

/**
 * @deprecated Legacy v1 sealed AES-GCM issuer kept only for v1 backward-
 * compatibility verification tests. Production code must use
 * {@link EnvironmentWorkSessionTokenIssuer} (#561).
 */
export class SealedEnvironmentWorkSessionCredentialIssuer
  implements EnvironmentWorkSessionCredentialIssuerPort
{
  readonly #ttlMs: number;

  constructor(
    private readonly dependencies: SealedEnvironmentWorkSessionCredentialIssuerDependencies,
  ) {
    this.#ttlMs = dependencies.ttlMs ?? DEFAULT_TTL_MS;
    if (!Number.isSafeInteger(this.#ttlMs) || this.#ttlMs <= 0) {
      throw new Error("Environment Work Session credential ttlMs must be a positive integer");
    }
  }

  async issue(
    input: IssueEnvironmentWorkSessionCredential,
  ): Promise<IssueEnvironmentWorkSessionCredentialResult> {
    const issuedAt = this.dependencies.now();
    const claims: EnvironmentWorkSessionTokenClaims = {
      version: 1,
      workspaceId: input.workspaceId,
      environmentId: input.environment.id,
      sessionId: input.session.id,
      workId: input.workId,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + this.#ttlMs).toISOString(),
      claimedAt: null,
      generation: null,
      skills: input.session.agent.skills.map((skill) => ({
        skillId: skill.skillId,
        version: skill.version,
      })),
      files: input.session.resources
        .filter((resource) => resource.type === "file")
        .map((resource) => ({ fileId: resource.fileId })),
      memoryStores: input.session.resources
        .filter((resource) => resource.type === "memory_store")
        .map((resource) => ({
          memoryStoreId: resource.memoryStoreId,
          access: resource.access === "read_only" ? "read_only" : "read_write",
        })),
    };
    const ciphertext = await this.dependencies.crypto.encrypt(JSON.stringify(claims));
    if (ciphertext.length === 0) {
      return { type: "rejected", message: "Session credential ciphertext is empty" };
    }
    return {
      type: "issued",
      secret: {
        sessionsToken: `${SEALED_ENVIRONMENT_WORK_TOKEN_PREFIX}${ciphertext}`,
        ...(this.dependencies.apiBaseUrl !== undefined && {
          apiBaseUrl: this.dependencies.apiBaseUrl,
        }),
      },
    };
  }

  async bindToClaim(input: {
    secret: { sessionsToken: string; apiBaseUrl?: string };
    claimedAt: string;
    generation: number;
  }) {
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
      throw new Error("Environment Work claim generation must be a positive integer");
    }
    if (!input.secret.sessionsToken.startsWith(SEALED_ENVIRONMENT_WORK_TOKEN_PREFIX)) {
      throw new Error("Environment Work Session credential is not sealed");
    }
    const plaintext = await this.dependencies.crypto.decrypt(
      input.secret.sessionsToken.slice(SEALED_ENVIRONMENT_WORK_TOKEN_PREFIX.length),
    );
    const current = parseClaims(JSON.parse(plaintext));
    if (current === null) {
      throw new Error("Environment Work Session credential is invalid");
    }
    const claimedAt = Date.parse(input.claimedAt);
    if (!Number.isFinite(claimedAt)) {
      throw new Error("Environment Work claim timestamp is invalid");
    }
    const issuedAt = this.dependencies.now();
    const next: EnvironmentWorkSessionTokenClaims = {
      ...current,
      claimedAt: new Date(claimedAt).toISOString(),
      generation: input.generation,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + this.#ttlMs).toISOString(),
    };
    const ciphertext = await this.dependencies.crypto.encrypt(JSON.stringify(next));
    if (ciphertext.length === 0) {
      throw new Error("Environment Work Session credential ciphertext is empty");
    }
    return {
      secret: {
        ...input.secret,
        sessionsToken: `${SEALED_ENVIRONMENT_WORK_TOKEN_PREFIX}${ciphertext}`,
      },
    };
  }
}

export interface AuthenticateEnvironmentWorkSessionBearerInput {
  token: string;
  method: string;
  path: string;
  /** Optional legacy AES-GCM cipher for accepting `sk-ant-req-v1.` tokens until expiry. */
  crypto?: EnvironmentWorkSessionTokenCrypto | null;
  /** Authoritative SHA-256 lookup for opaque `sk-ant-req-v2_` handles. */
  resolveByTokenHash?: (tokenHash: string) => Promise<ResolvedEnvironmentWorkTokenRecord | null>;
  /** Positive-only in-process LRU cache for hot-path opaque verification. */
  cache?: EnvironmentWorkTokenCache;
  now(): Date;
  isCurrent?(claim: EnvironmentWorkSessionClaim): Promise<boolean>;
}

export interface EnvironmentWorkSessionClaim {
  workspaceId: string;
  environmentId: string;
  sessionId: string;
  workId: string;
  claimedAt: string;
  generation: number;
  token: string;
  method: string;
  path: string;
}

export interface EnvironmentWorkSessionBearerResolution {
  workspaceId: string;
  environmentId: string;
  sessionId: string;
  workId: string;
  claimedAt: string;
  generation: number;
}

function isStringRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseClaims(value: unknown): EnvironmentWorkSessionTokenClaims | null {
  if (!isStringRecord(value) || value.version !== 1) return null;
  for (const field of [
    "workspaceId",
    "environmentId",
    "sessionId",
    "workId",
    "issuedAt",
    "expiresAt",
  ] as const) {
    if (typeof value[field] !== "string" || value[field].length === 0) return null;
  }
  if (
    (value.claimedAt !== undefined
      && value.claimedAt !== null
      && typeof value.claimedAt !== "string")
    || !Array.isArray(value.skills)
    || (value.files !== undefined && !Array.isArray(value.files))
    || !Array.isArray(value.memoryStores)
  ) return null;
  if (
    value.generation !== undefined
    && value.generation !== null
    && (!Number.isSafeInteger(value.generation) || Number(value.generation) < 1)
  ) return null;
  const skills: EnvironmentWorkSessionTokenClaims["skills"] = [];
  for (const skill of value.skills) {
    if (
      !isStringRecord(skill)
      || typeof skill.skillId !== "string"
      || typeof skill.version !== "string"
    ) return null;
    skills.push({ skillId: skill.skillId, version: skill.version });
  }
  const memoryStores: EnvironmentWorkSessionTokenClaims["memoryStores"] = [];
  const files: EnvironmentWorkSessionTokenClaims["files"] = [];
  for (const file of value.files ?? []) {
    if (
      !isStringRecord(file)
      || typeof file.fileId !== "string"
      || file.fileId.length === 0
    ) return null;
    files.push({ fileId: file.fileId });
  }
  for (const store of value.memoryStores) {
    if (
      !isStringRecord(store)
      || typeof store.memoryStoreId !== "string"
      || (store.access !== "read_only" && store.access !== "read_write")
    ) return null;
    memoryStores.push({ memoryStoreId: store.memoryStoreId, access: store.access });
  }
  return {
    version: 1,
    workspaceId: value.workspaceId as string,
    environmentId: value.environmentId as string,
    sessionId: value.sessionId as string,
    workId: value.workId as string,
    issuedAt: value.issuedAt as string,
    expiresAt: value.expiresAt as string,
    claimedAt: (value.claimedAt ?? null) as string | null,
    generation: (value.generation ?? null) as number | null,
    skills,
    files,
    memoryStores,
  };
}

interface AuthorizationScope {
  environmentId: string;
  sessionId: string;
  workId: string;
  skills: ReadonlyArray<{ skillId: string; version: string }>;
  files: ReadonlyArray<{ fileId: string }>;
  memoryStores: ReadonlyArray<{
    memoryStoreId: string;
    access: "read_only" | "read_write";
  }>;
}

function decodeSegments(path: string): string[] {
  return path.split("/").filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return "";
    }
  });
}

function isResourceRoutePath(path: string): boolean {
  const parts = decodeSegments(path);
  return parts[0] === "v1" && (parts[1] === "skills" || parts[1] === "files" || parts[1] === "memory_stores");
}

function isAnyWorkControlPath(path: string): boolean {
  const parts = decodeSegments(path);
  return parts.length === 6
    && parts[0] === "v1"
    && parts[1] === "environments"
    && parts[3] === "work"
    && (parts[5] === "ack" || parts[5] === "heartbeat" || parts[5] === "stop");
}

function isExactWorkControlPath(environmentId: string, workId: string, path: string): boolean {
  return path.startsWith(
    `/v1/environments/${encodeURIComponent(environmentId)}/work/${encodeURIComponent(workId)}/`,
  );
}

function isExactWorkAckPath(environmentId: string, workId: string, method: string, path: string): boolean {
  return method.toUpperCase() === "POST"
    && path === `/v1/environments/${encodeURIComponent(environmentId)}/work/${encodeURIComponent(workId)}/ack`;
}

function authorized(scope: AuthorizationScope, method: string, path: string): boolean {
  const parts = decodeSegments(path);
  const verb = method.toUpperCase();
  if (
    parts.length === 6
    && parts[0] === "v1"
    && parts[1] === "environments"
    && parts[2] === scope.environmentId
    && parts[3] === "work"
    && parts[4] === scope.workId
    && (parts[5] === "ack" || parts[5] === "heartbeat" || parts[5] === "stop")
  ) return verb === "POST";

  if (
    parts[0] === "v1"
    && parts[1] === "sessions"
    && parts[2] === scope.sessionId
  ) {
    if (parts.length === 3) return verb === "GET";
    if (parts.length === 4 && parts[3] === "events") {
      return verb === "GET" || verb === "POST";
    }
    if (parts.length === 5 && parts[3] === "events" && parts[4] === "stream") {
      return verb === "GET";
    }
    return false;
  }

  // OpenMA's whole-brain harness publishes runtime-produced events through a
  // private ingress rather than the official Session input endpoint. Keep it
  // exact and write-only: the public /v1/sessions shape stays Anthropic-
  // compatible, while the per-claim fence prevents a replaced sandbox from
  // mutating the canonical event log.
  if (
    parts.length === 5
    && parts[0] === "v1"
    && parts[1] === "oma"
    && parts[2] === "sessions"
    && parts[3] === scope.sessionId
    && (parts[4] === "runtime-events" || parts[4] === "startup-boundary" || parts[4] === "startup-failed"
      // Private Work input feed (#545). Holder comes from trusted claim state
      // and SQL re-checks the whole fence inside the consumption transaction.
      || parts[4] === "inputs-read" || parts[4] === "inputs-consume"
      || ["work-bootstrap", "work-recovery", "work-checkpoint", "work-finalize", "work-publish", "work-failed"].includes(parts[4] ?? ""))
  ) return verb === "POST";

  // Model and MCP gateways require oma_sbx_; the Work bearer is protocol-only.

  if (parts[0] === "v1" && parts[1] === "skills" && verb === "GET") {
    const skill = scope.skills.find((candidate) => candidate.skillId === parts[2]);
    if (skill === undefined) return false;
    if (parts.length === 3) return true;
    if (parts.length === 4 && parts[3] === "versions") return true;
    if (
      (parts.length === 5 || (parts.length === 6 && parts[5] === "content"))
      && parts[3] === "versions"
      && (
        parts[4] === skill.version
        || (skill.version === "latest" && /^\d+$/u.test(parts[4] ?? ""))
      )
    ) return true;
    return false;
  }

  if (
    parts[0] === "v1"
    && parts[1] === "files"
    && verb === "GET"
    && scope.files.some((candidate) => candidate.fileId === parts[2])
    && (parts.length === 3 || (parts.length === 4 && parts[3] === "content"))
  ) return true;

  if (parts[0] === "v1" && parts[1] === "memory_stores") {
    const store = scope.memoryStores.find(
      (candidate) => candidate.memoryStoreId === parts[2],
    );
    if (store === undefined) return false;
    if (parts.length === 3) return verb === "GET";
    const isRead = verb === "GET";
    const isWrite = store.access === "read_write" && (verb === "POST" || verb === "DELETE");
    if (parts[3] === "memories" && (parts.length === 4 || parts.length === 5)) {
      return isRead || isWrite;
    }
    if (parts[3] === "memory_versions" && (parts.length === 4 || parts.length === 5)) {
      return isRead;
    }
  }
  return false;
}

function scopeFromRecord(record: ResolvedEnvironmentWorkTokenRecord): AuthorizationScope {
  return {
    environmentId: record.environmentId,
    sessionId: record.sessionId,
    workId: record.workId,
    skills: record.session.skills,
    files: record.session.files,
    memoryStores: record.session.memoryStores,
  };
}

function isOpaqueRecordLiveForRequest(
  record: ResolvedEnvironmentWorkTokenRecord,
  tokenHash: string,
  method: string,
  path: string,
  nowMs: number,
): boolean {
  if (!constantTimeEqualHex(record.tokenHash, tokenHash)) return false;
  if (record.claim === null || !Number.isSafeInteger(record.claim.generation) || record.claim.generation < 1) {
    return false;
  }
  const claimedAtMs = Date.parse(record.claim.claimedAt);
  const expiresAtMs = Date.parse(record.expiresAt);
  if (!Number.isFinite(claimedAtMs) || !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
    return false;
  }
  if (record.session.archivedAt !== null || record.session.environmentId !== record.environmentId) {
    return false;
  }
  const leaseLive = Number.isFinite(record.heartbeatTtlSeconds)
    && record.heartbeatTtlSeconds > 0
    && claimedAtMs + record.heartbeatTtlSeconds * 1_000 > nowMs;
  const workControl = isExactWorkControlPath(record.environmentId, record.workId, path);
  if (record.state === "queued") {
    return isExactWorkAckPath(record.environmentId, record.workId, method, path) && leaseLive;
  }
  if (record.state === "starting" || record.state === "active") {
    return workControl || leaseLive;
  }
  if (record.state === "stopping") {
    return workControl;
  }
  return false;
}

function resolutionOfRecord(
  record: ResolvedEnvironmentWorkTokenRecord,
): EnvironmentWorkSessionBearerResolution {
  return {
    workspaceId: record.workspaceId,
    environmentId: record.environmentId,
    sessionId: record.sessionId,
    workId: record.workId,
    claimedAt: record.claim!.claimedAt,
    generation: record.claim!.generation,
  };
}

async function authenticateOpaqueEnvironmentWorkSessionBearer(
  input: AuthenticateEnvironmentWorkSessionBearerInput,
): Promise<EnvironmentWorkSessionBearerResolution | null> {
  const tokenHash = await opaqueEnvironmentWorkTokenSha256(input.token);
  if (tokenHash === null || input.resolveByTokenHash === undefined) return null;
  const nowMs = input.now().getTime();
  const bypassCache = isAnyWorkControlPath(input.path);

  const checkWithOptionalCurrent = async (
    record: ResolvedEnvironmentWorkTokenRecord,
  ): Promise<EnvironmentWorkSessionBearerResolution | null> => {
    const resolution = resolutionOfRecord(record);
    if (input.isCurrent !== undefined) {
      const current = await input.isCurrent({
        ...resolution,
        token: input.token,
        method: input.method,
        path: input.path,
      });
      if (!current) return null;
    }
    return resolution;
  };

  if (!bypassCache && input.cache !== undefined) {
    const cached = input.cache.get(tokenHash, nowMs);
    if (cached !== null) {
      if (isOpaqueRecordLiveForRequest(cached, tokenHash, input.method, input.path, nowMs)) {
        if (authorized(scopeFromRecord(cached), input.method, input.path)) {
          return checkWithOptionalCurrent(cached);
        }
        // Non-resource routes (e.g. /v1/agents, /v1/oma/mcp-proxy) can never
        // become authorized by a mid-session resource attach: reject without DB I/O.
        if (!isResourceRoutePath(input.path)) return null;
      }
      // Cached lease expired or resource was not in the cached snapshot: evict
      // and refresh once from authoritative storage so mid-session attaches and
      // lease renewals take effect immediately.
      input.cache.invalidateTokenHash(tokenHash);
    }
  }

  // Do NOT swallow storage errors: callers surface DB failures as 503 unavailable.
  const record = await input.resolveByTokenHash(tokenHash);
  if (record === null) return null;
  if (!isOpaqueRecordLiveForRequest(record, tokenHash, input.method, input.path, nowMs)) {
    return null;
  }
  if (!authorized(scopeFromRecord(record), input.method, input.path)) {
    return null;
  }
  const resolution = await checkWithOptionalCurrent(record);
  if (resolution === null) return null;
  if (!bypassCache && input.cache !== undefined) {
    input.cache.set(record, nowMs);
  }
  return resolution;
}

export async function authenticateEnvironmentWorkSessionBearer(
  input: AuthenticateEnvironmentWorkSessionBearerInput,
): Promise<EnvironmentWorkSessionBearerResolution | null> {
  if (isOpaqueEnvironmentWorkToken(input.token)) {
    return authenticateOpaqueEnvironmentWorkSessionBearer(input);
  }
  if (!isSealedEnvironmentWorkToken(input.token) || !input.crypto) return null;
  let claims: EnvironmentWorkSessionTokenClaims | null;
  try {
    const plaintext = await input.crypto.decrypt(
      input.token.slice(SEALED_ENVIRONMENT_WORK_TOKEN_PREFIX.length),
    );
    claims = parseClaims(JSON.parse(plaintext));
  } catch {
    return null;
  }
  if (claims === null) return null;
  if (claims.claimedAt === null || claims.generation === null) return null;
  const issuedAt = Date.parse(claims.issuedAt);
  const expiresAt = Date.parse(claims.expiresAt);
  const now = input.now().getTime();
  if (
    !Number.isFinite(issuedAt)
    || !Number.isFinite(expiresAt)
    || expiresAt <= issuedAt
    || now < issuedAt
    || now >= expiresAt
  ) return null;
  if (!authorized(claims, input.method, input.path)) return null;
  if (input.isCurrent !== undefined) {
    const current = await input.isCurrent({
      workspaceId: claims.workspaceId,
      environmentId: claims.environmentId,
      sessionId: claims.sessionId,
      workId: claims.workId,
      claimedAt: claims.claimedAt,
      generation: claims.generation,
      token: input.token,
      method: input.method,
      path: input.path,
    });
    if (!current) return null;
  }
  return {
    workspaceId: claims.workspaceId,
    environmentId: claims.environmentId,
    sessionId: claims.sessionId,
    workId: claims.workId,
    claimedAt: claims.claimedAt,
    generation: claims.generation,
  };
}

export interface EnvironmentWorkBearerCodecOptions {
  /** Authoritative SHA-256 lookup for opaque `sk-ant-req-v2_` handles. */
  resolveByTokenHash?: (tokenHash: string) => Promise<ResolvedEnvironmentWorkTokenRecord | null>;
  /** Positive-only in-process LRU cache for hot-path opaque token resolution. */
  cache?: EnvironmentWorkTokenCache;
  /** Optional legacy AES-GCM cipher for accepting `sk-ant-req-v1.` tokens until expiry. */
  crypto?: EnvironmentWorkSessionTokenCrypto | null;
  now(): Date;
}

/**
 * Environment Work bearer codec implementing `@open-managed-agents/sandbox-gateway`
 * `SandboxBearerCodec` (structural). Supports opaque `sk-ant-req-v2_` handles
 * (cached, live Session resources, single-read authority) and legacy sealed
 * `sk-ant-req-v1.` tokens (checked via `isCurrent` until expiry).
 */
export function environmentWorkBearerCodec(options: EnvironmentWorkBearerCodecOptions) {
  return {
    open: (
      request: { token: string; method: string; path: string },
      isCurrent: (claim: EnvironmentWorkSessionClaim) => Promise<boolean>,
    ) => {
      if (isOpaqueEnvironmentWorkToken(request.token)) {
        // Opaque v2 lookup already validates live Work claim, lease, and
        // live Session resources/archivedAt atomically (or via positive cache).
        return authenticateEnvironmentWorkSessionBearer({
          ...request,
          resolveByTokenHash: options.resolveByTokenHash,
          cache: options.cache,
          now: options.now,
        });
      }
      return authenticateEnvironmentWorkSessionBearer({
        ...request,
        crypto: options.crypto,
        now: options.now,
        isCurrent,
      });
    },
  };
}

/**
 * Legacy sealed bearer as a `@open-managed-agents/sandbox-gateway`
 * `SandboxBearerCodec` (structural). Prefer {@link environmentWorkBearerCodec}
 * for combined opaque v2 + legacy v1 verification.
 */
export function sealedSandboxBearerCodec(
  crypto: EnvironmentWorkSessionTokenCrypto | null,
  now: () => Date,
  opaque?: Pick<EnvironmentWorkBearerCodecOptions, "resolveByTokenHash" | "cache">,
) {
  return environmentWorkBearerCodec({
    crypto,
    now,
    ...(opaque?.resolveByTokenHash !== undefined && { resolveByTokenHash: opaque.resolveByTokenHash }),
    ...(opaque?.cache !== undefined && { cache: opaque.cache }),
  });
}

export interface AuthenticateWorkCapabilityBearerInput {
  token: string;
  method: string;
  path: string;
  /** Optional legacy AES-GCM cipher for `sk-ant-req-v1.` tokens until expiry. */
  crypto?: EnvironmentWorkSessionTokenCrypto | null;
  now(): Date;
  /** Live (uncached) SHA-256 lookup for opaque `sk-ant-req-v2_` tokens. */
  resolveByTokenHash?: (tokenHash: string) => Promise<ResolvedEnvironmentWorkTokenRecord | null>;
  /** Legacy location lookup for `sk-ant-req-v1.` tokens. */
  find?: (claim: EnvironmentWorkSessionClaim) => Promise<{
    work: { data: { type: string; id: string }; state: string };
    secret: { sessionsToken: string; tokenHash?: string };
    claim: { workerId: string | null; generation: number; claimedAt: string } | null;
    heartbeatTtlSeconds: number;
  } | null>;
}

/** Private input capability. Never accept a holder supplied by the caller or
 * resolve it from a second, potentially newer claim after authentication.
 * Always reads live authoritative state (never cached). */
export async function authenticateWorkInputBearer(
  input: AuthenticateWorkCapabilityBearerInput,
): Promise<WorkInputClaim | null> {
  if (isOpaqueEnvironmentWorkToken(input.token)) {
    const tokenHash = await opaqueEnvironmentWorkTokenSha256(input.token);
    if (tokenHash === null || input.resolveByTokenHash === undefined) return null;
    const record = await input.resolveByTokenHash(tokenHash);
    if (record === null) return null;
    const nowMs = input.now().getTime();
    if (
      input.method !== "POST"
      || !["inputs-read", "inputs-consume"].some((action) =>
        input.path === `/v1/oma/sessions/${encodeURIComponent(record.sessionId)}/${action}`)
      || !constantTimeEqualHex(record.tokenHash, tokenHash)
      || record.session.archivedAt !== null
      || record.session.environmentId !== record.environmentId
      || !["starting", "active"].includes(record.state)
      || record.claim === null
      || !record.claim.workerId
      || !Number.isSafeInteger(record.claim.generation)
      || record.claim.generation < 1
      || !(nowMs < Date.parse(record.expiresAt))
      || !(Date.parse(record.claim.claimedAt) + record.heartbeatTtlSeconds * 1_000 > nowMs)
    ) {
      return null;
    }
    return {
      workspaceId: record.workspaceId,
      sessionId: record.sessionId,
      environmentId: record.environmentId,
      workId: record.workId,
      generation: record.claim.generation,
      holder: record.claim.workerId,
    };
  }

  if (!input.crypto || !input.find) return null;
  let holder: string | null = null;
  let lookupFailure: { error: unknown } | undefined;
  const resolved = await authenticateEnvironmentWorkSessionBearer({
    token: input.token,
    method: input.method,
    path: input.path,
    crypto: input.crypto,
    now: input.now,
    isCurrent: async (claim) => {
      if (
        input.method !== "POST"
        || !["inputs-read", "inputs-consume"].some((action) =>
          input.path === `/v1/oma/sessions/${encodeURIComponent(claim.sessionId)}/${action}`)
      ) return false;
      let current;
      try { current = await input.find!(claim); }
      catch (error) { lookupFailure = { error }; return false; }
      if (
        !current
        || current.work.data.type !== "session"
        || current.work.data.id !== claim.sessionId
        || !["starting", "active"].includes(current.work.state)
        || !(await environmentWorkSecretMatchesToken(current.secret, input.token))
        || current.claim?.generation !== claim.generation
        || !current.claim.workerId
        || !(Date.parse(current.claim.claimedAt) + current.heartbeatTtlSeconds * 1_000 > input.now().getTime())
      ) return false;
      holder = current.claim.workerId;
      return true;
    },
  });
  if (lookupFailure) throw lookupFailure.error;
  return resolved && holder
    ? {
        workspaceId: resolved.workspaceId,
        sessionId: resolved.sessionId,
        environmentId: resolved.environmentId,
        workId: resolved.workId,
        generation: resolved.generation,
        holder,
      }
    : null;
}

const FINALIZATION_ACTIONS = [
  "work-bootstrap",
  "work-recovery",
  "work-checkpoint",
  "work-finalize",
  "work-publish",
  "work-failed",
] as const;

/** Finalization capability shares the Work bearer and persisted holder
 * authority. Stopping remains usable for cleanup, never stopped/reclaimed work.
 * Always reads live authoritative state (never cached). */
export async function authenticateWorkFinalizationBearer(
  input: AuthenticateWorkCapabilityBearerInput,
): Promise<WorkFinalizationClaim | null> {
  if (isOpaqueEnvironmentWorkToken(input.token)) {
    const tokenHash = await opaqueEnvironmentWorkTokenSha256(input.token);
    if (tokenHash === null || input.resolveByTokenHash === undefined) return null;
    const record = await input.resolveByTokenHash(tokenHash);
    if (record === null) return null;
    const nowMs = input.now().getTime();
    if (
      input.method !== "POST"
      || !FINALIZATION_ACTIONS.some((action) =>
        input.path === `/v1/oma/sessions/${encodeURIComponent(record.sessionId)}/${action}`)
      || !constantTimeEqualHex(record.tokenHash, tokenHash)
      || record.session.environmentId !== record.environmentId
      || !["starting", "active", "stopping"].includes(record.state)
      || record.claim === null
      || !record.claim.workerId
      || !Number.isSafeInteger(record.claim.generation)
      || record.claim.generation < 1
      || !(nowMs < Date.parse(record.expiresAt))
      || !(Date.parse(record.claim.claimedAt) + record.heartbeatTtlSeconds * 1_000 > nowMs)
    ) {
      return null;
    }
    return {
      workspaceId: record.workspaceId,
      sessionId: record.sessionId,
      environmentId: record.environmentId,
      workId: record.workId,
      generation: record.claim.generation,
      holder: record.claim.workerId,
    };
  }

  if (!input.crypto || !input.find) return null;
  let holder: string | null = null;
  let lookupFailure: { error: unknown } | undefined;
  const resolved = await authenticateEnvironmentWorkSessionBearer({
    token: input.token,
    method: input.method,
    path: input.path,
    crypto: input.crypto,
    now: input.now,
    isCurrent: async (claim) => {
      if (
        input.method !== "POST"
        || !FINALIZATION_ACTIONS.some((action) =>
          input.path === `/v1/oma/sessions/${encodeURIComponent(claim.sessionId)}/${action}`)
      ) return false;
      let current;
      try { current = await input.find!(claim); }
      catch (error) { lookupFailure = { error }; return false; }
      if (
        !current
        || current.work.data.type !== "session"
        || current.work.data.id !== claim.sessionId
        || !["starting", "active", "stopping"].includes(current.work.state)
        || !(await environmentWorkSecretMatchesToken(current.secret, input.token))
        || current.claim?.generation !== claim.generation
        || !current.claim.workerId
        || !(Date.parse(current.claim.claimedAt) + current.heartbeatTtlSeconds * 1_000 > input.now().getTime())
      ) return false;
      holder = current.claim.workerId;
      return true;
    },
  });
  if (lookupFailure) throw lookupFailure.error;
  return resolved && holder
    ? {
        workspaceId: resolved.workspaceId,
        sessionId: resolved.sessionId,
        environmentId: resolved.environmentId,
        workId: resolved.workId,
        generation: resolved.generation,
        holder,
      }
    : null;
}

/** Startup-failure capability (`startup-boundary` / `startup-failed`). Opens
 * the Work token against the persisted row without caching; persistence
 * enforces current ownership or exact committed stopped replay. */
export async function authenticateWorkStartupFailureBearer(input: {
  token: string;
  path: string;
  crypto?: EnvironmentWorkSessionTokenCrypto | null;
  now(): Date;
  resolveByTokenHash?: (tokenHash: string) => Promise<ResolvedEnvironmentWorkTokenRecord | null>;
  find?: (claim: EnvironmentWorkSessionClaim) => Promise<{
    work: { data: { type: string; id: string } };
    secret: { sessionsToken: string; tokenHash?: string };
  } | null>;
}): Promise<EnvironmentWorkSessionBearerResolution | null> {
  if (isOpaqueEnvironmentWorkToken(input.token)) {
    const tokenHash = await opaqueEnvironmentWorkTokenSha256(input.token);
    if (tokenHash === null || input.resolveByTokenHash === undefined) return null;
    const record = await input.resolveByTokenHash(tokenHash);
    if (record === null) return null;
    const nowMs = input.now().getTime();
    if (
      !["startup-boundary", "startup-failed"].some((action) =>
        input.path === `/v1/oma/sessions/${encodeURIComponent(record.sessionId)}/${action}`)
      || !constantTimeEqualHex(record.tokenHash, tokenHash)
      || record.session.environmentId !== record.environmentId
      || record.claim === null
      || !Number.isSafeInteger(record.claim.generation)
      || record.claim.generation < 1
      || !(nowMs < Date.parse(record.expiresAt))
    ) {
      return null;
    }
    return resolutionOfRecord(record);
  }

  if (!input.crypto || !input.find) return null;
  return authenticateEnvironmentWorkSessionBearer({
    token: input.token,
    path: input.path,
    method: "POST",
    crypto: input.crypto,
    now: input.now,
    isCurrent: async (claim) => {
      const work = await input.find!(claim);
      return work !== null
        && (await environmentWorkSecretMatchesToken(work.secret, input.token))
        && work.work.data.type === "session"
        && work.work.data.id === claim.sessionId;
    },
  });
}

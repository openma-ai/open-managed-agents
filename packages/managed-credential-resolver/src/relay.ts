import {
  createSandboxEgressAuditEvent,
  evaluateSandboxEgressHost,
  formatBlockedEgressMessage,
  type SandboxEgressNetworkingPolicy,
} from "@open-managed-agents/domain/networking";
import {
  DEFAULT_EGRESS_LEAF_MAX_LIFETIME_MS,
  importValidatedLeafPublicKey,
  openEgressCa,
  signEgressLeafCertificate,
  validateEgressSignHostname,
  type EgressCaCipher,
  type SandboxEgressAttempt,
} from "@open-managed-agents/sandbox-gateway";
import {
  carriesVaultPlaceholder, scrubVaultValues, substituteVaultPlaceholders, substitutesOnHost,
  type VaultSubstitutionDenyRule, type VaultSubstitutionSecret,
} from "@open-managed-agents/sandbox-gateway/vault-substitution";
import { egressRequestHeaders } from "./egress";
import type { ManagedCredentialResolver } from "./resolver";

export const EGRESS_RELAY_PATH = "/v1/oma/egress";
const MAX_SIGN_BODY_BYTES = 8_192;
const DEFAULT_SIGN_WINDOW_MS = 60_000;
const DEFAULT_SIGN_MAX_PER_ATTEMPT = 60;
const DEFAULT_SIGN_MAX_PER_SESSION = 120;
const MAX_RATE_LIMIT_BUCKETS = 10_000;
const HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
export function relayHeaders(inbound: Headers): Headers {
  const headers = new Headers(inbound);
  for (const name of (headers.get("connection") ?? "").split(",")) if (name.trim()) headers.delete(name.trim());
  for (const name of HOP) headers.delete(name);
  for (const name of [...headers.keys()]) if (name.startsWith("x-oma-egress-")) headers.delete(name);
  return headers;
}
export interface CredentialEgressScope { workspaceId: string; sessionId: string; vaultIds: readonly string[] }
export interface CredentialEgressForward { target: string; method: string; headers: Headers; body: ArrayBuffer | null }
export interface CredentialEgressCorePorts {
  /** `sandboxEgress` adds Vault placeholder substitution (design §8.4);
   * without it only cap_cli / MCP targets are injected. */
  credentials: Pick<ManagedCredentialResolver, "outboundTarget" | "forward"> & Partial<Pick<ManagedCredentialResolver, "sandboxEgress">>;
  /** Direct HTTPS transport. Never use the sandbox's local proxy. */
  send(request: Request): Promise<Response>;
  /** Optional Environment networking policy resolver for this Session (#295).
   * Evaluated before Vault lookup, leaf signing, or forwarding; disallowed
   * hosts return HTTP 403 naming the blocked host and emit an audit log. */
  networkingPolicy?(scope: CredentialEgressScope): Promise<SandboxEgressNetworkingPolicy | null>;
  /** Refused placeholders and egress policy audit logs (design §8.4 rule 2, #295). */
  log?: {
    info?(fields: Record<string, unknown>, message: string): void;
    warn(fields: Record<string, unknown>, message: string): void;
  };
}
/** Injection for an already authorized Session scope, independent of how the caller authenticated. */
export interface CredentialEgressCore {
  /** `{ inject }` for a valid HTTPS target. */
  resolve(scope: CredentialEgressScope, target: string): Promise<Response>;
  forward(scope: CredentialEgressScope, input: CredentialEgressForward): Promise<Response>;
}
export const credentialEgressDenied = (status: number) => new Response("Credential relay request denied", { status });
/** 403 naming the rule (design §8.4b "body 写明被哪条规则拒"). */
export const vaultPlaceholderDenied = (rule: VaultSubstitutionDenyRule) => new Response(`Credential relay request denied: ${rule}`, { status: 403 });
/** 403 naming the blocked host (CMA networking policy, #295). */
export const environmentNetworkingDenied = (host: string) => new Response(formatBlockedEgressMessage(host), {
  status: 403,
  headers: { "content-type": "text/plain; charset=utf-8" },
});

/** Order is part of the contract: target, Environment networking policy, Vault match, method, headers, then body. */
function egressCore(ports: CredentialEgressCorePorts) {
  const checkNetworking = async (
    scope: CredentialEgressScope,
    hostname: string,
    method: string,
  ): Promise<{ ok: true } | { ok: false; response: Response }> => {
    if (ports.networkingPolicy === undefined) return { ok: true };
    let policy: SandboxEgressNetworkingPolicy | null;
    try {
      policy = await ports.networkingPolicy(scope);
    } catch (error) {
      ports.log?.warn({
        op: "sandbox.egress.policy_unavailable",
        sessionId: scope.sessionId,
        session_id: scope.sessionId,
        workspaceId: scope.workspaceId,
        workspace_id: scope.workspaceId,
        host: hostname,
        error: error instanceof Error ? error.message : String(error),
      }, "Environment networking policy could not be evaluated; failing closed");
      return { ok: false, response: new Response("Environment networking policy unavailable", { status: 503 }) };
    }
    const decision = evaluateSandboxEgressHost(policy, hostname);
    const audit = createSandboxEgressAuditEvent(decision, {
      sessionId: scope.sessionId,
      workspaceId: scope.workspaceId,
      protocol: "https",
      method,
    });
    const fields: Record<string, unknown> = {
      ...audit,
      session_id: audit.sessionId,
      workspace_id: audit.workspaceId,
    };
    if (decision.decision === "deny") {
      ports.log?.warn(fields, "Outbound request blocked by environment networking policy");
      return { ok: false, response: environmentNetworkingDenied(decision.host) };
    }
    ports.log?.info?.(fields, "Outbound request allowed by environment networking policy");
    return { ok: true };
  };
  const authorize = async (scope: CredentialEgressScope, target: string, method = "CONNECT") => {
    let url: URL;
    try {
      url = new URL(target);
      if (url.protocol !== "https:" || url.username || url.password || url.hash
        || url.pathname.startsWith(`${EGRESS_RELAY_PATH}/`)) return { kind: "invalid" as const };
    } catch { return { kind: "invalid" as const }; }
    const netCheck = await checkNetworking(scope, url.hostname, method);
    if (!netCheck.ok) return { kind: "blocked" as const, response: netCheck.response };
    const plan = ports.credentials.sandboxEgress !== undefined
      ? await ports.credentials.sandboxEgress(scope, url.hostname)
      : { target: await ports.credentials.outboundTarget(scope, url.hostname), substitutions: [] as VaultSubstitutionSecret[] };
    return {
      kind: "ok" as const,
      url,
      ...plan,
      substitutes: plan.substitutions.some((secret) => substitutesOnHost(secret, url.hostname)),
    };
  };
  const refuse = (scope: CredentialEgressScope, host: string, rule: VaultSubstitutionDenyRule, credentialId: string | null) => {
    ports.log?.warn({ op: "credential_egress.placeholder_refused", rule, host, credential_id: credentialId,
      workspace_id: scope.workspaceId, session_id: scope.sessionId }, "Vault placeholder refused at egress");
    return vaultPlaceholderDenied(rule);
  };
  const forward = async (scope: CredentialEgressScope, target: string, method: string,
    input: { headers(): Headers; body(): Promise<ArrayBuffer | null> }) => {
    const authorized = await authorize(scope, target, method || "POST");
    if (authorized.kind === "invalid") return credentialEgressDenied(400);
    if (authorized.kind === "blocked") return authorized.response;
    // A stale local interception may outlive a Vault removal. Never fall back
    // to sending the placeholder, or turn this endpoint into an open proxy.
    if (authorized.target === null && !authorized.substitutes) {
      let carries = false;
      try { carries = carriesVaultPlaceholder(input.headers(), null); } catch { /* still 403 */ }
      if (carries) refuse(scope, authorized.url.hostname, "credential_host_mismatch", null);
      return credentialEgressDenied(403);
    }
    if (!/^[A-Z]+$/u.test(method) || ["CONNECT", "TRACE"].includes(method)) return credentialEgressDenied(400);
    let inbound: Headers;
    try { inbound = relayHeaders(input.headers()); } catch { return credentialEgressDenied(400); }
    const { url, target: credential, substitutions } = authorized;
    const substituted = substituteVaultPlaceholders({
      host: url.hostname, headers: inbound, body: ["GET", "HEAD"].includes(method) ? null : await input.body(), secrets: substitutions,
    });
    if (!substituted.ok) return refuse(scope, url.hostname, substituted.rule, substituted.credentialId);
    const { body } = substituted;
    // Sandbox control headers are stripped (egress.ts) unless they carry a
    // value substituted here: that is the request the Agent meant to send.
    const outbound = (headers: Headers) => {
      for (const name of substituted.substitutedHeaders) if (!headers.has(name)) headers.set(name, substituted.headers.get(name)!);
      return headers;
    };
    const injectedTokens: string[] = [];
    const send = (token: string | null) => {
      if (token !== null) injectedTokens.push(token);
      return ports.send(new Request(url, { method,
        headers: outbound(egressRequestHeaders(substituted.headers, token === null
          ? { token: null, stripAuthorization: false }
          : { token, stripAuthorization: true, ...(credential!.header ? { header: credential!.header } : {}) })),
        body, redirect: "manual",
      }));
    };
    const response = credential === null ? await send(null) : (await ports.credentials.forward(scope.workspaceId, credential, send)).response;
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: scrubVaultValues(relayHeaders(response.headers), substitutions, injectedTokens) });
  };
  return {
    authorize,
    async resolve(scope: CredentialEgressScope, target: string) {
      const authorized = await authorize(scope, target, "CONNECT");
      if (authorized.kind === "invalid") return credentialEgressDenied(400);
      if (authorized.kind === "blocked") return authorized.response;
      return Response.json({ inject: authorized.target !== null || authorized.substitutes });
    },
    forward,
  };
}

export function createCredentialEgressCore(ports: CredentialEgressCorePorts): CredentialEgressCore {
  const core = egressCore(ports);
  return { resolve: core.resolve, forward: (scope, input) => core.forward(scope, input.target, input.method, { headers: () => input.headers, body: async () => input.body }) };
}

export interface EgressSignRateLimitDecision {
  allowed: boolean;
  retryAfterSeconds?: number;
}

export interface EgressSignRateLimiter {
  consume(input: { workspaceId: string; sessionId: string; attemptKey: string; nowMs?: number }): EgressSignRateLimitDecision;
}

export interface EgressSignRateLimiterOptions {
  windowMs?: number;
  maxPerAttempt?: number;
  maxPerSession?: number;
}

/** Fixed-window per-attempt and per-session rate limiter for `POST /v1/oma/egress/sign`. */
export function createEgressSignRateLimiter(options: EgressSignRateLimiterOptions = {}): EgressSignRateLimiter {
  const windowMs = options.windowMs ?? DEFAULT_SIGN_WINDOW_MS;
  const maxPerAttempt = options.maxPerAttempt ?? DEFAULT_SIGN_MAX_PER_ATTEMPT;
  const maxPerSession = options.maxPerSession ?? DEFAULT_SIGN_MAX_PER_SESSION;
  const attemptBuckets = new Map<string, { count: number; resetAtMs: number }>();
  const sessionBuckets = new Map<string, { count: number; resetAtMs: number }>();

  const prune = (buckets: Map<string, { count: number; resetAtMs: number }>, nowMs: number) => {
    if (buckets.size <= MAX_RATE_LIMIT_BUCKETS) return;
    for (const [key, entry] of buckets) {
      if (entry.resetAtMs <= nowMs) buckets.delete(key);
    }
    if (buckets.size > MAX_RATE_LIMIT_BUCKETS) buckets.clear();
  };

  const peek = (buckets: Map<string, { count: number; resetAtMs: number }>, key: string, nowMs: number) => {
    const existing = buckets.get(key);
    if (existing !== undefined && existing.resetAtMs > nowMs) return existing;
    return { count: 0, resetAtMs: nowMs + windowMs };
  };

  return {
    consume({ workspaceId, sessionId, attemptKey, nowMs = Date.now() }) {
      prune(attemptBuckets, nowMs);
      prune(sessionBuckets, nowMs);
      const aKey = `${workspaceId}\0${sessionId}\0${attemptKey}`;
      const sKey = `${workspaceId}\0${sessionId}`;
      const attempt = peek(attemptBuckets, aKey, nowMs);
      const session = peek(sessionBuckets, sKey, nowMs);
      if (attempt.count >= maxPerAttempt || session.count >= maxPerSession) {
        const waitMs = Math.max(
          attempt.count >= maxPerAttempt ? attempt.resetAtMs - nowMs : 0,
          session.count >= maxPerSession ? session.resetAtMs - nowMs : 0,
        );
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1_000)) };
      }
      attempt.count += 1;
      session.count += 1;
      attemptBuckets.set(aKey, attempt);
      sessionBuckets.set(sKey, session);
      return { allowed: true };
    },
  };
}

/** The sandbox credential's decision (@open-managed-agents/sandbox-gateway
 * authenticateSandboxEgress): 401 only for a definite rejection, 503 when it
 * could not be checked — the forwarder exits on 401 and stays up on 5xx. */
export type CredentialEgressAuthentication =
  | { type: "accepted"; scope: CredentialEgressScope; attempt?: SandboxEgressAttempt }
  | { type: "rejected" }
  | { type: "unavailable"; error: unknown };
export interface CredentialEgressRelayPorts extends CredentialEgressCorePorts {
  authenticate(authorization: string | null): Promise<CredentialEgressAuthentication>;
  /** Cipher for purpose "managed.egress.ca" (Node `secrets.cipherFor`, CF `WebCryptoAesGcm`).
   * Required to handle `POST /v1/oma/egress/sign`; omitted fails closed with 503. */
  egressCaCipher?: EgressCaCipher;
  /** Shared per-attempt / per-session rate limiter for `POST /v1/oma/egress/sign`. */
  signRateLimit?: EgressSignRateLimiter;
  /** Clock for leaf certificate validity & rate limiting (defaults to Date.now). */
  now?: () => number;
  /** Optional cap on leaf certificate lifetime in ms (default 1 hour, always bounded by execution lease). */
  maxLeafLifetimeMs?: number;
}
export interface CredentialEgressRelay { handle(action: "resolve" | "forward" | "sign", request: Request): Promise<Response> }

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isSafeInteger(length) || length < 0 || length > maxBytes) return null;
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(buffer);
  } catch {
    return null;
  }
}

/** Public metadata is in outer headers; original upstream headers are a separate JSON envelope. */
export function createCredentialEgressRelay(ports: CredentialEgressRelayPorts): CredentialEgressRelay {
  const core = egressCore(ports);
  const signRateLimit = ports.signRateLimit ?? createEgressSignRateLimiter();
  const now = ports.now ?? Date.now;
  return { async handle(action, request) {
    const decision = await ports.authenticate(request.headers.get("authorization"));
    if (decision.type === "rejected") return credentialEgressDenied(401);
    if (decision.type === "unavailable") {
      ports.log?.warn({ op: "credential_egress.authentication_unavailable", error: decision.error instanceof Error ? decision.error.message : String(decision.error) }, "Sandbox credential could not be checked");
      return new Response("Credential relay temporarily unavailable", { status: 503 });
    }
    const scope = decision.scope;
    if (action === "sign") {
      if (ports.egressCaCipher === undefined) {
        return new Response("Credential relay signing is not configured", { status: 503 });
      }
      const attempt = decision.attempt;
      const nowMs = now();
      if (!attempt || attempt.leaseExpiresAtMs <= nowMs) return credentialEgressDenied(401);
      if (!attempt.sealedEgressCa) return credentialEgressDenied(403);
      const attemptKey = `${attempt.executionId}:${attempt.attemptId}:${attempt.generation}`;
      const limit = signRateLimit.consume({
        workspaceId: scope.workspaceId,
        sessionId: scope.sessionId,
        attemptKey,
        nowMs,
      });
      if (!limit.allowed) {
        ports.log?.warn({
          op: "credential_egress.sign_rate_limited",
          workspace_id: scope.workspaceId,
          session_id: scope.sessionId,
          execution_id: attempt.executionId,
          attempt_id: attempt.attemptId,
        }, "Credential relay leaf signing rate limit exceeded");
        return new Response("Credential relay signing rate limit exceeded", {
          status: 429,
          headers: { "retry-after": String(limit.retryAfterSeconds ?? 60) },
        });
      }
      const rawBody = await readBoundedText(request, MAX_SIGN_BODY_BYTES);
      if (rawBody === null) return credentialEgressDenied(400);
      let parsed: unknown;
      try { parsed = JSON.parse(rawBody); } catch { return credentialEgressDenied(400); }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return credentialEgressDenied(400);
      }
      const record = parsed as Record<string, unknown>;
      const hostname = validateEgressSignHostname(record.hostname);
      if (hostname === null) return credentialEgressDenied(400);
      if (typeof record.publicKey !== "string") return credentialEgressDenied(400);
      try {
        await importValidatedLeafPublicKey(record.publicKey);
      } catch {
        return credentialEgressDenied(400);
      }
      // Resolve first: ONLY sign hosts allowed by networking policy and where Vault credential injection applies.
      const authorized = await core.authorize(scope, `https://${hostname}/`, "SIGN");
      if (authorized.kind === "invalid") return credentialEgressDenied(400);
      if (authorized.kind === "blocked") return authorized.response;
      if (authorized.target === null && !authorized.substitutes) {
        return credentialEgressDenied(403);
      }
      let ca;
      try {
        ca = await openEgressCa(attempt.sealedEgressCa, ports.egressCaCipher);
      } catch {
        // Never log CA ciphertext, private key, or raw decryption details.
        ports.log?.warn({
          op: "credential_egress.ca_open_failed",
          workspace_id: scope.workspaceId,
          session_id: scope.sessionId,
          execution_id: attempt.executionId,
        }, "Failed to open attempt egress CA");
        return new Response("Credential relay signing unavailable", { status: 503 });
      }
      try {
        const signed = await signEgressLeafCertificate({
          ca,
          hostname,
          publicKeyPem: record.publicKey,
          nowMs,
          leaseExpiresAtMs: attempt.leaseExpiresAtMs,
          maxLifetimeMs: ports.maxLeafLifetimeMs ?? DEFAULT_EGRESS_LEAF_MAX_LIFETIME_MS,
        });
        return Response.json(
          { cert: signed.certPem, expires_at: new Date(signed.notAfterMs).toISOString() },
          { status: 200, headers: { "cache-control": "no-store" } },
        );
      } catch {
        return new Response("Credential relay signing unavailable", { status: 503 });
      }
    }
    const target = request.headers.get("x-oma-egress-target") ?? "";
    if (action === "resolve") return core.resolve(scope, target);
    // Decoded lazily so a denied request is never parsed or buffered.
    return core.forward(scope, target, request.headers.get("x-oma-egress-method") ?? "", {
      headers() {
        const envelope: unknown = JSON.parse(request.headers.get("x-oma-egress-headers") ?? "{}");
        if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)
          || Object.values(envelope).some(value => typeof value !== "string")) throw new TypeError("Invalid relay header envelope");
        return new Headers(envelope as Record<string, string>);
      },
      body: () => request.arrayBuffer(),
    });
  } };
}

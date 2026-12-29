/**
 * Open Managed Agents v2 — Unified Ring 3 Cloud HTTP Server Port (`Hono` + Web Fetch).
 *
 * Single source of truth (`deploy/shared/kernel-app.mjs`, synced zero-drift into both
 * `deploy/vercel/src/kernel-app.mjs` and `deploy/cloudflare/src/kernel-app.mjs`).
 *
 * 100% Web Standard (`Hono` + `globalThis.crypto.subtle` + Fetch `Request -> Response`),
 * zero `node:*` imports, executing byte-for-byte identically on Vercel Serverless (Node 20+)
 * and Cloudflare Workers (`wrangler`):
 *  - Public probes: `GET /healthz`, `GET /internal/wasm-bench`
 *  - Adversarial 6-CAS probe: `POST /internal/cas-test`
 *  - Full 16-table Pure Kernel API:
 *      `/v1/agents`, `/v1/sessions`, `/v1/sessions/:id/events`, `/v1/sessions/:id/events/stream`,
 *      `/v1/sessions/:id/compact` (`INV-S11`), `/v1/sessions/:id/threads/:tid/offload` (`INV-S14`),
 *      `/v1/sessions/:id/threads/:tid`, `/v1/bonds`, `/v1/usage` (fixed-point picodollar totals),
 *      `/v1/vaults` & `/v1/vaults/:id/credentials` (`INV-SEC3` AES-256-GCM zero-echo),
 *      `/v1/skills` & `/v1/skills/:id/versions`,
 *      `/v1/files` & `/v1/files/:id?include_content=true`,
 *      `/v1/memory-stores`, `/v1/memory-stores/:id/memories`, `/versions`, & `/redact` (`INV-S12`)
 *
 * All persistence delegates strictly through narrow injected ports (`storage`, `blobPort`, `dispatchWasm`).
 */

import { Hono } from "hono";
import {
  initialMachine as initialJwksMachine,
  step as stepJwksMachine,
} from "./jwks-cache-fsm.mjs";
import {
  externalizeEventPayloads,
  hydrateEventPayloads,
  offloadThreadEvents,
  readColdThreadEvents,
  resolveClaimCheckThreshold,
} from "./blob-port.mjs";

export const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-allow-headers":
    "content-type,x-api-key,authorization,idempotency-key,x-openma-workspace,x-openma-proxy-subject,x-openma-proxy-workspace,x-openma-proxy-exp,x-openma-proxy-scopes,x-openma-proxy-signature",
  "access-control-expose-headers": "server-timing",
};

function formatServerTiming(metrics) {
  const parts = [];
  for (const [name, dur] of Object.entries(metrics)) {
    if (typeof dur === "number" && Number.isFinite(dur)) {
      parts.push(`${name};dur=${dur.toFixed(1)}`);
    }
  }
  return parts.join(", ");
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const VALID_CMA_EVENT_DELTAS = new Set(["agent.message", "agent.thinking"]);

export class KernelHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function jsonResp(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export function errorResp(status, code, message) {
  return jsonResp({ error: { code, message } }, status);
}

export function nextId(prefix) {
  return `${prefix}_${Date.now()}_${globalThis.crypto.randomUUID().slice(0, 8)}`;
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return globalThis.btoa(bin);
}

export async function sha256Hex(input) {
  const bytes = input instanceof Uint8Array ? input : TEXT_ENCODER.encode(String(input ?? ""));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Pure Web Crypto AES-256-GCM credential envelope sealing (`INV-SEC3`).
 * Runs identically on Node 20+ (Vercel) and Cloudflare Workers with zero `node:crypto` imports.
 */
export async function sealCredentialSecret(secret, env = {}) {
  const seed = String(env.OPENMA_VAULT_KEK || env.OPENMA_API_KEY || "openma-v2-dev-vault-kek").trim();
  const keyHash = await globalThis.crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(seed));
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    keyHash,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plaintext = typeof secret === "string" ? secret : JSON.stringify(secret ?? {});
  const encrypted = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      cryptoKey,
      TEXT_ENCODER.encode(plaintext),
    ),
  );
  return `v1:${bytesToBase64(iv)}:${bytesToBase64(encrypted)}`;
}

export function normalizeMemoryPath(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) throw new Error("memory path cannot be empty");
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new Error(`invalid memory path '${raw}': forbidden character`);
  }
  const segments = trimmed.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) throw new Error("memory path cannot be empty");
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error(`invalid memory path '${raw}': traversal segment '${seg}' forbidden`);
    }
  }
  return segments.join("/");
}

export function compareSessionEvents(a, b) {
  if (a.created_at_ms !== b.created_at_ms) return a.created_at_ms - b.created_at_ms;
  if (a.thread_id !== b.thread_id) return a.thread_id < b.thread_id ? -1 : 1;
  if (a.thread_seq !== b.thread_seq) return a.thread_seq - b.thread_seq;
  return a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0;
}

function base64UrlToBytes(input) {
  const norm = String(input ?? "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const bin = globalThis.atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function constantTimeEqualBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hmacSha256Bytes(secret, data) {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, TEXT_ENCODER.encode(data));
  return new Uint8Array(sig);
}

function extractCookieToken(request, cookieNames) {
  const raw = request.headers.get("cookie") || "";
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (v && cookieNames.includes(k)) return v;
  }
  return null;
}

export async function verifyHs256Jwt(token, env = {}, requestedWorkspace = null) {
  const secret = String(env.OPENMA_AUTH_JWT_SECRET ?? "").trim();
  if (!secret || !token) return null;
  const parts = String(token).split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(TEXT_DECODER.decode(base64UrlToBytes(parts[0])));
    if (header?.alg !== "HS256") return null;
    const expected = await hmacSha256Bytes(secret, `${parts[0]}.${parts[1]}`);
    const provided = base64UrlToBytes(parts[2]);
    if (!constantTimeEqualBytes(expected, provided)) return null;
    const claims = JSON.parse(TEXT_DECODER.decode(base64UrlToBytes(parts[1])));
    const nowSecs = Math.floor(Date.now() / 1000);
    const skew = 60;
    if (typeof claims?.exp !== "number" || nowSecs > claims.exp + skew) return null;
    if (typeof claims?.nbf === "number" && nowSecs + skew < claims.nbf) return null;
    const expectedIss = String(env.OPENMA_AUTH_JWT_ISSUER ?? "").trim();
    if (expectedIss && claims.iss !== expectedIss) return null;
    const expectedAud = String(env.OPENMA_AUTH_JWT_AUDIENCE ?? "").trim();
    if (expectedAud) {
      const audOk = Array.isArray(claims.aud)
        ? claims.aud.includes(expectedAud)
        : claims.aud === expectedAud;
      if (!audOk) return null;
    }
    const sub = typeof claims.sub === "string" ? claims.sub.trim() : "";
    if (!sub) return null;
    const scopes = Array.isArray(claims.scopes)
      ? claims.scopes.map((s) => String(s).trim()).filter(Boolean)
      : typeof claims.scope === "string"
        ? claims.scope.split(/\s+/).filter(Boolean)
        : ["*"];
    const tokenWs =
      String(
        claims.workspace_id ||
          claims.org_id ||
          claims.tenant_id ||
          env.OPENMA_WORKSPACE_ID ||
          "default",
      ).trim() || "default";
    let workspaceId = tokenWs;
    const reqWs = requestedWorkspace ? String(requestedWorkspace).trim() : "";
    if (reqWs && reqWs !== tokenWs) {
      const allowedList = Array.isArray(claims.allowed_workspaces) ? claims.allowed_workspaces : [];
      if (allowedList.includes(reqWs) || scopes.includes("workspace:switch")) {
        workspaceId = reqWs;
      } else {
        return null;
      }
    }
    return { workspaceId, subjectId: sub, scopes, authKind: "jwt" };
  } catch {
    return null;
  }
}

const JWKS_URL_CACHES = new Map();

function getJwksCacheEntry(jwksUrl) {
  let entry = JWKS_URL_CACHES.get(jwksUrl);
  if (!entry) {
    entry = { machine: initialJwksMachine(), fetchedAtMs: 0, inflight: null };
    JWKS_URL_CACHES.set(jwksUrl, entry);
  }
  return entry;
}

async function resolveJwksKeys(env, forceRefresh = false, fetchImpl = globalThis.fetch) {
  const staticJson = String(env.OPENMA_AUTH_JWKS_JSON ?? "").trim();
  if (staticJson) {
    try {
      const parsed = JSON.parse(staticJson);
      if (Array.isArray(parsed?.keys)) return parsed.keys;
    } catch {
      return [];
    }
  }
  const jwksUrl = String(env.OPENMA_AUTH_JWKS_URL ?? "").trim();
  if (!jwksUrl) return [];

  const entry = getJwksCacheEntry(jwksUrl);
  const ttlMs = 300_000;
  const cached = entry.machine.state.keys;
  if (!forceRefresh && Array.isArray(cached) && cached.length > 0 && Date.now() - entry.fetchedAtMs < ttlMs) {
    return cached;
  }
  if (entry.inflight) return entry.inflight;

  const run = (async () => {
    try {
      // Advance ILVM jwks_key_cache_v1 FSM cleanly
      if (entry.machine.state.cache_epoch >= 2 || entry.machine.state.refresh_count >= 2) {
        const prev = entry.machine.state.keys;
        entry.machine = initialJwksMachine();
        if (prev) {
          let s = stepJwksMachine(entry.machine, { kind: "StartInitialFetch" }).machine;
          entry.machine = stepJwksMachine(s, {
            kind: "Resume",
            outcome: { kind: "FetchJwksDocumentOk", value: prev },
          }).machine;
        }
      }
      const startInput =
        entry.machine.state.phase === "Cold"
          ? { kind: "StartInitialFetch" }
          : { kind: "StartRefreshKeys" };
      entry.machine = stepJwksMachine(entry.machine, startInput).machine;

      const resp = await fetchImpl(jwksUrl, { headers: { accept: "application/json" } });
      if (!resp.ok) {
        entry.machine = stepJwksMachine(entry.machine, {
          kind: "Resume",
          outcome: { kind: "Rejected" },
        }).machine;
        return entry.machine.state.keys || [];
      }
      const doc = await resp.json();
      const keys = Array.isArray(doc?.keys) ? doc.keys : [];
      if (keys.length === 0) {
        entry.machine = stepJwksMachine(entry.machine, {
          kind: "Resume",
          outcome: { kind: "Rejected" },
        }).machine;
        return entry.machine.state.keys || [];
      }
      entry.machine = stepJwksMachine(entry.machine, {
        kind: "Resume",
        outcome: { kind: "FetchJwksDocumentOk", value: keys },
      }).machine;
      entry.fetchedAtMs = Date.now();
      return keys;
    } catch {
      if (entry.machine.activeFrame) {
        entry.machine = stepJwksMachine(entry.machine, {
          kind: "Resume",
          outcome: { kind: "Ambiguous" },
        }).machine;
      }
      return entry.machine.state.keys || [];
    } finally {
      entry.inflight = null;
    }
  })();
  entry.inflight = run;
  return run;
}

async function verifyWebCryptoJwk(jwk, alg, signingInput, sigBytes) {
  if (alg === "RS256" && jwk.kty === "RSA") {
    const key = await globalThis.crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return globalThis.crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      key,
      sigBytes,
      TEXT_ENCODER.encode(signingInput),
    );
  }
  if (alg === "ES256" && jwk.kty === "EC" && jwk.crv === "P-256") {
    const key = await globalThis.crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return globalThis.crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      sigBytes,
      TEXT_ENCODER.encode(signingInput),
    );
  }
  return false;
}

export async function verifyJwksJwt(token, env = {}, requestedWorkspace = null, fetchImpl = globalThis.fetch) {
  if (!token || (!env.OPENMA_AUTH_JWKS_URL && !env.OPENMA_AUTH_JWKS_JSON)) return null;
  const parts = String(token).split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(TEXT_DECODER.decode(base64UrlToBytes(parts[0])));
    const alg = String(header?.alg || "");
    if (alg !== "RS256" && alg !== "ES256") return null;
    const kid = typeof header?.kid === "string" && header.kid.trim() ? header.kid.trim() : null;
    const signingInput = `${parts[0]}.${parts[1]}`;
    const sigBytes = base64UrlToBytes(parts[2]);

    let keys = await resolveJwksKeys(env, false, fetchImpl);
    let candidates = kid ? keys.filter((k) => k?.kid === kid) : keys;
    if (kid && candidates.length === 0 && env.OPENMA_AUTH_JWKS_URL) {
      // Unknown kid -> single-flight rotation refresh governed by ILVM jwks_key_cache_v1
      keys = await resolveJwksKeys(env, true, fetchImpl);
      candidates = keys.filter((k) => k?.kid === kid);
    }

    let sigOk = false;
    for (const jwk of candidates) {
      if (jwk.use && jwk.use !== "sig") continue;
      if (jwk.alg && jwk.alg !== alg) continue;
      if (await verifyWebCryptoJwk(jwk, alg, signingInput, sigBytes)) {
        sigOk = true;
        break;
      }
    }
    if (!sigOk) return null;

    const claims = JSON.parse(TEXT_DECODER.decode(base64UrlToBytes(parts[1])));
    const nowSecs = Math.floor(Date.now() / 1000);
    const skew = 60;
    if (typeof claims?.exp !== "number" || nowSecs > claims.exp + skew) return null;
    if (typeof claims?.nbf === "number" && nowSecs + skew < claims.nbf) return null;
    const expectedIss = String(env.OPENMA_AUTH_JWT_ISSUER ?? "").trim();
    if (expectedIss && claims.iss !== expectedIss) return null;
    const expectedAud = String(env.OPENMA_AUTH_JWT_AUDIENCE ?? "").trim();
    if (expectedAud) {
      const audOk = Array.isArray(claims.aud)
        ? claims.aud.includes(expectedAud)
        : claims.aud === expectedAud;
      if (!audOk) return null;
    }
    const sub = typeof claims.sub === "string" ? claims.sub.trim() : "";
    if (!sub) return null;
    const scopes = Array.isArray(claims.scopes)
      ? claims.scopes.map((s) => String(s).trim()).filter(Boolean)
      : typeof claims.scope === "string"
        ? claims.scope.split(/\s+/).filter(Boolean)
        : ["*"];
    const tokenWs =
      String(
        claims.workspace_id ||
          claims.org_id ||
          claims.tenant_id ||
          env.OPENMA_WORKSPACE_ID ||
          "default",
      ).trim() || "default";
    let workspaceId = tokenWs;
    const reqWs = requestedWorkspace ? String(requestedWorkspace).trim() : "";
    if (reqWs && reqWs !== tokenWs) {
      const allowedList = Array.isArray(claims.allowed_workspaces) ? claims.allowed_workspaces : [];
      if (allowedList.includes(reqWs) || scopes.includes("workspace:switch")) {
        workspaceId = reqWs;
      } else {
        return null;
      }
    }
    return { workspaceId, subjectId: sub, scopes, authKind: `oidc_jwks_${alg.toLowerCase()}` };
  } catch {
    return null;
  }
}

export async function verifyTrustedProxyHeaders(request, env = {}) {
  const secret = String(env.OPENMA_AUTH_PROXY_SECRET ?? "").trim();
  if (!secret) return null;
  const sigHex = request.headers.get("x-openma-proxy-signature")?.trim() || "";
  const subject = request.headers.get("x-openma-proxy-subject")?.trim() || "";
  const expRaw = request.headers.get("x-openma-proxy-exp")?.trim() || "";
  if (!sigHex || !subject || !expRaw) return null;
  const expSecs = Number(expRaw);
  const nowSecs = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(expSecs) || nowSecs > expSecs + 30) return null;
  const workspaceId = request.headers.get("x-openma-proxy-workspace")?.trim() || "default";
  const scopesCsv = request.headers.get("x-openma-proxy-scopes")?.trim() || "*";
  const expectedBytes = await hmacSha256Bytes(
    secret,
    `${subject}|${workspaceId}|${expSecs}|${scopesCsv}`,
  );
  const expectedHex = bytesToHex(expectedBytes);
  if (!constantTimeEqualBytes(TEXT_ENCODER.encode(expectedHex), TEXT_ENCODER.encode(sigHex.toLowerCase()))) {
    return null;
  }
  return {
    workspaceId,
    subjectId: subject,
    scopes: scopesCsv.split(",").map((s) => s.trim()).filter(Boolean),
    authKind: "trusted_proxy",
  };
}

export function requireAuth(request, env = {}, subjectId = "cloud-operator") {
  const configuredKey = env.OPENMA_API_KEY || "oma_dev_local";
  const provided =
    request.headers.get("x-api-key")?.trim() ||
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ||
    "";
  if (!provided || provided !== configuredKey) {
    return null;
  }
  return {
    workspaceId:
      request.headers.get("x-openma-workspace")?.trim() ||
      env.OPENMA_WORKSPACE_ID?.trim() ||
      "default",
    subjectId,
    scopes: ["*"],
    authKind: "api_key",
  };
}

export async function requireAuthAsync(request, env = {}, subjectId = "cloud-operator") {
  const proxyPrincipal = await verifyTrustedProxyHeaders(request, env);
  if (proxyPrincipal) return proxyPrincipal;

  const hasJwks = Boolean(env.OPENMA_AUTH_JWKS_URL || env.OPENMA_AUTH_JWKS_JSON);
  if (hasJwks || env.OPENMA_AUTH_JWT_SECRET) {
    const authHdr = request.headers.get("authorization")?.trim() || "";
    const bearer = /^Bearer\s+/i.test(authHdr) ? authHdr.replace(/^Bearer\s+/i, "").trim() : "";
    const cookieNames = [
      ...(env.OPENMA_AUTH_COOKIE_NAME ? [String(env.OPENMA_AUTH_COOKIE_NAME).trim()] : []),
      "openma_session",
      "better-auth.session_token",
    ];
    const jwtCandidate =
      (bearer.split(".").length === 3 ? bearer : null) || extractCookieToken(request, cookieNames);
    if (jwtCandidate) {
      if (hasJwks) {
        const jwksPrincipal = await verifyJwksJwt(
          jwtCandidate,
          env,
          request.headers.get("x-openma-workspace"),
        );
        if (jwksPrincipal) return jwksPrincipal;
      }
      if (env.OPENMA_AUTH_JWT_SECRET) {
        const jwtPrincipal = await verifyHs256Jwt(
          jwtCandidate,
          env,
          request.headers.get("x-openma-workspace"),
        );
        if (jwtPrincipal) return jwtPrincipal;
      }
    }
  }

  return requireAuth(request, env, subjectId);
}

/**
 * Validates optional official CMA `event_deltas[]` stream query parameter
 * (`managed-agents-2026-04-01`, Issue #585), matching Rust `openma-host` 1:1.
 */
function parseCmaEventDeltas(url) {
  const deltas = new Set();
  for (const [key, val] of url.searchParams.entries()) {
    if (key !== "event_deltas[]" && key !== "event_deltas") continue;
    for (const item of val.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (!VALID_CMA_EVENT_DELTAS.has(item)) {
        throw new KernelHttpError(
          400,
          "invalid_request",
          `Invalid request field event_deltas: unsupported delta type '${item}' (expected 'agent.message' or 'agent.thinking')`,
        );
      }
      deltas.add(item);
    }
  }
  return deltas;
}

/**
 * Head-table-driven O(K * limit) cross-thread session event reader with transparent cold-tiering:
 * - Uses single-RPC `hotStore.readSessionHotSnapshot` when available (1 DO RPC for ALL heads + hot tails!)
 * - Runs cold Seekable Zstd Range reads concurrently across threads (and concurrently with hot SQL on PG/D1)
 * - Performs ZERO object reads when `after_seq >= archived_seq` and ZERO hot SQL reads when frozen.
 */
async function readSessionEventsViaHotStore(
  hotStore,
  watermarks,
  perThreadCap,
  { blobPort = null, typeSet = null, dispatchWasm = null, onlyThreadId = null, timings = null } = {},
) {
  let threads;
  let preloadedHotByThread = null;

  const tDb0 = performance.now();
  if (typeof hotStore.readSessionHotSnapshot === "function") {
    const snap = await hotStore.readSessionHotSnapshot(watermarks, perThreadCap, onlyThreadId);
    threads = snap?.heads ?? [];
    preloadedHotByThread = snap?.hot_events_by_thread ?? {};
  } else if (onlyThreadId) {
    const h = await hotStore.readThreadHead(onlyThreadId);
    threads = h ? [h] : [];
  } else {
    threads = await hotStore.listSessionHeads();
  }
  if (timings) timings.dbMs = (timings.dbMs || 0) + (performance.now() - tDb0);

  if ((!threads || threads.length === 0) && !onlyThreadId && hotStore.listAllSessionEventsFallback) {
    const tFb0 = performance.now();
    const all = await hotStore.listAllSessionEventsFallback();
    if (timings) timings.dbMs = (timings.dbMs || 0) + (performance.now() - tFb0);
    return all.filter((ev) => ev.thread_seq > Number(watermarks[ev.thread_id] ?? 0));
  }
  if (!threads || threads.length === 0) return [];

  const threadChunks = await Promise.all(
    threads.map(async (t) => {
      const tid = t.thread_id;
      const appliedSeq = Number(t.applied_seq ?? 0);
      const archivedSeq = Number(t.archived_seq ?? 0);
      const afterSeq = Number(watermarks[tid] ?? 0);
      if (afterSeq >= appliedSeq) {
        return [];
      }
      const needsCold = Boolean(blobPort && archivedSeq > afterSeq && t.archive_manifest_key);
      const hotAfterSeq = needsCold ? Math.max(afterSeq, archivedSeq) : afterSeq;
      const needsHotFetch = preloadedHotByThread === null && hotAfterSeq < appliedSeq;

      const coldPromise = needsCold
        ? (async () => {
            const tOss0 = performance.now();
            const cold = await readColdThreadEvents({
              blobPort,
              head: t,
              afterSeq,
              typeSet,
              dispatchWasm,
            });
            if (timings) timings.ossMs = (timings.ossMs || 0) + (performance.now() - tOss0);
            return cold.events;
          })()
        : Promise.resolve([]);

      const hotPromise = needsHotFetch
        ? (async () => {
            const tH0 = performance.now();
            const rows = await hotStore.listThreadEvents(tid, hotAfterSeq, perThreadCap);
            if (timings) timings.dbMs = (timings.dbMs || 0) + (performance.now() - tH0);
            return rows;
          })()
        : Promise.resolve(preloadedHotByThread ? (preloadedHotByThread[tid] ?? []) : []);

      const [coldEvents, hotRows] = await Promise.all([coldPromise, hotPromise]);
      const bySeq = new Map();
      for (const ev of coldEvents) bySeq.set(Number(ev.thread_seq), ev);
      for (const ev of hotRows) bySeq.set(Number(ev.thread_seq), ev);
      return [...bySeq.values()];
    }),
  );

  const merged = [];
  for (const chunk of threadChunks) {
    for (const ev of chunk) merged.push(ev);
  }
  if (onlyThreadId) {
    merged.sort((a, b) => a.thread_seq - b.thread_seq);
  } else {
    merged.sort(compareSessionEvents);
  }
  return merged;
}

async function putKernelBlob(storage, blobPort, workspaceId, kind, blobKey, sha, content, nowMs) {
  const bytes = TEXT_ENCODER.encode(content);
  if (blobPort) {
    await blobPort.put(blobKey, bytes, sha);
    return bytes.byteLength;
  }
  await storage.putKvBlob(workspaceId, kind, sha, content, nowMs);
  return bytes.byteLength;
}

async function getKernelBlobUtf8(storage, blobPort, workspaceId, kind, blobKey, sha) {
  if (blobPort) {
    try {
      const bytes = await blobPort.get(blobKey);
      if (bytes) return TEXT_DECODER.decode(bytes);
    } catch {
      // Fall back to kv_entries when object was stored prior to BlobPort enablement
    }
  }
  return storage.getKvBlob(workspaceId, kind, sha);
}

/**
 * Builds the unified Hono HTTP Server Port (`app.fetch`) for any Fetch-based cloud runtime
 * (Vercel Serverless, Cloudflare Workers, Bun, Deno, or local Node test harness).
 */
export function createKernelApp(adapter) {
  const {
    runtimeName,
    subjectId = "cloud-operator",
    compactOwnerPrefix = "cloud_compact",
    env = {},
    dispatchWasm,
    getWasmStats,
    getHealth,
    getBenchMeta = () => ({}),
    ensureReady = null,
    getStorage,
    getBlobPort = () => null,
    getClaimCheckThreshold = () => resolveClaimCheckThreshold(env),
    afterUserEventsAppend = null,
    healthAliases = [],
    blobMissingMessage = "Configure a BlobPort backend (R2 / S3 / Vercel Blob) to enable cold offloading",
    registerExtraRoutes = null,
  } = adapter;

  const app = new Hono();

  // Global CORS preflight
  app.options("*", () => new Response(null, { status: 204, headers: CORS_HEADERS }));

  // Unified error handler translating `KernelHttpError` cleanly with CORS headers
  app.onError((err) => {
    if (err instanceof KernelHttpError) {
      return errorResp(err.status, err.code, err.message);
    }
    const status = Number(err?.status) || 500;
    const code = err?.code || (status === 409 ? "conflict" : "internal_error");
    return errorResp(status, code, String(err?.message || err));
  });

  // 1. Public health + WASM ILVM parity probe (never leaks credentials)
  const healthHandler = async (c) => {
    const { parsed: parity, elapsedMs: parityMs } = dispatchWasm({
      op: "run_kernel_ilvm_parity_suite",
    });
    const stats = getWasmStats();
    const payload = await getHealth(c, { parity, parityMs, stats });
    return jsonResp(payload);
  };
  app.get("/healthz", healthHandler);
  for (const alias of healthAliases) {
    app.get(alias, healthHandler);
  }

  // 2. Live WASM overhead benchmark (apples-to-apples across Vercel & Cloudflare)
  app.get("/internal/wasm-bench", (c) => {
    const url = new URL(c.req.url);
    const iters = Math.min(500, Math.max(1, Number(url.searchParams.get("iters") || "50")));
    const historyLen = Math.min(200, Math.max(1, Number(url.searchParams.get("history") || "1")));
    const sampleEntries = Array.from({ length: historyLen }, (_, idx) => ({
      seq: idx + 1,
      action: null,
      observation: {
        Deterministic: {
          action_id: `evt_${idx + 1}`,
          payload: {
            text: `benchmark history entry #${idx + 1} with representative metadata payload`,
          },
          cost_picodollars: 0,
        },
      },
    }));
    const sampleBytes = TEXT_ENCODER.encode(JSON.stringify(sampleEntries)).length;
    const times = [];
    let lastStepKind = null;
    for (let i = 0; i < iters; i += 1) {
      const { parsed: stepRes, elapsedMs } = dispatchWasm({
        op: "reduce_stateless_step",
        episode_id: `bench_${i}`,
        lease_epoch: 1,
        shield_level: "AskBeforeMutate",
        budget: {
          max_steps: 10,
          spent_steps: 1,
          max_cost_picodollars: 1_000_000,
          spent_cost_picodollars: 0,
        },
        history: { thread_id: "main", entries: sampleEntries },
        priors: { memory_mounts: [], available_options: [] },
        proposal: { Terminate: { output: { text: "ok" } } },
      });
      if (!stepRes.ok) {
        return errorResp(500, "wasm_bench_error", stepRes.error || "WASM step failed");
      }
      times.push(elapsedMs);
      lastStepKind = Object.keys(stepRes.result || {})[0] ?? null;
    }
    const { parsed: parityRes, elapsedMs: parityMs } = dispatchWasm({
      op: "run_kernel_ilvm_parity_suite",
    });

    const sorted = [...times].sort((a, b) => a - b);
    const sum = times.reduce((a, b) => a + b, 0);
    return jsonResp({
      runtime: runtimeName,
      ...getBenchMeta(),
      iters,
      history_entries: historyLen,
      history_payload_bytes: sampleBytes,
      ...getWasmStats(),
      avg_dispatch_ms: Number((sum / times.length).toFixed(4)),
      p50_dispatch_ms: sorted[Math.floor(sorted.length * 0.5)] ?? 0,
      p95_dispatch_ms: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
      max_dispatch_ms: sorted[sorted.length - 1] ?? 0,
      total_cpu_ms: Number(sum.toFixed(3)),
      ilvm_parity_ms: parityMs,
      ilvm_anti_vacuity_rejected: parityRes.result?.anti_vacuity_rejected ?? null,
      speculative_prefetch_anti_vacuity_rejected:
        parityRes.result?.speculative_prefetch_anti_vacuity_rejected ?? null,
      last_step_kind: lastStepKind,
    });
  });

  // Optional platform-specific routes (e.g., Vercel `/internal/vercel/cron-tick`)
  if (registerExtraRoutes) {
    registerExtraRoutes(app, { ensureReady, requireAuth: (req) => requireAuth(req, env, subjectId) });
  }

  // Readiness + Auth middleware for `/internal/cas-test` and all `/v1/*` routes
  const guardedMiddleware = async (c, next) => {
    if (ensureReady) {
      const notReady = await ensureReady(c);
      if (notReady) return notReady;
    }
    const principal = await requireAuthAsync(c.req.raw, env, subjectId);
    if (!principal) {
      return errorResp(401, "unauthorized", "Missing or invalid API key, JWT, session cookie, or BFF proxy signature");
    }
    c.set("principal", principal);
    return next();
  };
  app.use("/internal/cas-test", guardedMiddleware);
  app.use("/v1/*", guardedMiddleware);

  // 2b. Authenticated principal introspection (`/v1/auth/session`) — 100% 3-runtime parity
  app.get("/v1/auth/session", (c) => {
    const principal = c.get("principal");
    return jsonResp(
      {
        authenticated: true,
        workspace_id: principal.workspaceId,
        subject_id: principal.subjectId,
        scopes: principal.scopes ?? ["*"],
      },
      200,
    );
  });

  // 3. Adversarial 6-CAS + Cold Hibernation + Compaction/Archive verification endpoint
  app.post("/internal/cas-test", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const testSession = nextId("sess_cas");
    const hotStore = storage.forSession(principal.workspaceId, testSession);
    const report = await hotStore.runCasTest();
    const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    return jsonResp({ ...report, session_id: testSession, ...extra });
  });

  // 3b. Models catalog (`/v1/models`, `/v1/models/:modelId`) — 100% Ring 1 WASM parity
  app.get("/v1/models", (c) => {
    const url = new URL(c.req.url);
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw !== null ? Number(limitRaw) : undefined;
    const lifecycle = url.searchParams.getAll("lifecycle[]");
    const { parsed } = dispatchWasm({
      op: "list_models",
      after_id: url.searchParams.get("after_id") || null,
      before_id: url.searchParams.get("before_id") || null,
      limit: Number.isFinite(limit) ? limit : null,
      lifecycle: lifecycle.length > 0 ? lifecycle : null,
    });
    if (!parsed.ok) return errorResp(500, "wasm_error", parsed.error || "list_models failed");
    return jsonResp(parsed.result, 200);
  });

  app.get("/v1/models/:modelId", (c) => {
    const modelId = c.req.param("modelId");
    const { parsed } = dispatchWasm({ op: "get_model", model_id: modelId });
    if (!parsed.ok) return errorResp(404, "not_found", `model '${modelId}' was not found`);
    return jsonResp(parsed.result, 200);
  });

  // 3c. Environments Control Plane (`/v1/environments` backed by generic `bonds` table, zero new kernel tables)
  const ENV_TEMPLATE_BOND_KIND = "environment_template";
  const bondToEnvJson = (b) => {
    const cfg = b.config || {};
    const archivedAt =
      b.status === "archived"
        ? new Date(Number(cfg.archived_at_ms ?? b.updated_at_ms)).toISOString()
        : null;
    const out = {
      id: b.bond_id,
      type: "environment",
      workspace_id: b.workspace_id,
      name: cfg.name || b.bond_id,
      description: cfg.description ?? null,
      config: cfg.config ?? { type: "cloud" },
      metadata: cfg.metadata ?? {},
      scope: cfg.scope ?? null,
      prep_strategy: cfg.prep_strategy ?? "build_kit_first",
      status: b.status,
      archived_at: archivedAt,
      created_at: new Date(b.created_at_ms).toISOString(),
      updated_at: new Date(b.updated_at_ms).toISOString(),
      created_at_ms: b.created_at_ms,
      updated_at_ms: b.updated_at_ms,
    };
    if (cfg._oma != null) out._oma = cfg._oma;
    return out;
  };

  app.post("/v1/environments", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "environment name cannot be empty");
    const now = Date.now();
    const envConfig = req.config ?? {
      type: "cloud",
      networking: { type: "unrestricted" },
      packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
    };
    const storedCfg = {
      name,
      description: req.description ?? null,
      config: envConfig,
      metadata: req.metadata && typeof req.metadata === "object" ? req.metadata : {},
      scope: req.scope ?? null,
      prep_strategy: req.prep_strategy || "build_kit_first",
    };
    if (req._oma !== undefined) storedCfg._oma = req._oma;
    const saved = await storage.upsertBond({
      workspace_id: principal.workspaceId,
      bond_id: req.environment_id || nextId("env"),
      kind: ENV_TEMPLATE_BOND_KIND,
      endpoint: envConfig?.type || "cloud",
      config: storedCfg,
      status: "active",
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(bondToEnvJson(saved), 201);
  });

  app.get("/v1/environments", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const inc = (new URL(c.req.url).searchParams.get("include_archived") || "").toLowerCase();
    const includeArchived = inc === "true" || inc === "1";
    const bonds = await storage.listBonds(principal.workspaceId);
    const data = bonds
      .filter((b) => b.kind === ENV_TEMPLATE_BOND_KIND)
      .filter((b) => includeArchived || b.status !== "archived")
      .map(bondToEnvJson);
    return jsonResp({ data, next_page: null });
  });

  app.get("/v1/environments/:envId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("envId"));
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    return jsonResp(bondToEnvJson(b));
  });

  const updateEnvironmentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("envId"));
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    const req = await c.req.json().catch(() => ({}));
    const nextCfg = { ...(b.config || {}) };
    let endpoint = b.endpoint;
    if (req.name !== undefined) {
      const n = String(req.name ?? "").trim();
      if (!n) return errorResp(400, "invalid_request", "environment name cannot be empty");
      nextCfg.name = n;
    }
    if (req.description !== undefined) nextCfg.description = req.description;
    if (req.config !== undefined) {
      nextCfg.config = req.config;
      if (req.config?.type) endpoint = req.config.type;
    }
    if (req.metadata !== undefined) nextCfg.metadata = req.metadata;
    if (req.scope !== undefined) nextCfg.scope = req.scope;
    if (req.prep_strategy !== undefined) nextCfg.prep_strategy = req.prep_strategy;
    if (req._oma !== undefined) nextCfg._oma = req._oma;
    const saved = await storage.upsertBond({
      ...b,
      endpoint,
      config: nextCfg,
      updated_at_ms: Date.now(),
    });
    return jsonResp(bondToEnvJson(saved));
  };
  app.post("/v1/environments/:envId", updateEnvironmentHandler);
  app.patch("/v1/environments/:envId", updateEnvironmentHandler);

  app.post("/v1/environments/:envId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("envId"));
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    const now = Date.now();
    const nextCfg = { ...(b.config || {}) };
    if (b.status !== "archived") nextCfg.archived_at_ms = now;
    const saved = await storage.upsertBond({
      ...b,
      status: "archived",
      config: nextCfg,
      updated_at_ms: now,
    });
    return jsonResp(bondToEnvJson(saved));
  });

  app.delete("/v1/environments/:envId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const envId = c.req.param("envId");
    const b = await storage.getBond(principal.workspaceId, envId);
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    await storage.deleteBond(principal.workspaceId, envId);
    return jsonResp({ id: envId, type: "environment_deleted", deleted: true });
  });

  app.post("/v1/environments/:envId/plan-layers", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("envId"));
    if (!b || b.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    const req = await c.req.json().catch(() => ({}));
    const storedCfg = b.config || {};
    const imageAlias = storedCfg._oma?.sandbox_image || null;
    const { parsed } = dispatchWasm({
      op: "plan_env_layers",
      request: {
        workspace_id: principal.workspaceId,
        provider: req.provider || b.endpoint || "cloud",
        base_image: req.base_image || imageAlias || "openma-base:latest",
        image_alias: imageAlias,
        arch: req.arch || null,
        strategy: req.strategy || storedCfg.prep_strategy || "build_kit_first",
        sandbox_native_available: req.sandbox_native_available ?? false,
        buildkit_available: req.buildkit_available ?? true,
        packages: storedCfg.config?.packages || {},
        github_repos: Array.isArray(req.github_repos) ? req.github_repos : [],
      },
    });
    if (!parsed.ok) return errorResp(400, "invalid_layer_plan", parsed.error || "invalid layer plan");
    return jsonResp(parsed.result, 200);
  });

  // 3b. First-Class `environment_build` (`envb_*`) Entity — Single-Flight BuildKit / Snapshot
  //     Materialization & Parent-Child Layer Stacking (`INV-S19`, `INV-L17`)
  const ENV_BUILD_BOND_KIND = "environment_build";
  const formatEnvBuildJson = (rec, singleFlightDeduped = undefined) => {
    const out = {
      ...rec,
      created_at: new Date(rec.created_at_ms).toISOString(),
      updated_at: new Date(rec.updated_at_ms).toISOString(),
      completed_at: rec.completed_at_ms != null ? new Date(rec.completed_at_ms).toISOString() : null,
      archived_at: rec.archived_at_ms != null ? new Date(rec.archived_at_ms).toISOString() : null,
    };
    if (singleFlightDeduped !== undefined) {
      out.single_flight_deduped = singleFlightDeduped;
    }
    return out;
  };
  const bondToEnvBuild = (b) => (b && b.kind === ENV_BUILD_BOND_KIND && b.config ? b.config : null);
  const envBuildToBond = (rec) => ({
    workspace_id: rec.workspace_id,
    bond_id: rec.id,
    kind: ENV_BUILD_BOND_KIND,
    endpoint: rec.top_layer_key,
    config: rec,
    status: rec.status,
    created_at_ms: rec.created_at_ms,
    updated_at_ms: rec.updated_at_ms,
  });

  const createEnvBuildInner = async (c, envId, req) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const envBond = await storage.getBond(principal.workspaceId, envId);
    if (!envBond || envBond.kind !== ENV_TEMPLATE_BOND_KIND) {
      return errorResp(404, "not_found", "environment not found");
    }
    if (envBond.status === "archived") {
      return errorResp(409, "environment_archived", "cannot build an archived environment");
    }
    const storedCfg = envBond.config || {};
    const imageAlias = storedCfg._oma?.sandbox_image || null;
    const rawRepos = Array.isArray(req?.github_repos) ? req.github_repos : [];
    const { parsed: planParsed } = dispatchWasm({
      op: "plan_env_layers",
      request: {
        workspace_id: principal.workspaceId,
        provider: req?.provider || envBond.endpoint || "cloud",
        base_image: req?.base_image || imageAlias || "openma-base:latest",
        image_alias: imageAlias,
        arch: req?.arch || null,
        strategy: req?.strategy || storedCfg.prep_strategy || "build_kit_first",
        sandbox_native_available: req?.sandbox_native_available ?? false,
        buildkit_available: req?.buildkit_available ?? true,
        packages: storedCfg.config?.packages || {},
        github_repos: rawRepos,
      },
    });
    if (!planParsed.ok) {
      return errorResp(400, "invalid_layer_plan", planParsed.error || "invalid layer plan");
    }
    const plan = planParsed.result;
    const lastLayer = plan.layers[plan.layers.length - 1];
    const parentLayerKey = lastLayer?.parent_layer_key ?? null;
    const sanitizedRepos = plan.layers
      .filter((l) => l.kind === "github_repo_overlay")
      .map((l) => ({
        url: l.descriptor?.url,
        resolved_commit_sha: l.descriptor?.resolved_commit_sha,
        requested_ref: l.descriptor?.requested_ref ?? null,
        mount_path: l.descriptor?.mount_path,
        is_private: Boolean(l.descriptor?.is_private ?? true),
      }));

    const allBonds = await storage.listBonds(principal.workspaceId);
    const existingBuilds = allBonds.map(bondToEnvBuild).filter(Boolean);
    const now = Date.now();

    if (!plan.skip_layer_cache && !req?.force_rebuild) {
      const hit = existingBuilds.find(
        (b) =>
          b.environment_id === envId &&
          b.top_layer_key === plan.top_layer_key &&
          b.backend === plan.effective_backend &&
          (b.status === "building" || b.status === "ready"),
      );
      if (hit) {
        const updated = {
          ...hit,
          cache_hits: Number(hit.cache_hits || 0) + 1,
          updated_at_ms: now,
        };
        await storage.upsertBond(envBuildToBond(updated));
        return jsonResp(formatEnvBuildJson(updated, true), 200);
      }
    }

    const parentBuildId =
      req?.parent_build_id ||
      (parentLayerKey
        ? existingBuilds.find(
            (b) =>
              b.environment_id === envId &&
              b.top_layer_key === parentLayerKey &&
              (b.status === "building" || b.status === "ready"),
          )?.id || null
        : null);

    let rec = {
      id: req?.build_id || nextId("envb"),
      type: "environment_build",
      workspace_id: principal.workspaceId,
      environment_id: envId,
      parent_build_id: parentBuildId,
      strategy: plan.strategy,
      backend: plan.effective_backend,
      status: "building",
      top_layer_key: plan.top_layer_key,
      parent_layer_key: parentLayerKey,
      skip_layer_cache: Boolean(plan.skip_layer_cache),
      layers: plan.layers,
      github_repos: sanitizedRepos,
      artifact_ref: null,
      secrets_scrubbed: false,
      build_epoch: 1,
      cache_hits: 0,
      error_message: null,
      metadata: req?.metadata && typeof req.metadata === "object" ? req.metadata : {},
      created_at_ms: now,
      updated_at_ms: now,
      completed_at_ms: null,
      archived_at_ms: null,
    };

    if (req?.artifact_ref !== undefined && req?.artifact_ref !== null) {
      const { parsed: tr } = dispatchWasm({
        op: "transition_env_build",
        build: rec,
        next_status: "ready",
        artifact_ref: String(req.artifact_ref),
        secrets_scrubbed: req.secrets_scrubbed ?? true,
        now_ms: now,
      });
      if (!tr.ok) {
        return errorResp(400, "invalid_build_transition", tr.error || "invalid build transition");
      }
      rec = tr.result;
    }

    await storage.upsertBond(envBuildToBond(rec));
    return jsonResp(formatEnvBuildJson(rec, false), 201);
  };

  app.post("/v1/environments/:envId/builds", async (c) => {
    const req = await c.req.json().catch(() => ({}));
    return createEnvBuildInner(c, c.req.param("envId"), req);
  });

  app.post("/v1/environment_builds", async (c) => {
    const req = await c.req.json().catch(() => ({}));
    const envId = String(req?.environment_id ?? "").trim();
    if (!envId) return errorResp(400, "invalid_request", "environment_id is required");
    return createEnvBuildInner(c, envId, req);
  });

  const listEnvBuildsInner = async (c, envFilter) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const qp = new URL(c.req.url).searchParams;
    const targetEnv = envFilter || qp.get("environment_id");
    const statusFilter = qp.get("status");
    const backendFilter = qp.get("backend");
    const keyFilter = qp.get("top_layer_key");
    const inc = (qp.get("include_archived") || "").toLowerCase();
    const includeArchived = inc === "true" || inc === "1";
    const bonds = await storage.listBonds(principal.workspaceId);
    const data = bonds
      .map(bondToEnvBuild)
      .filter(Boolean)
      .filter((b) => !targetEnv || b.environment_id === targetEnv)
      .filter((b) => includeArchived || b.status !== "archived")
      .filter((b) => !statusFilter || b.status === statusFilter)
      .filter((b) => !backendFilter || b.backend === backendFilter)
      .filter((b) => !keyFilter || b.top_layer_key === keyFilter)
      .map((b) => formatEnvBuildJson(b));
    return jsonResp({ data, next_page: null });
  };
  app.get("/v1/environments/:envId/builds", (c) => listEnvBuildsInner(c, c.req.param("envId")));
  app.get("/v1/environment_builds", (c) => listEnvBuildsInner(c, null));

  app.get("/v1/environments/:envId/builds/:buildId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("buildId"));
    const rec = bondToEnvBuild(b);
    if (!rec || rec.environment_id !== c.req.param("envId")) {
      return errorResp(404, "not_found", "environment_build not found");
    }
    return jsonResp(formatEnvBuildJson(rec));
  });

  app.get("/v1/environment_builds/:buildId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("buildId"));
    const rec = bondToEnvBuild(b);
    if (!rec) return errorResp(404, "not_found", "environment_build not found");
    return jsonResp(formatEnvBuildJson(rec));
  });

  app.get("/v1/environment_builds/:buildId/dockerfile", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("buildId"));
    const rec = bondToEnvBuild(b);
    if (!rec) return errorResp(404, "not_found", "environment_build not found");
    const { parsed } = dispatchWasm({
      op: "render_env_dockerfile",
      plan: {
        strategy: rec.strategy,
        sandbox_native_available: rec.backend === "sandbox_native",
        buildkit_available: rec.backend === "build_kit",
        effective_backend: rec.backend,
        skip_layer_cache: Boolean(rec.skip_layer_cache),
        layers: rec.layers || [],
        top_layer_key: rec.top_layer_key,
      },
    });
    if (!parsed.ok) return errorResp(400, "invalid_layer_plan", parsed.error || "dockerfile render failed");
    return new Response(parsed.result.dockerfile, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8", ...CORS_HEADERS },
    });
  });

  const transitionEnvBuildHandler = (forcedStatus = null) => async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const b = await storage.getBond(principal.workspaceId, c.req.param("buildId"));
    let rec = bondToEnvBuild(b);
    if (!rec) return errorResp(404, "not_found", "environment_build not found");
    const req = await c.req.json().catch(() => ({}));
    const now = Date.now();
    if (req?.metadata !== undefined) {
      rec = { ...rec, metadata: req.metadata, updated_at_ms: now };
    }
    const nextStatus =
      forcedStatus ||
      req?.status ||
      (c.req.path.endsWith("/complete")
        ? req?.error_message
          ? "failed"
          : "ready"
        : null);
    if (nextStatus) {
      const { parsed: tr } = dispatchWasm({
        op: "transition_env_build",
        build: rec,
        next_status: String(nextStatus),
        artifact_ref: req?.artifact_ref ?? null,
        secrets_scrubbed: req?.secrets_scrubbed ?? null,
        error_message: req?.error_message ?? null,
        now_ms: now,
      });
      if (!tr.ok) {
        return errorResp(400, "invalid_build_transition", tr.error || "invalid build transition");
      }
      rec = tr.result;
    }
    await storage.upsertBond(envBuildToBond(rec));
    return jsonResp(formatEnvBuildJson(rec));
  };
  app.post("/v1/environment_builds/:buildId", transitionEnvBuildHandler(null));
  app.patch("/v1/environment_builds/:buildId", transitionEnvBuildHandler(null));
  app.post("/v1/environment_builds/:buildId/complete", transitionEnvBuildHandler(null));
  app.post("/v1/environment_builds/:buildId/invalidate", transitionEnvBuildHandler("gone"));
  app.post("/v1/environment_builds/:buildId/archive", transitionEnvBuildHandler("archived"));

  app.delete("/v1/environment_builds/:buildId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const buildId = c.req.param("buildId");
    const b = await storage.getBond(principal.workspaceId, buildId);
    if (!bondToEnvBuild(b)) return errorResp(404, "not_found", "environment_build not found");
    await storage.deleteBond(principal.workspaceId, buildId);
    return jsonResp({ id: buildId, type: "environment_build_deleted", deleted: true });
  });

  // 3c. Open-Source White-Box Governance (`/v1/governance/quota`, `/v1/governance/pricing`)
  //     + Pluggable Admission Hook (`budget_reached` guardrail)
  const WORKSPACE_QUOTA_BOND_KIND = "workspace_quota";
  const WORKSPACE_QUOTA_BOND_ID = "quota_policy";
  const WHITEBOX_PRICING_BOND_KIND = "whitebox_pricing";
  const WHITEBOX_PRICING_BOND_ID = "pricing_table";

  const loadWorkspaceQuota = async (storage, workspaceId) => {
    const b = await storage.getBond(workspaceId, WORKSPACE_QUOTA_BOND_ID);
    return b && b.kind === WORKSPACE_QUOTA_BOND_KIND && b.config ? b.config : {};
  };

  const loadWorkspacePricing = async (storage, workspaceId) => {
    const b = await storage.getBond(workspaceId, WHITEBOX_PRICING_BOND_ID);
    return b && b.kind === WHITEBOX_PRICING_BOND_KIND && b.config ? b.config : { overrides: {} };
  };

  const summarizeWorkspaceUsage = async (storage, workspaceId) => {
    const [usage, sessions] = await Promise.all([
      storage.listUsageEvents(workspaceId, null),
      storage.listSessions(workspaceId),
    ]);
    const activeSessions = sessions.filter((s) => s.status !== "archived").length;
    let inputTokens = 0;
    let outputTokens = 0;
    let spentCost = 0;
    for (const u of usage) {
      inputTokens += Number(u.input_tokens || 0);
      outputTokens += Number(u.output_tokens || 0);
      spentCost += Number(u.cost_picodollars || 0);
    }
    return {
      events_count: usage.length,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
      spent_cost_picodollars: spentCost,
      active_sessions: activeSessions,
    };
  };

  const evaluateCloudAdmission = async (storage, workspaceId, sessionId, action) => {
    const policy = await loadWorkspaceQuota(storage, workspaceId);
    if (
      policy.max_cost_picodollars != null ||
      policy.max_total_tokens != null ||
      policy.max_active_sessions != null
    ) {
      const usage = await summarizeWorkspaceUsage(storage, workspaceId);
      const { parsed } = dispatchWasm({
        op: "evaluate_workspace_quota",
        policy,
        spent_cost_picodollars: usage.spent_cost_picodollars,
        spent_total_tokens: usage.total_tokens,
        active_sessions: action === "create_session" ? usage.active_sessions : 0,
        projected_additional_cost_picodollars: 0,
      });
      if (parsed.ok && parsed.result?.decision === "deny") {
        return parsed.result;
      }
    }
    const webhookUrl = String(env?.OPENMA_ADMISSION_WEBHOOK_URL || "").trim();
    if (webhookUrl) {
      const failClosed = !["0", "false", "no"].includes(
        String(env?.OPENMA_ADMISSION_FAIL_CLOSED ?? "true").toLowerCase(),
      );
      try {
        const headers = { "content-type": "application/json" };
        if (env?.OPENMA_ADMISSION_WEBHOOK_SECRET) {
          headers["x-openma-admission-secret"] = String(env.OPENMA_ADMISSION_WEBHOOK_SECRET);
        }
        const resp = await fetch(webhookUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            workspace_id: workspaceId,
            session_id: sessionId,
            action,
            projected_cost_picodollars: 0,
          }),
        });
        const body = await resp.json().catch(() => null);
        if (!resp.ok) {
          return (
            body?.decision === "deny"
              ? body
              : {
                  decision: "deny",
                  code: resp.status === 402 ? "budget_reached" : "admission_denied",
                  reason: `external admission webhook rejected request (HTTP ${resp.status})`,
                }
          );
        }
        if (body?.decision === "deny") return body;
      } catch (err) {
        if (failClosed) {
          return {
            decision: "deny",
            code: "admission_unavailable",
            reason: `external admission webhook unreachable: ${String(err?.message || err)}`,
            retry_after_ms: 1000,
          };
        }
      }
    }
    return { decision: "allow" };
  };

  app.get("/v1/governance/quota", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const policy = await loadWorkspaceQuota(storage, principal.workspaceId);
    const usage = await summarizeWorkspaceUsage(storage, principal.workspaceId);
    const { parsed } = dispatchWasm({
      op: "evaluate_workspace_quota",
      policy,
      spent_cost_picodollars: usage.spent_cost_picodollars,
      spent_total_tokens: usage.total_tokens,
      active_sessions: usage.active_sessions,
      projected_additional_cost_picodollars: 0,
    });
    return jsonResp({
      workspace_id: principal.workspaceId,
      policy,
      usage,
      admission: parsed.ok ? parsed.result : { decision: "allow" },
    });
  });

  const setQuotaHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const policy = await c.req.json().catch(() => ({}));
    const now = Date.now();
    await storage.upsertBond({
      workspace_id: principal.workspaceId,
      bond_id: WORKSPACE_QUOTA_BOND_ID,
      kind: WORKSPACE_QUOTA_BOND_KIND,
      endpoint: "local://quota",
      config: policy,
      status: "active",
      created_at_ms: now,
      updated_at_ms: now,
    });
    const usage = await summarizeWorkspaceUsage(storage, principal.workspaceId);
    const { parsed } = dispatchWasm({
      op: "evaluate_workspace_quota",
      policy,
      spent_cost_picodollars: usage.spent_cost_picodollars,
      spent_total_tokens: usage.total_tokens,
      active_sessions: usage.active_sessions,
      projected_additional_cost_picodollars: 0,
    });
    return jsonResp({
      workspace_id: principal.workspaceId,
      policy,
      usage,
      admission: parsed.ok ? parsed.result : { decision: "allow" },
    });
  };
  app.post("/v1/governance/quota", setQuotaHandler);
  app.put("/v1/governance/quota", setQuotaHandler);

  app.get("/v1/governance/pricing", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const table = await loadWorkspacePricing(storage, principal.workspaceId);
    return jsonResp({
      workspace_id: principal.workspaceId,
      unit: "picodollars_per_token",
      picodollars_per_dollar: 1_000_000_000_000,
      overrides: table.overrides || {},
    });
  });

  const setPricingHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const body = await c.req.json().catch(() => ({}));
    const table = { overrides: body?.overrides && typeof body.overrides === "object" ? body.overrides : {} };
    const now = Date.now();
    await storage.upsertBond({
      workspace_id: principal.workspaceId,
      bond_id: WHITEBOX_PRICING_BOND_ID,
      kind: WHITEBOX_PRICING_BOND_KIND,
      endpoint: "local://pricing",
      config: table,
      status: "active",
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp({
      workspace_id: principal.workspaceId,
      unit: "picodollars_per_token",
      overrides: table.overrides,
    });
  };
  app.post("/v1/governance/pricing", setPricingHandler);
  app.put("/v1/governance/pricing", setPricingHandler);

  // 3d. Official CMA `workflow_runs` (Open Issue #400, `INV-S20`, `INV-L18`)
  const WORKFLOW_RUN_BOND_KIND = "workflow_run";
  const formatWorkflowRunJson = (rec) => ({
    ...rec,
    created_at: new Date(rec.created_at_ms).toISOString(),
    updated_at: new Date(rec.updated_at_ms).toISOString(),
    completed_at: rec.completed_at_ms != null ? new Date(rec.completed_at_ms).toISOString() : null,
    cancelled_at: rec.cancelled_at_ms != null ? new Date(rec.cancelled_at_ms).toISOString() : null,
  });
  const bondToWorkflowRun = (b) =>
    b && b.kind === WORKFLOW_RUN_BOND_KIND && b.config ? b.config : null;
  const workflowRunToBond = (rec) => ({
    workspace_id: rec.workspace_id,
    bond_id: rec.id,
    kind: WORKFLOW_RUN_BOND_KIND,
    endpoint: rec.workflow_id,
    config: rec,
    status: rec.status,
    created_at_ms: rec.created_at_ms,
    updated_at_ms: rec.updated_at_ms,
  });

  const maybeWakeBoundSession = async (c, storage, rec) => {
    if (!rec.result_unread || Number(rec.wakes_emitted || 0) >= 1 || !rec.session_id) {
      return rec;
    }
    const threadId = rec.thread_id || "main";
    const hotStore = storage.forSession(rec.workspace_id, rec.session_id);
    const now = Date.now();
    await hotStore.ensureThread(threadId, now);
    const wakeEvId = nextId("sevt");
    const wakeRes = await hotStore.appendUserEvents(
      threadId,
      [
        {
          event_id: wakeEvId,
          event_type: "user.workflow_run_result",
          dedupe_key: `wfr_result:${rec.id}`,
          payload: {
            workflow_run_id: rec.id,
            workflow_id: rec.workflow_id,
            status: rec.status,
            output: rec.output ?? null,
            error: rec.error ?? null,
          },
          is_user_input: true,
          created_at_ms: now,
        },
      ],
      now,
      "workflow_run_result",
    );
    const recordedId = wakeRes?.events?.[0]?.event_id || wakeEvId;
    const { parsed } = dispatchWasm({
      op: "transition_workflow_run",
      run: rec,
      transition: { action: "mark_result_delivered", wake_event_id: recordedId },
      now_ms: now,
    });
    const nextRec = parsed.ok ? parsed.result : rec;
    if (afterUserEventsAppend) {
      await afterUserEventsAppend({
        c,
        url: new URL(c.req.url),
        workspaceId: rec.workspace_id,
        sessionId: rec.session_id,
        threadId,
        hotStore,
        appendResult: wakeRes,
      }).catch(() => {});
    }
    return nextRec;
  };

  const createWorkflowRunInner = async (c, sessionOverride) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const wfId = String(req?.workflow_id ?? "").trim();
    if (!wfId) return errorResp(400, "invalid_request", "workflow_id cannot be empty");
    const sessionId = sessionOverride || (req?.session_id ? String(req.session_id).trim() : null) || null;
    if (sessionId && !(await storage.sessionExists(principal.workspaceId, sessionId))) {
      return errorResp(404, "not_found", "session not found");
    }
    const now = Date.now();
    let rec = {
      id: req?.run_id || nextId("wfr"),
      type: "workflow_run",
      workspace_id: principal.workspaceId,
      workflow_id: wfId,
      session_id: sessionId,
      thread_id: sessionId ? String(req?.thread_id || "main").trim() || "main" : null,
      status: "queued",
      dispatched: false,
      result_unread: false,
      wakes_emitted: 0,
      wake_event_id: null,
      input: req?.input ?? {},
      output: null,
      error: null,
      metadata: req?.metadata && typeof req.metadata === "object" ? req.metadata : {},
      created_at_ms: now,
      updated_at_ms: now,
      completed_at_ms: null,
      cancelled_at_ms: null,
    };
    if (req?.start_immediately) {
      const { parsed } = dispatchWasm({
        op: "transition_workflow_run",
        run: rec,
        transition: { action: "start" },
        now_ms: now,
      });
      if (!parsed.ok) return errorResp(400, "invalid_transition", parsed.error || "invalid start");
      rec = parsed.result;
    }
    await storage.upsertBond(workflowRunToBond(rec));
    return jsonResp(formatWorkflowRunJson(rec), 201);
  };
  app.post("/v1/workflow_runs", (c) => createWorkflowRunInner(c, null));
  app.post("/v1/sessions/:sessionId/workflow_runs", (c) =>
    createWorkflowRunInner(c, c.req.param("sessionId")),
  );

  const listWorkflowRunsInner = async (c, sessionOverride) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const qp = new URL(c.req.url).searchParams;
    const sessFilter = sessionOverride || qp.get("session_id");
    const wfFilter = qp.get("workflow_id");
    const stFilter = qp.get("status");
    const unreadOnly = ["true", "1"].includes((qp.get("unread_only") || "").toLowerCase());
    const bonds = await storage.listBonds(principal.workspaceId);
    const data = bonds
      .map(bondToWorkflowRun)
      .filter(Boolean)
      .filter((r) => !sessFilter || r.session_id === sessFilter)
      .filter((r) => !wfFilter || r.workflow_id === wfFilter)
      .filter((r) => !stFilter || r.status === stFilter)
      .filter((r) => !unreadOnly || r.result_unread)
      .map(formatWorkflowRunJson);
    return jsonResp({ data, next_page: null });
  };
  app.get("/v1/workflow_runs", (c) => listWorkflowRunsInner(c, null));
  app.get("/v1/sessions/:sessionId/workflow_runs", (c) =>
    listWorkflowRunsInner(c, c.req.param("sessionId")),
  );

  app.get("/v1/workflow_runs/:runId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = bondToWorkflowRun(await storage.getBond(principal.workspaceId, c.req.param("runId")));
    if (!rec) return errorResp(404, "not_found", "workflow_run not found");
    return jsonResp(formatWorkflowRunJson(rec));
  });

  app.post("/v1/workflow_runs/:runId/complete", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    let rec = bondToWorkflowRun(await storage.getBond(principal.workspaceId, c.req.param("runId")));
    if (!rec) return errorResp(404, "not_found", "workflow_run not found");
    const req = await c.req.json().catch(() => ({}));
    const isFail =
      String(req?.status || "").toLowerCase() === "failed" ||
      (req?.error !== undefined && req?.error !== null);
    const transition = isFail
      ? { action: "fail", error: String(req?.error || "workflow_failed") }
      : { action: "complete", output: req?.output ?? {} };
    const { parsed } = dispatchWasm({
      op: "transition_workflow_run",
      run: rec,
      transition,
      now_ms: Date.now(),
    });
    if (!parsed.ok) return errorResp(409, "invalid_transition", parsed.error || "invalid transition");
    rec = await maybeWakeBoundSession(c, storage, parsed.result);
    await storage.upsertBond(workflowRunToBond(rec));
    return jsonResp(formatWorkflowRunJson(rec));
  });

  app.post("/v1/workflow_runs/:runId/cancel", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    let rec = bondToWorkflowRun(await storage.getBond(principal.workspaceId, c.req.param("runId")));
    if (!rec) return errorResp(404, "not_found", "workflow_run not found");
    const { parsed } = dispatchWasm({
      op: "transition_workflow_run",
      run: rec,
      transition: { action: "cancel" },
      now_ms: Date.now(),
    });
    if (!parsed.ok) return errorResp(409, "invalid_transition", parsed.error || "invalid transition");
    rec = await maybeWakeBoundSession(c, storage, parsed.result);
    await storage.upsertBond(workflowRunToBond(rec));
    return jsonResp(formatWorkflowRunJson(rec));
  });

  app.post("/v1/workflow_runs/:runId/ack", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    let rec = bondToWorkflowRun(await storage.getBond(principal.workspaceId, c.req.param("runId")));
    if (!rec) return errorResp(404, "not_found", "workflow_run not found");
    if (rec.session_id) {
      rec = await maybeWakeBoundSession(c, storage, rec);
    } else {
      const { parsed } = dispatchWasm({
        op: "transition_workflow_run",
        run: rec,
        transition: { action: "mark_result_delivered", wake_event_id: null },
        now_ms: Date.now(),
      });
      if (!parsed.ok) return errorResp(409, "invalid_transition", parsed.error || "invalid ack");
      rec = parsed.result;
    }
    await storage.upsertBond(workflowRunToBond(rec));
    return jsonResp(formatWorkflowRunJson(rec));
  });

  app.delete("/v1/workflow_runs/:runId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const runId = c.req.param("runId");
    if (!bondToWorkflowRun(await storage.getBond(principal.workspaceId, runId))) {
      return errorResp(404, "not_found", "workflow_run not found");
    }
    await storage.deleteBond(principal.workspaceId, runId);
    return jsonResp({ id: runId, type: "workflow_run_deleted", deleted: true });
  });

  // 4. Agents CRUD + Versions + Archive
  app.post("/v1/agents", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json();
    const now = Date.now();
    const record = await storage.createAgent({
      workspace_id: principal.workspaceId,
      agent_id: req.agent_id || nextId("agt"),
      name: req.name || "Agent",
      version: 1,
      provider: req.provider || "local-demo",
      model: req.model || "local-demo-v2",
      harness: req.harness || "pomdp-shielded",
      spec: req.spec ?? {},
      archived_at_ms: null,
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(record, 201);
  });

  app.get("/v1/agents", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const inc = (new URL(c.req.url).searchParams.get("include_archived") || "").toLowerCase();
    const includeArchived = inc === "true" || inc === "1";
    const all = await storage.listAgents(principal.workspaceId);
    const data = includeArchived ? all : all.filter((a) => a.archived_at_ms == null);
    return jsonResp({ data });
  });

  app.get("/v1/agents/:agentId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const agt = await storage.getAgent(principal.workspaceId, c.req.param("agentId"));
    if (!agt) return errorResp(404, "not_found", "agent not found");
    return jsonResp(agt);
  });

  const updateAgentHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const updated = await storage.updateAgent(principal.workspaceId, c.req.param("agentId"), req, Date.now());
    if (!updated) return errorResp(404, "not_found", "agent not found");
    return jsonResp(updated);
  };
  app.post("/v1/agents/:agentId", updateAgentHandler);
  app.patch("/v1/agents/:agentId", updateAgentHandler);

  app.get("/v1/agents/:agentId/versions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const agentId = c.req.param("agentId");
    const agt = await storage.getAgent(principal.workspaceId, agentId);
    if (!agt) return errorResp(404, "not_found", "agent not found");
    const data = await storage.listAgentVersions(principal.workspaceId, agentId);
    return jsonResp({ data });
  });

  app.post("/v1/agents/:agentId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const archived = await storage.archiveAgent(principal.workspaceId, c.req.param("agentId"), Date.now());
    if (!archived) return errorResp(404, "not_found", "agent not found");
    return jsonResp(archived);
  });

  // 5. Sessions CRUD + Archive + Delete + Resources + ATIF/OMA/Anthropic Trajectory
  app.post("/v1/sessions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const adm = await evaluateCloudAdmission(storage, principal.workspaceId, null, "create_session");
    if (adm.decision === "deny") {
      const status = adm.code === "budget_reached" ? 402 : adm.retry_after_ms ? 429 : 403;
      return errorResp(status, adm.code || "admission_denied", adm.reason || "quota exceeded");
    }
    const req = await c.req.json();
    const now = Date.now();
    const sessionId = req.session_id || nextId("sess");
    const created = await storage.createSession({
      workspace_id: principal.workspaceId,
      session_id: sessionId,
      agent_id: req.agent_id,
      agent_version: req.agent_version,
      config: req.config ?? {},
      now_ms: now,
    });
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    await hotStore.ensureThread("main", now);
    const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    return jsonResp({ ...created, ...extra }, 201);
  });

  app.get("/v1/sessions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const inc = (new URL(c.req.url).searchParams.get("include_archived") || "").toLowerCase();
    const includeArchived = inc === "true" || inc === "1";
    const all = await storage.listSessions(principal.workspaceId);
    const data = includeArchived ? all : all.filter((s) => s.status !== "archived");
    return jsonResp({ data });
  });

  app.get("/v1/sessions/:sessionId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sess = await storage.getSession(principal.workspaceId, c.req.param("sessionId"));
    if (!sess) return errorResp(404, "not_found", "session not found");
    return jsonResp(sess);
  });

  const updateSessionHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const sess = await storage.getSession(principal.workspaceId, sessionId);
    if (!sess) return errorResp(404, "not_found", "session not found");
    const req = await c.req.json().catch(() => ({}));
    const nextCfg = { ...(sess.config || {}) };
    if (req.config && typeof req.config === "object") Object.assign(nextCfg, req.config);
    if (req.title !== undefined) nextCfg.title = req.title;
    if (req.metadata !== undefined) nextCfg.metadata = req.metadata;
    const updated = await storage.updateSession(principal.workspaceId, sessionId, nextCfg, Date.now());
    return jsonResp(updated);
  };
  app.post("/v1/sessions/:sessionId", updateSessionHandler);
  app.patch("/v1/sessions/:sessionId", updateSessionHandler);

  app.post("/v1/sessions/:sessionId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const archived = await storage.archiveSession(principal.workspaceId, c.req.param("sessionId"), Date.now());
    if (!archived) return errorResp(404, "not_found", "session not found");
    return jsonResp(archived);
  });

  app.delete("/v1/sessions/:sessionId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const deleted = await storage.deleteSession(principal.workspaceId, sessionId);
    if (!deleted) return errorResp(404, "not_found", "session not found");
    return jsonResp({ id: sessionId, type: "session_deleted", deleted: true });
  });

  app.get("/v1/sessions/:sessionId/resources", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sess = await storage.getSession(principal.workspaceId, c.req.param("sessionId"));
    if (!sess) return errorResp(404, "not_found", "session not found");
    const data = Array.isArray(sess.config?.resources) ? sess.config.resources : [];
    return jsonResp({ data, next_page: null });
  });

  app.post("/v1/sessions/:sessionId/resources", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const sess = await storage.getSession(principal.workspaceId, sessionId);
    if (!sess) return errorResp(404, "not_found", "session not found");
    const req = await c.req.json().catch(() => ({}));
    const rtype = String(req?.type ?? "").trim();
    if (!["file", "github_repository", "memory_store"].includes(rtype)) {
      return errorResp(400, "invalid_request", `unsupported session resource type '${rtype}'`);
    }
    let cleanUrl = req.url ?? undefined;
    if (rtype === "github_repository") {
      if (!req.url || !String(req.url).trim()) {
        return errorResp(400, "invalid_request", "github_repository resource requires url");
      }
      // Strip any embedded credentials (`user:token@`) and trailing `.git` / `/`
      cleanUrl = String(req.url)
        .trim()
        .replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]+@/, "$1")
        .replace(/\/+$/, "")
        .replace(/\.git$/, "");
    }
    const now = Date.now();
    const rec = {
      id: req.id || nextId("sres"),
      type: rtype,
      ...(req.file_id ? { file_id: req.file_id } : {}),
      ...(cleanUrl ? { url: cleanUrl } : {}),
      ...(req.checkout ? { checkout: req.checkout } : {}),
      ...(req.mount_path ? { mount_path: req.mount_path } : {}),
      ...(req.memory_store_id ? { memory_store_id: req.memory_store_id } : {}),
      ...(req.access ? { access: req.access } : {}),
      ...(req.instructions ? { instructions: req.instructions } : {}),
      created_at_ms: now,
      updated_at_ms: now,
    };
    const list = Array.isArray(sess.config?.resources) ? [...sess.config.resources, rec] : [rec];
    await storage.updateSession(principal.workspaceId, sessionId, { ...(sess.config || {}), resources: list }, now);
    return jsonResp(rec, 201);
  });

  app.get("/v1/sessions/:sessionId/resources/:resourceId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sess = await storage.getSession(principal.workspaceId, c.req.param("sessionId"));
    if (!sess) return errorResp(404, "not_found", "session not found");
    const list = Array.isArray(sess.config?.resources) ? sess.config.resources : [];
    const found = list.find((r) => r.id === c.req.param("resourceId"));
    if (!found) return errorResp(404, "not_found", "session resource not found");
    return jsonResp(found);
  });

  app.delete("/v1/sessions/:sessionId/resources/:resourceId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const resourceId = c.req.param("resourceId");
    const sess = await storage.getSession(principal.workspaceId, sessionId);
    if (!sess) return errorResp(404, "not_found", "session not found");
    const list = Array.isArray(sess.config?.resources) ? sess.config.resources : [];
    const nextList = list.filter((r) => r.id !== resourceId);
    if (nextList.length === list.length) {
      return errorResp(404, "not_found", "session resource not found");
    }
    await storage.updateSession(principal.workspaceId, sessionId, { ...(sess.config || {}), resources: nextList }, Date.now());
    return jsonResp({ id: resourceId, type: "session_resource_deleted", deleted: true });
  });

  app.get("/v1/sessions/:sessionId/trajectory", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const rawFormat = new URL(c.req.url).searchParams.get("format");
    const sess = await storage.getSession(principal.workspaceId, sessionId);
    if (!sess) return errorResp(404, "not_found", "session not found");
    const agent = await storage.getAgent(principal.workspaceId, sess.agent_id);
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const blobPort = getBlobPort(c);
    let events = await readSessionEventsViaHotStore(hotStore, {}, 2000, { blobPort, dispatchWasm });
    if (blobPort) {
      events = (await hydrateEventPayloads({ blobPort, events, dispatchWasm })).events;
    }
    const usageEvents = await storage.listUsageEvents(principal.workspaceId, sessionId);
    const { parsed } = dispatchWasm({
      op: "project_trajectory",
      session: sess,
      agent: agent || null,
      events,
      usage_events: usageEvents,
      format: rawFormat || null,
    });
    if (!parsed.ok) return errorResp(400, "invalid_request", parsed.error || "invalid trajectory format");
    return jsonResp(parsed.result, 200);
  });

  // 6. Session Events append & read
  app.post("/v1/sessions/:sessionId/events", async (c) => {
    const tTotal0 = performance.now();
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const req = await c.req.json();
    const threadId = req.thread_id || "main";
    const rawEvents = Array.isArray(req.events) ? req.events : [];
    if (rawEvents.length === 0) {
      return errorResp(400, "invalid_request", "events array cannot be empty");
    }
    const hasBillableInput = rawEvents.some((ev) => {
      const et = String(ev?.type || ev?.event_type || "");
      return et.startsWith("user.") && et !== "user.interrupt";
    });
    if (hasBillableInput) {
      const adm = await evaluateCloudAdmission(
        storage,
        principal.workspaceId,
        sessionId,
        "submit_user_input",
      );
      if (adm.decision === "deny") {
        const status = adm.code === "budget_reached" ? 402 : adm.retry_after_ms ? 429 : 403;
        return errorResp(status, adm.code || "admission_denied", adm.reason || "quota exceeded");
      }
    }

    const now = Date.now();
    const inputs = rawEvents.map((ev) => {
      const eventType = ev.type || ev.event_type || "user.message";
      return {
        event_id: ev.event_id || nextId("sevt"),
        event_type: eventType,
        dedupe_key: ev.dedupe_key ?? null,
        payload: ev.payload ?? {},
        is_user_input: eventType.startsWith("user."),
        created_at_ms: now,
      };
    });

    // Overlap session existence check (D1/PG) with optional Northbound OSS-First Zstd Claim-Check
    // upload (R2/Blob) in parallel — eliminates 1 full RTT on oversized payloads, and archived-thread
    // validation runs directly inside `appendUserEvents` (eliminating a separate `readThreadHead` hop!).
    const blobPort = getBlobPort(c);
    const claimCheckBytes = blobPort ? getClaimCheckThreshold(c) : null;
    let dbMs = 0;
    let ossMs = 0;

    const [exists, extResult] = await Promise.all([
      (async () => {
        const t0 = performance.now();
        const ok = await storage.sessionExists(principal.workspaceId, sessionId);
        dbMs += performance.now() - t0;
        return ok;
      })(),
      blobPort && claimCheckBytes
        ? (async () => {
            const t0 = performance.now();
            const r = await externalizeEventPayloads({
              blobPort,
              workspaceId: principal.workspaceId,
              sessionId,
              threadId,
              events: inputs,
              thresholdBytes: claimCheckBytes,
              dispatchWasm,
            });
            ossMs += performance.now() - t0;
            return r;
          })()
        : Promise.resolve({ events: inputs, externalizedCount: 0 }),
    ]);
    if (!exists) return errorResp(404, "not_found", "session not found");

    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const southboundInputs = extResult.events;

    let appendResult;
    try {
      const tApp0 = performance.now();
      appendResult = await hotStore.appendUserEvents(
        threadId,
        southboundInputs,
        now,
        "user_events_ingress",
      );
      dbMs += performance.now() - tApp0;
    } catch (err) {
      if (err instanceof KernelHttpError) throw err;
      const status = Number(err?.status) || 409;
      const code = err?.code || "conflict";
      return errorResp(status, code, String(err?.message || err));
    }

    const wakeupMeta = afterUserEventsAppend
      ? await afterUserEventsAppend({
          c,
          url: new URL(c.req.url),
          workspaceId: principal.workspaceId,
          sessionId,
          threadId,
          hotStore,
          appendResult,
        })
      : {};

    const modeMeta = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    const timingHeader = formatServerTiming({
      db: dbMs,
      oss: ossMs,
      total: performance.now() - tTotal0,
    });
    return jsonResp(
      {
        head: appendResult.head,
        events: appendResult.events,
        ...modeMeta,
        ...wakeupMeta,
      },
      201,
      { "server-timing": timingHeader },
    );
  });

  app.get("/v1/sessions/:sessionId/events", async (c) => {
    const tTotal0 = performance.now();
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const url = new URL(c.req.url);
    const threadId = url.searchParams.get("thread_id");
    const rawLimit = Number(url.searchParams.get("limit") || "1000");
    const limit = Number.isFinite(rawLimit) ? Math.min(1000, Math.max(1, rawLimit)) : 1000;
    const order = (url.searchParams.get("order") || "asc").toLowerCase();
    const rawTypes = url.searchParams.get("types") || "";
    const typeSet = new Set(
      rawTypes
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    );

    let wasmMs = 0;
    let watermarks = {};
    const rawPage = url.searchParams.get("page");
    if (rawPage) {
      const decOut = dispatchWasm({ op: "decode_opaque_page", page: rawPage });
      wasmMs += Number(decOut.elapsedMs || 0);
      if (!decOut.parsed.ok) {
        return errorResp(400, "invalid_page", decOut.parsed.error || "invalid opaque page cursor");
      }
      watermarks = decOut.parsed.result?.threads || {};
    }

    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const blobPort = getBlobPort(c);
    const rawHydrate = (url.searchParams.get("hydrate_blobs") || "true").trim().toLowerCase();
    const hydrateBlobs = !["0", "false", "no", "off"].includes(rawHydrate);
    const timings = { dbMs: 0, ossMs: 0 };

    if (threadId) {
      const afterSeq = Number(url.searchParams.get("after_seq") ?? watermarks[threadId] ?? 0);
      if (afterSeq > 0) watermarks = { ...watermarks, [threadId]: afterSeq };
    }
    const perThreadCap = typeSet.size === 0 && order === "asc" ? limit + 1 : 2000;
    let rows = await readSessionEventsViaHotStore(hotStore, watermarks, perThreadCap, {
      blobPort,
      typeSet,
      dispatchWasm,
      onlyThreadId: threadId || null,
      timings,
    });

    if (typeSet.size > 0) {
      rows = rows.filter((ev) => typeSet.has(ev.event_type));
    }
    if (order === "desc") {
      rows.reverse();
    }
    const hasMore = rows.length > limit;
    let pageData = hasMore ? rows.slice(0, limit) : rows;
    let hydrateMs = 0;
    if (blobPort && hydrateBlobs) {
      const tHyd0 = performance.now();
      pageData = (
        await hydrateEventPayloads({ blobPort, events: pageData, dispatchWasm })
      ).events;
      hydrateMs = performance.now() - tHyd0;
    }
    const nextWm = { ...watermarks };
    for (const ev of pageData) {
      nextWm[ev.thread_id] = Math.max(Number(nextWm[ev.thread_id] ?? 0), ev.thread_seq);
    }
    const encOut = dispatchWasm({
      op: "encode_opaque_page",
      watermarks: { threads: nextWm },
    });
    wasmMs += Number(encOut.elapsedMs || 0);
    const encoded = encOut.parsed;
    const cursor = encoded.ok ? encoded.result.page : undefined;
    const body = { data: pageData, has_more: hasMore, cursor };
    if (hasMore && cursor) body.next_page = cursor;
    const timingHeader = formatServerTiming({
      db: timings.dbMs,
      oss: timings.ossMs,
      hydrate: hydrateMs,
      wasm: wasmMs,
      total: performance.now() - tTotal0,
    });
    return jsonResp(body, 200, { "server-timing": timingHeader });
  });

  // 7. CMA SSE Events Stream Drain (`GET /v1/sessions/:id/events/stream` & `/stream`, zero WebSocket)
  const sseStreamHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const url = new URL(c.req.url);
    parseCmaEventDeltas(url);

    let watermarks = {};
    const rawPage = url.searchParams.get("page");
    if (rawPage) {
      const decoded = dispatchWasm({ op: "decode_opaque_page", page: rawPage }).parsed;
      if (!decoded.ok) {
        return errorResp(400, "invalid_page", decoded.error || "invalid opaque page cursor");
      }
      watermarks = decoded.result?.threads || {};
    }
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const blobPort = getBlobPort(c);
    let events = await readSessionEventsViaHotStore(hotStore, watermarks, 1000, {
      blobPort,
      dispatchWasm,
    });
    if (blobPort) {
      events = (await hydrateEventPayloads({ blobPort, events, dispatchWasm })).events;
    }
    const sseBody = events
      .map((ev) => `id: ${ev.event_id}\nevent: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`)
      .join("");
    return new Response(sseBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        ...CORS_HEADERS,
      },
    });
  };
  app.get("/v1/sessions/:sessionId/events/stream", sseStreamHandler);
  app.get("/v1/sessions/:sessionId/stream", sseStreamHandler);

  // 7b. Per-thread AMA SSE stream (`GET /v1/sessions/:id/threads/:tid/events/stream` & `/stream`)
  const threadSseStreamHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const threadId = c.req.param("threadId");
    const url = new URL(c.req.url);
    parseCmaEventDeltas(url);

    let afterSeq = Number(url.searchParams.get("after_seq") || "0");
    const rawPage = url.searchParams.get("page");
    if (rawPage) {
      const decoded = dispatchWasm({ op: "decode_opaque_page", page: rawPage }).parsed;
      if (!decoded.ok) {
        return errorResp(400, "invalid_page", decoded.error || "invalid opaque page cursor");
      }
      const wm = decoded.result?.threads || {};
      afterSeq = Math.max(afterSeq, Number(wm[threadId] ?? 0));
    }
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const blobPort = getBlobPort(c);
    const head = await hotStore.readThreadHead(threadId);
    const bySeq = new Map();
    let hotAfterSeq = afterSeq;
    if (blobPort && head && Number(head.archived_seq ?? 0) > afterSeq && head.archive_manifest_key) {
      const cold = await readColdThreadEvents({ blobPort, head, afterSeq, dispatchWasm });
      for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
      hotAfterSeq = Math.max(afterSeq, Number(head.archived_seq));
    }
    if (!head || hotAfterSeq < Number(head.applied_seq ?? 0)) {
      for (const ev of await hotStore.listThreadEvents(threadId, hotAfterSeq, 1000)) {
        bySeq.set(Number(ev.thread_seq), ev);
      }
    }
    let events = [...bySeq.values()].sort((a, b) => a.thread_seq - b.thread_seq);
    if (blobPort) {
      events = (await hydrateEventPayloads({ blobPort, events, dispatchWasm })).events;
    }
    const sseBody = events
      .map((ev) => `id: ${ev.event_id}\nevent: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`)
      .join("");
    return new Response(sseBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        ...CORS_HEADERS,
      },
    });
  };
  app.get("/v1/sessions/:sessionId/threads/:threadId/events/stream", threadSseStreamHandler);
  app.get("/v1/sessions/:sessionId/threads/:threadId/stream", threadSseStreamHandler);

  // 7c. AMA Session Threads list & archive (`GET /v1/sessions/:id/threads`, `POST .../archive`)
  app.get("/v1/sessions/:sessionId/threads", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    if (!(await storage.sessionExists(principal.workspaceId, sessionId))) {
      return errorResp(404, "not_found", "session not found");
    }
    const inc = (new URL(c.req.url).searchParams.get("include_archived") || "").toLowerCase();
    const includeArchived = inc === "true" || inc === "1";
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const all = (await hotStore.listSessionHeads()) ?? [];
    const data = includeArchived ? all : all.filter((h) => h.phase !== "archived");
    return jsonResp({ data });
  });

  app.post("/v1/sessions/:sessionId/threads/:threadId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const threadId = c.req.param("threadId");
    if (!threadId || threadId === "main" || threadId === "sthr_primary") {
      return errorResp(400, "invalid_request", "primary thread cannot be archived");
    }
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const head = await hotStore.archiveThread(threadId, Date.now());
    const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    return jsonResp({ ...head, ...extra });
  });

  // 7d. AMA Session Outcomes summary (`GET /v1/sessions/:id/outcomes`, event-sourced SSoT)
  app.get("/v1/sessions/:sessionId/outcomes", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    if (!(await storage.sessionExists(principal.workspaceId, sessionId))) {
      return errorResp(404, "not_found", "session not found");
    }
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const blobPort = getBlobPort(c);
    const events = await readSessionEventsViaHotStore(hotStore, {}, 2000, {
      blobPort,
      dispatchWasm,
    });
    let activeOutcome = null;
    const evaluations = [];
    for (const ev of events) {
      if (ev.thread_id !== "main" && ev.thread_id !== "sthr_primary") continue;
      const p = ev.payload || {};
      if (ev.event_type === "user.define_outcome") {
        const oid = String(p.outcome_id || p.id || ev.event_id).trim();
        const maxIter = Math.min(
          20,
          Math.max(1, Number(p.max_iterations ?? p.maxIterations ?? 3) || 3),
        );
        activeOutcome = {
          outcome_id: oid,
          outcome_seq: Number(ev.thread_seq),
          description: String(p.description || p.text || "").trim(),
          rubric: p.rubric ?? null,
          max_iterations: maxIter,
          current_iteration: 0,
        };
      } else if (ev.event_type === "span.outcome_evaluation_end") {
        const oid = String(p.outcome_id || "");
        const result = String(p.result || "failed");
        const iteration = Number(p.iteration ?? 0);
        evaluations.push({
          outcome_id: oid,
          result,
          iteration,
          explanation: String(p.explanation || p.feedback || ""),
          grader_thread_id: p.grader_thread_id ?? null,
          evidence: Array.isArray(p.evidence) ? p.evidence : [],
          completeness: p.completeness || "complete",
          usage: p.usage || null,
        });
        if (activeOutcome && (!oid || activeOutcome.outcome_id === oid)) {
          if (result === "needs_revision") {
            activeOutcome.current_iteration = iteration + 1;
          } else {
            activeOutcome = null;
          }
        }
      }
    }
    return jsonResp({ active_outcome: activeOutcome, evaluations });
  });

  // 8. Explicit Compaction Cutover (`POST /v1/sessions/:id/compact`, INV-S11)
  app.post("/v1/sessions/:sessionId/compact", async (c) => {
    const tTotal0 = performance.now();
    let dbMs = 0;
    let ossMs = 0;
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const req = await c.req.json().catch(() => ({}));
    const threadId = req?.thread_id || "main";
    const now = Date.now();
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const ownerId = `${compactOwnerPrefix}_${globalThis.crypto.randomUUID().slice(0, 8)}`;

    let head;
    let acquired;
    let preloadedHotEvents = null;

    // Collapsed 1-RPC compaction preparation on SessionDO (head + lease + acquire + hot window!)
    if (typeof hotStore.prepareCompaction === "function") {
      try {
        const tPrep0 = performance.now();
        const prep = await hotStore.prepareCompaction(threadId, ownerId, now, 15_000);
        dbMs += performance.now() - tPrep0;
        head = prep.head;
        acquired = prep.lease;
        preloadedHotEvents = prep.hot_events ?? [];
      } catch (err) {
        const status = Number(err?.status) || 409;
        const code = err?.code || "compaction_conflict";
        return errorResp(status, code, String(err?.message || err));
      }
    } else {
      const tHead0 = performance.now();
      const { head: h, lease } = await hotStore.readThreadHeadAndLease(threadId);
      dbMs += performance.now() - tHead0;
      if (!h || !lease) return errorResp(404, "not_found", "thread not found");
      head = h;
      const baseSeqCheck = Number(head.base_seq ?? 0);
      const settledSeqCheck = Math.min(Number(head.settled_seq ?? 0), Number(head.calls_settled_seq ?? 0));
      if (Number(head.open_calls_count ?? 0) > 0 || settledSeqCheck <= baseSeqCheck) {
        return errorResp(
          409,
          "compaction_refused",
          "thread must be settled with open_calls_count=0 and settled_seq > base_seq",
        );
      }
      const tAcq0 = performance.now();
      acquired = await hotStore.acquireLease(threadId, Number(lease.epoch), ownerId, now, 15_000);
      dbMs += performance.now() - tAcq0;
      if (!acquired) return errorResp(409, "lease_busy", "thread lease currently held");
    }

    const baseSeq = Number(head.base_seq ?? 0);
    const settledSeq = Math.min(Number(head.settled_seq ?? 0), Number(head.calls_settled_seq ?? 0));
    const archivedSeqBefore = Number(head.archived_seq ?? 0);

    const blobPort = getBlobPort(c);
    const bySeq = new Map();
    const needsCold = Boolean(blobPort && archivedSeqBefore > baseSeq && head.archive_manifest_key);
    const hotAfter = Math.max(baseSeq, archivedSeqBefore);

    const [coldEvents, hotEvents] = await Promise.all([
      needsCold
        ? (async () => {
            const tOss0 = performance.now();
            const cold = await readColdThreadEvents({ blobPort, head, afterSeq: baseSeq, dispatchWasm });
            ossMs += performance.now() - tOss0;
            return cold.events;
          })()
        : Promise.resolve([]),
      preloadedHotEvents !== null
        ? Promise.resolve(preloadedHotEvents)
        : (async () => {
            const tList0 = performance.now();
            const rows = await hotStore.listThreadEvents(threadId, hotAfter, 2000);
            dbMs += performance.now() - tList0;
            return rows;
          })(),
    ]);
    for (const ev of coldEvents) bySeq.set(Number(ev.thread_seq), ev);
    for (const ev of hotEvents) bySeq.set(Number(ev.thread_seq), ev);

    const slice = [...bySeq.values()]
      .filter((e) => e.thread_seq > baseSeq && e.thread_seq <= settledSeq)
      .sort((a, b) => a.thread_seq - b.thread_seq);

    const summaryParts = [];
    for (const ev of slice) {
      if (ev.event_type === "user.message" && ev.payload?.text) {
        summaryParts.push(`User: ${String(ev.payload.text).slice(0, 160)}`);
      } else if (ev.event_type === "agent.message") {
        const t = ev.payload?.content?.text || ev.payload?.text;
        if (t) summaryParts.push(`Assistant: ${String(t).slice(0, 200)}`);
      } else if (
        ev.event_type === "user.custom_tool_result" ||
        ev.event_type === "user.mcp_tool_result"
      ) {
        summaryParts.push(
          `ToolResult(${ev.payload?.call_id || "call"}): ${JSON.stringify(ev.payload?.output ?? ev.payload).slice(0, 160)}`,
        );
      }
    }
    const summary =
      typeof req?.summary === "string" && req.summary.trim()
        ? req.summary.trim()
        : `[Compacted seq ${baseSeq + 1}..=${settledSeq} (${slice.length} events)]\n${summaryParts.join("\n")}`;

    const cmpEvent = {
      event_id: nextId("sevt"),
      event_type: "session.compaction",
      dedupe_key: `cmp:${baseSeq}:${settledSeq}`,
      payload: {
        from_base_seq: baseSeq,
        compacted_through_seq: settledSeq,
        compacted_events: slice.length,
        mode: "explicit_sync_compaction",
        summary,
        checkpoint: {
          cumulative_spent_steps: slice.length,
          cumulative_spent_cost_picodollars: 0,
          mcp_window_gen: 2,
          active_options: [],
        },
      },
      created_at_ms: now + 1,
    };

    try {
      let settledHead;
      const tCommit0 = performance.now();
      if (typeof hotStore.commitCompactionAndSettle === "function") {
        settledHead = await hotStore.commitCompactionAndSettle(
          threadId,
          ownerId,
          acquired.epoch,
          Number(head.applied_seq),
          baseSeq,
          settledSeq,
          cmpEvent,
          now + 1,
        );
      } else {
        const afterCmp = await hotStore.commitCompactionBase(
          threadId,
          ownerId,
          acquired.epoch,
          Number(head.applied_seq),
          baseSeq,
          settledSeq,
          cmpEvent,
          now + 1,
        );
        settledHead = await hotStore.settleThread(
          threadId,
          ownerId,
          acquired.epoch,
          Number(afterCmp.applied_seq),
          Number(afterCmp.last_input_seq),
          now + 2,
        );
      }
      dbMs += performance.now() - tCommit0;

      // Optional Northbound OSS-First post-compaction offload: whenever a BlobPort is attached
      // (and `auto_offload !== false`), immediately flush `<= base_seq` to Seekable Zstd in OSS
      // reusing in-memory `hotEvents` (0 redundant DB reads!) and combined `commitArchiveAndGc`!
      let finalHead = settledHead;
      let offload = null;
      if (
        blobPort &&
        req?.auto_offload !== false &&
        Number(settledHead.base_seq ?? 0) > Number(settledHead.archived_seq ?? 0)
      ) {
        try {
          const tOff0 = performance.now();
          const offRes = await offloadThreadEvents({
            blobPort,
            head: settledHead,
            mode: "active",
            nowMs: now + 3,
            dispatchWasm,
            loadHotEvents: async (afterSeq) => {
              // Reuse already-fetched in-memory hot events when they contiguously cover (afterSeq..=settledSeq]!
              if (
                afterSeq >= hotAfter &&
                hotEvents.length > 0 &&
                Number(hotEvents[0].thread_seq) === afterSeq + 1 &&
                Number(hotEvents[hotEvents.length - 1].thread_seq) >= settledSeq
              ) {
                return hotEvents;
              }
              const tL0 = performance.now();
              const rows = await hotStore.listThreadEvents(threadId, afterSeq, 2000);
              dbMs += performance.now() - tL0;
              return rows;
            },
            commitArchiveAndGc:
              typeof hotStore.commitArchiveAndGc === "function"
                ? async (exp, next, manifestKey, isFreeze, ts) => {
                    const tA0 = performance.now();
                    const res = await hotStore.commitArchiveAndGc(
                      threadId,
                      exp,
                      next,
                      manifestKey,
                      isFreeze,
                      ts,
                    );
                    dbMs += performance.now() - tA0;
                    return res;
                  }
                : null,
            commitArchiveWatermark: async (exp, next, manifestKey, isFreeze, ts) => {
              const tA0 = performance.now();
              const hOut = await hotStore.commitArchiveWatermark(
                threadId,
                exp,
                next,
                manifestKey,
                isFreeze,
                ts,
              );
              dbMs += performance.now() - tA0;
              return hOut;
            },
            gcArchivedEvents: async () => {
              const tG0 = performance.now();
              const deleted = await hotStore.gcArchivedEvents(threadId);
              dbMs += performance.now() - tG0;
              return deleted;
            },
          });
          ossMs += Math.max(0, performance.now() - tOff0);
          if (offRes?.offloaded) {
            offload = offRes;
            finalHead = offRes.head || settledHead;
          }
        } catch {
          // Best-effort offload; compacted history remains safely in Southbound DB (INV-S14).
        }
      }
      const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
      const timingHeader = formatServerTiming({
        db: dbMs,
        oss: ossMs,
        total: performance.now() - tTotal0,
      });
      return jsonResp(
        {
          compacted: true,
          from_base_seq: baseSeq,
          compacted_through_seq: settledSeq,
          compacted_events: slice.length,
          summary,
          head: finalHead,
          offload,
          ...extra,
        },
        200,
        { "server-timing": timingHeader },
      );
    } catch (err) {
      return errorResp(409, "compaction_conflict", String(err?.message || err));
    }
  });

  // 9. Thread Head + Lease Epoch inspector & Cold-Tiering Offload (`INV-S14`)
  app.post("/v1/sessions/:sessionId/threads/:threadId/offload", async (c) => {
    const tTotal0 = performance.now();
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const threadId = c.req.param("threadId");
    const blobPort = getBlobPort(c);
    if (!blobPort) {
      return errorResp(503, "blob_store_not_configured", blobMissingMessage);
    }
    const req = await c.req.json().catch(() => ({}));
    const mode = String(req?.mode || "active").trim().toLowerCase();
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const head = await hotStore.readThreadHead(threadId);
    if (!head) return errorResp(404, "not_found", "thread not found");
    try {
      const result = await offloadThreadEvents({
        blobPort,
        head,
        mode,
        nowMs: Date.now(),
        dispatchWasm,
        loadHotEvents: (afterSeq) => hotStore.listThreadEvents(threadId, afterSeq, 2000),
        commitArchiveAndGc:
          typeof hotStore.commitArchiveAndGc === "function"
            ? (exp, next, manifestKey, isFreeze, now) =>
                hotStore.commitArchiveAndGc(threadId, exp, next, manifestKey, isFreeze, now)
            : null,
        commitArchiveWatermark: (exp, next, manifestKey, isFreeze, now) =>
          hotStore.commitArchiveWatermark(threadId, exp, next, manifestKey, isFreeze, now),
        gcArchivedEvents: () => hotStore.gcArchivedEvents(threadId),
      });
      const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
      return jsonResp(
        { ...result, ...extra },
        200,
        { "server-timing": formatServerTiming({ total: performance.now() - tTotal0 }) },
      );
    } catch (err) {
      return errorResp(409, "offload_error", String(err?.message || err));
    }
  });

  app.get("/v1/sessions/:sessionId/threads/:threadId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const threadId = c.req.param("threadId");
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const { head, lease } = await hotStore.readThreadHeadAndLease(threadId);
    if (!head) return errorResp(404, "not_found", "thread not found");
    const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    return jsonResp({ ...head, lease, ...extra });
  });

  // 10. Bonds registry
  app.get("/v1/bonds", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listBonds(principal.workspaceId);
    return jsonResp({ data });
  });

  // 11. Fixed-point Picodollar Usage Ledger + totals
  app.get("/v1/usage", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = new URL(c.req.url).searchParams.get("session_id") || null;
    const data = await storage.listUsageEvents(principal.workspaceId, sessionId);
    const totals = data.reduce(
      (acc, item) => ({
        events_count: acc.events_count + 1,
        input_tokens: acc.input_tokens + item.input_tokens,
        output_tokens: acc.output_tokens + item.output_tokens,
        cost_picodollars: acc.cost_picodollars + item.cost_picodollars,
      }),
      { events_count: 0, input_tokens: 0, output_tokens: 0, cost_picodollars: 0 },
    );
    return jsonResp({ data, totals });
  });

  // 12. Pure Kernel Vaults & Encrypted Credentials (`INV-SEC3`, `INV-L9`, zero secret echo)
  app.post("/v1/vaults", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "vault name cannot be empty");
    const now = Date.now();
    const vault = await storage.createVault({
      workspace_id: principal.workspaceId,
      vault_id: req.vault_id || nextId("vlt"),
      name,
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(vault, 201);
  });

  app.get("/v1/vaults", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listVaults(principal.workspaceId);
    return jsonResp({ data });
  });

  app.get("/v1/vaults/:vaultId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const v = await storage.getVault(principal.workspaceId, c.req.param("vaultId"));
    if (!v) return errorResp(404, "vault_not_found", "vault not found");
    return jsonResp(v);
  });

  const updateVaultHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "vault name cannot be empty");
    const updated = await storage.updateVault(principal.workspaceId, c.req.param("vaultId"), name, Date.now());
    if (!updated) return errorResp(404, "vault_not_found", "vault not found");
    return jsonResp(updated);
  };
  app.post("/v1/vaults/:vaultId", updateVaultHandler);
  app.patch("/v1/vaults/:vaultId", updateVaultHandler);

  app.delete("/v1/vaults/:vaultId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const deleted = await storage.deleteVault(principal.workspaceId, vaultId);
    if (!deleted) return errorResp(404, "vault_not_found", "vault not found");
    return jsonResp({ id: vaultId, type: "vault_deleted", deleted: true, mcp_servers_invalidated: 0 });
  });

  app.post("/v1/vaults/:vaultId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const vault = await storage.getVault(principal.workspaceId, vaultId);
    if (!vault) return errorResp(404, "vault_not_found", "vault not found");
    const creds = await storage.listCredentials(principal.workspaceId, vaultId);
    for (const cr of creds) {
      await storage.deleteCredential(principal.workspaceId, vaultId, cr.credential_id);
    }
    const now = Date.now();
    return jsonResp({
      ...vault,
      archived_at: new Date(now).toISOString(),
      archived_at_ms: now,
      updated_at_ms: now,
    });
  });

  app.get("/v1/vaults/:vaultId/credentials/:credentialId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const rec = await storage.getCredential(
      principal.workspaceId,
      c.req.param("vaultId"),
      c.req.param("credentialId"),
    );
    if (!rec) return errorResp(404, "credential_not_found", "credential not found");
    return jsonResp(rec);
  });

  const updateCredentialHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const credentialId = c.req.param("credentialId");
    if (!(await storage.vaultExists(principal.workspaceId, vaultId))) {
      return errorResp(404, "vault_not_found", `vault '${vaultId}' not found`);
    }
    const req = await c.req.json().catch(() => ({}));
    const kind = String(req?.kind ?? "").trim();
    const displayName = String(req?.display_name ?? "").trim();
    if (!kind || !displayName || req?.secret === undefined || req?.secret === null || req?.secret === "") {
      return errorResp(400, "invalid_credential", "kind, display_name, and secret are required");
    }
    const ciphertext = await sealCredentialSecret(req.secret, env);
    const { summary } = await storage.upsertCredential({
      workspace_id: principal.workspaceId,
      vault_id: vaultId,
      credential_id: credentialId,
      kind,
      display_name: displayName,
      ciphertext,
      now_ms: Date.now(),
    });
    return jsonResp(summary, 200);
  };
  app.post("/v1/vaults/:vaultId/credentials/:credentialId", updateCredentialHandler);
  app.patch("/v1/vaults/:vaultId/credentials/:credentialId", updateCredentialHandler);

  app.post("/v1/vaults/:vaultId/credentials/:credentialId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const credentialId = c.req.param("credentialId");
    const existing = await storage.getCredential(principal.workspaceId, vaultId, credentialId);
    if (!existing) return errorResp(404, "credential_not_found", "credential not found");
    await storage.deleteCredential(principal.workspaceId, vaultId, credentialId);
    const now = Date.now();
    return jsonResp({
      ...existing,
      archived_at: new Date(now).toISOString(),
      archived_at_ms: now,
      mcp_servers_invalidated: 0,
    });
  });

  app.get("/v1/vaults/:vaultId/credentials", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    if (!(await storage.vaultExists(principal.workspaceId, vaultId))) {
      return errorResp(404, "vault_not_found", `vault '${vaultId}' not found`);
    }
    const data = await storage.listCredentials(principal.workspaceId, vaultId);
    return jsonResp({ data });
  });

  app.post("/v1/vaults/:vaultId/credentials", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    if (!(await storage.vaultExists(principal.workspaceId, vaultId))) {
      return errorResp(404, "vault_not_found", `vault '${vaultId}' not found`);
    }
    const req = await c.req.json().catch(() => ({}));
    const kind = String(req?.kind ?? "").trim();
    const displayName = String(req?.display_name ?? "").trim();
    if (!kind || !displayName) {
      return errorResp(400, "invalid_credential", "kind and display_name are required");
    }
    if (req?.secret === undefined || req?.secret === null || req?.secret === "") {
      return errorResp(400, "invalid_credential", "secret payload cannot be empty");
    }
    const ciphertext = await sealCredentialSecret(req.secret, env);
    const now = Date.now();
    const { summary, wasRotation } = await storage.upsertCredential({
      workspace_id: principal.workspaceId,
      vault_id: vaultId,
      credential_id: req.credential_id || nextId("cred"),
      kind,
      display_name: displayName,
      ciphertext,
      now_ms: now,
    });
    return jsonResp(summary, wasRotation ? 200 : 201);
  });

  app.delete("/v1/vaults/:vaultId/credentials/:credentialId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const credentialId = c.req.param("credentialId");
    const deleted = await storage.deleteCredential(principal.workspaceId, vaultId, credentialId);
    if (!deleted) return errorResp(404, "credential_not_found", "credential not found");
    return jsonResp({
      deleted: true,
      vault_id: vaultId,
      credential_id: credentialId,
      mcp_servers_invalidated: 0,
    });
  });

  // 13. Pure Kernel Skills & Content-Addressed Versions
  app.post("/v1/skills", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "skill name cannot be empty");
    const content = String(req?.content ?? "");
    const skillId = req.skill_id || nextId("sk");
    const now = Date.now();
    const sha = await sha256Hex(content);
    const blobKey = `${principal.workspaceId}/skills/${sha}`;
    await putKernelBlob(storage, getBlobPort(c), principal.workspaceId, "skill", blobKey, sha, content, now);
    const saved = await storage.upsertSkillVersion({
      workspace_id: principal.workspaceId,
      skill_id: skillId,
      name,
      blob_key: blobKey,
      sha256: sha,
      now_ms: now,
    });
    return jsonResp(saved, saved.version.version === 1 ? 201 : 200);
  });

  app.get("/v1/skills", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listSkills(principal.workspaceId);
    return jsonResp({ data });
  });

  app.get("/v1/skills/:skillId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sk = await storage.getSkill(principal.workspaceId, c.req.param("skillId"));
    if (!sk) return errorResp(404, "not_found", "skill not found");
    return jsonResp(sk);
  });

  app.delete("/v1/skills/:skillId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const skillId = c.req.param("skillId");
    const deleted = await storage.deleteSkill(principal.workspaceId, skillId);
    if (!deleted) return errorResp(404, "not_found", "skill not found");
    return jsonResp({ id: skillId, type: "skill_deleted", deleted: true });
  });

  app.get("/v1/skills/:skillId/versions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listSkillVersions(principal.workspaceId, c.req.param("skillId"));
    return jsonResp({ data });
  });

  app.post("/v1/skills/:skillId/versions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const skillId = c.req.param("skillId");
    const existing = await storage.getSkill(principal.workspaceId, skillId);
    if (!existing) return errorResp(404, "not_found", "skill not found");
    const req = await c.req.json().catch(() => ({}));
    const content = String(req?.content ?? "");
    const name = String(req?.name || existing.name).trim() || existing.name;
    const now = Date.now();
    const sha = await sha256Hex(content);
    const blobKey = `${principal.workspaceId}/skills/${sha}`;
    await putKernelBlob(storage, getBlobPort(c), principal.workspaceId, "skill", blobKey, sha, content, now);
    const saved = await storage.upsertSkillVersion({
      workspace_id: principal.workspaceId,
      skill_id: skillId,
      name,
      blob_key: blobKey,
      sha256: sha,
      now_ms: now,
    });
    return jsonResp(saved, 201);
  });

  app.get("/v1/skills/:skillId/versions/:version", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const ver = await storage.getSkillVersion(
      principal.workspaceId,
      c.req.param("skillId"),
      Number(c.req.param("version")),
    );
    if (!ver) return errorResp(404, "not_found", "skill version not found");
    return jsonResp(ver);
  });

  app.get("/v1/skills/:skillId/versions/:version/content", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const ver = await storage.getSkillVersion(
      principal.workspaceId,
      c.req.param("skillId"),
      Number(c.req.param("version")),
    );
    if (!ver) return errorResp(404, "not_found", "skill version not found");
    const content = await getKernelBlobUtf8(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "skill",
      ver.blob_key,
      ver.sha256,
    );
    if (content === null) return errorResp(404, "blob_not_found", "skill version content not found");
    return new Response(content, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8", ...CORS_HEADERS },
    });
  });

  app.delete("/v1/skills/:skillId/versions/:version", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const skillId = c.req.param("skillId");
    const version = Number(c.req.param("version"));
    const deleted = await storage.deleteSkillVersion(principal.workspaceId, skillId, version);
    if (!deleted) return errorResp(404, "not_found", "skill version not found");
    return jsonResp({ skill_id: skillId, version, type: "skill_version_deleted", deleted: true });
  });

  // 14. Pure Kernel Files & Content-Addressed Blob Preview
  app.post("/v1/files", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const filename = String(req?.filename ?? "").trim();
    if (!filename) return errorResp(400, "invalid_request", "filename cannot be empty");
    const content = String(req?.content ?? "");
    const mimeType = String(req?.mime_type || "text/plain").trim() || "text/plain";
    const fileId = req.file_id || nextId("file");
    const now = Date.now();
    const sha = await sha256Hex(content);
    const blobKey = `${principal.workspaceId}/files/${sha}`;
    const sizeBytes = await putKernelBlob(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "file",
      blobKey,
      sha,
      content,
      now,
    );
    const record = await storage.createFile({
      workspace_id: principal.workspaceId,
      file_id: fileId,
      filename,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      blob_key: blobKey,
      sha256: sha,
      created_at_ms: now,
    });
    return jsonResp(record, 201);
  });

  app.get("/v1/files", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listFiles(principal.workspaceId);
    return jsonResp({ data });
  });

  app.get("/v1/files/:fileId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const file = await storage.getFile(principal.workspaceId, c.req.param("fileId"));
    if (!file) return errorResp(404, "not_found", "file not found");
    const inc = (new URL(c.req.url).searchParams.get("include_content") || "").toLowerCase();
    if (inc !== "true" && inc !== "1") {
      return jsonResp(file);
    }
    const content = await getKernelBlobUtf8(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "file",
      file.blob_key,
      file.sha256,
    );
    return jsonResp({ file, content });
  });

  app.get("/v1/files/:fileId/content", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const file = await storage.getFile(principal.workspaceId, c.req.param("fileId"));
    if (!file) return errorResp(404, "not_found", "file not found");
    const content = await getKernelBlobUtf8(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "file",
      file.blob_key,
      file.sha256,
    );
    if (content === null) return errorResp(404, "blob_not_found", "file content not found");
    return new Response(content, {
      status: 200,
      headers: { "content-type": file.mime_type || "application/octet-stream", ...CORS_HEADERS },
    });
  });

  app.delete("/v1/files/:fileId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const fileId = c.req.param("fileId");
    const deleted = await storage.deleteFile(principal.workspaceId, fileId);
    if (!deleted) return errorResp(404, "not_found", "file not found");
    return jsonResp({ id: fileId, type: "file_deleted", deleted: true });
  });

  // 15. Pure Kernel Memory Stores, Optimistic CAS Writes & Audit Redaction (`INV-S12`)
  const createMemoryStoreHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "memory store name cannot be empty");
    const description =
      typeof req?.description === "string" && req.description.trim()
        ? req.description.trim()
        : null;
    const now = Date.now();
    const record = await storage.createMemoryStore({
      workspace_id: principal.workspaceId,
      store_id: req.store_id || nextId("ms"),
      name,
      description,
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(record, 201);
  };
  const listMemoryStoresHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listMemoryStores(principal.workspaceId);
    return jsonResp({ data });
  };
  const getMemoryStoreHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const st = await storage.getMemoryStore(principal.workspaceId, c.req.param("storeId"));
    if (!st) return errorResp(404, "memory_store_not_found", "memory store not found");
    return jsonResp(st);
  };
  const updateMemoryStoreHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const updated = await storage.updateMemoryStore(principal.workspaceId, c.req.param("storeId"), req, Date.now());
    if (!updated) return errorResp(404, "memory_store_not_found", "memory store not found");
    return jsonResp(updated);
  };
  const deleteMemoryStoreHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    const deleted = await storage.deleteMemoryStore(principal.workspaceId, storeId);
    if (!deleted) return errorResp(404, "memory_store_not_found", "memory store not found");
    return jsonResp({ id: storeId, type: "memory_store_deleted", deleted: true });
  };
  const getMemoryByIdHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const found = await storage.getMemoryById(
      principal.workspaceId,
      c.req.param("storeId"),
      c.req.param("memoryId"),
    );
    if (!found) return errorResp(404, "not_found", "memory not found");
    return jsonResp(found);
  };
  const deleteMemoryHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    const memoryId = c.req.param("memoryId");
    const deleted = await storage.deleteMemory(principal.workspaceId, storeId, memoryId);
    if (!deleted) return errorResp(404, "not_found", "memory not found");
    return jsonResp({ id: memoryId, store_id: storeId, type: "memory_deleted", deleted: true });
  };
  const writeMemoryHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    if (!(await storage.memoryStoreExists(principal.workspaceId, storeId))) {
      return errorResp(404, "memory_store_not_found", "memory store not found");
    }
    const req = await c.req.json().catch(() => ({}));
    let normPath;
    try {
      normPath = normalizeMemoryPath(req?.path);
    } catch (err) {
      return errorResp(400, "invalid_memory_path", String(err.message || err));
    }
    const content = String(req?.content ?? "");
    const bytes = TEXT_ENCODER.encode(content);
    const sha = await sha256Hex(bytes);
    const expectedVersion =
      req?.expected_version !== undefined && req?.expected_version !== null
        ? Number(req.expected_version)
        : null;
    const written = await storage.writeMemoryCas({
      workspace_id: principal.workspaceId,
      store_id: storeId,
      candidate_memory_id: nextId("mem"),
      version_id: nextId("mver"),
      path: normPath,
      content,
      content_sha256: sha,
      size_bytes: bytes.byteLength,
      expected_version: expectedVersion,
      now_ms: Date.now(),
    });
    return jsonResp(written, written.memory.version === 1 ? 201 : 200);
  };
  const listOrGetMemoriesHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    const rawPath = new URL(c.req.url).searchParams.get("path");
    if (rawPath !== null) {
      let normPath;
      try {
        normPath = normalizeMemoryPath(rawPath);
      } catch (err) {
        return errorResp(400, "invalid_memory_path", String(err.message || err));
      }
      const found = await storage.getMemoryByPath(principal.workspaceId, storeId, normPath);
      if (!found) return errorResp(404, "not_found", "memory path not found");
      return jsonResp(found);
    }
    const data = await storage.listMemories(principal.workspaceId, storeId);
    return jsonResp({ data });
  };
  const listMemoryVersionsHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listMemoryVersions(
      principal.workspaceId,
      c.req.param("storeId"),
      c.req.param("memoryId"),
    );
    return jsonResp({ data });
  };
  const redactMemoryVersionHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const redacted = await storage.redactMemoryVersion(
      principal.workspaceId,
      c.req.param("storeId"),
      c.req.param("versionId"),
      Date.now(),
    );
    if (!redacted) return errorResp(404, "not_found", "memory version not found");
    return jsonResp(redacted);
  };

  for (const base of ["/v1/memory-stores", "/v1/memory_stores"]) {
    app.post(base, createMemoryStoreHandler);
    app.get(base, listMemoryStoresHandler);
    app.get(`${base}/:storeId`, getMemoryStoreHandler);
    app.post(`${base}/:storeId`, updateMemoryStoreHandler);
    app.patch(`${base}/:storeId`, updateMemoryStoreHandler);
    app.delete(`${base}/:storeId`, deleteMemoryStoreHandler);
    app.post(`${base}/:storeId/memories`, writeMemoryHandler);
    app.get(`${base}/:storeId/memories`, listOrGetMemoriesHandler);
    app.get(`${base}/:storeId/memories/:memoryId`, getMemoryByIdHandler);
    app.delete(`${base}/:storeId/memories/:memoryId`, deleteMemoryHandler);
    app.get(`${base}/:storeId/memories/:memoryId/versions`, listMemoryVersionsHandler);
    app.post(`${base}/:storeId/versions/:versionId/redact`, redactMemoryVersionHandler);
  }

  app.notFound((c) => {
    const path = new URL(c.req.url).pathname;
    return errorResp(404, "not_found", `route '${path}' not found`);
  });

  return app;
}

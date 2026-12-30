/**
 * Open Managed Agents v2 — Unified Ring 3 Cloud Auth Shell & Shared HTTP/Crypto Primitives.
 *
 * Single source of truth (`deploy/shared/auth-shell.mjs`, synced zero-drift into both
 * `deploy/vercel/src/auth-shell.mjs` and `deploy/cloudflare/src/auth-shell.mjs`).
 *
 * 100% Web Standard (`globalThis.crypto.subtle`, `TextEncoder`, `TextDecoder`, Web Fetch),
 * zero `node:*` imports, enforcing ILVM `jwks_key_cache_v1` single-flight rotation (`INV-SEC5`)
 * and AES-256-GCM credential envelope sealing (`INV-SEC3`).
 */

import {
  initialMachine as initialJwksMachine,
  step as stepJwksMachine,
} from "./jwks-cache-fsm.mjs";

export const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "access-control-allow-headers":
    "content-type,x-api-key,authorization,idempotency-key,x-openma-workspace,x-openma-proxy-subject,x-openma-proxy-workspace,x-openma-proxy-exp,x-openma-proxy-scopes,x-openma-proxy-signature,anthropic-beta,anthropic-version",
  "access-control-expose-headers": "server-timing,idempotency-replayed,retry-after",
};

export function formatServerTiming(metrics) {
  const parts = [];
  for (const [name, dur] of Object.entries(metrics)) {
    if (typeof dur === "number" && Number.isFinite(dur)) {
      parts.push(`${name};dur=${dur.toFixed(1)}`);
    }
  }
  return parts.join(", ");
}

export const TEXT_ENCODER = new TextEncoder();
export const TEXT_DECODER = new TextDecoder();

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

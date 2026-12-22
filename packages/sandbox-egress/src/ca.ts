// Gateway-backed ephemeral leaf certificate client for the in-sandbox relay (#590).
//
// The CA private key NEVER enters the sandbox (no `ca.key`, no local CA
// generation). For each credential-bearing hostname (`inject === true`), the
// relay generates an ephemeral ECDSA P-256 keypair in memory only, submits its
// public SPKI PEM to `POST /v1/oma/egress/sign`, and caches the gateway-signed
// leaf certificate in memory until refresh/expiry or CA rotation.
import { webcrypto } from "node:crypto";
import { sendDirectHttps } from "./direct-https.js";
import { relayAuthorization, type RelayBinding } from "./relay-binding.js";

const subtle = webcrypto.subtle;
const KEY_GEN = { name: "ECDSA", namedCurve: "P-256" } as const;
const MAX_CACHED_LEAVES = 256;
const DEFAULT_FALLBACK_TTL_MS = 60_000;
const MAX_CACHE_TTL_MS = 60 * 60 * 1_000;

function encodePem(der: Uint8Array, label: string): string {
  const b64 = Buffer.from(der).toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

interface CachedLeaf {
  cert: string;
  key: string;
  expiresAtMs: number;
  refreshAfterMs: number;
}

export interface GatewayLeafAuthority {
  /** Return a cached leaf if still valid, else generate an ephemeral P-256 keypair
   * in memory and ask `POST /v1/oma/egress/sign` to sign it. Throws on any
   * non-2xx / network / validation failure (caller fails closed with 502). */
  leafFor(hostname: string, binding: RelayBinding): Promise<{ cert: string; key: string }>;
  /** Return an unexpired cached leaf without contacting `/sign` (used for
   * fail-closed mid-attempt Vault revocation). */
  cachedLeafFor(hostname: string, egressCaCert: string): { cert: string; key: string } | null;
  /** Wipe all cached leaves and in-flight requests (e.g. on CA rotation). */
  clear(): void;
}

export function createGatewayLeafAuthority(options: {
  send?: typeof sendDirectHttps;
  now?: () => number;
} = {}): GatewayLeafAuthority {
  const send = options.send ?? sendDirectHttps;
  const now = options.now ?? Date.now;
  const cache = new Map<string, CachedLeaf>();
  const inFlight = new Map<string, Promise<{ cert: string; key: string }>>();

  const cacheKey = (hostname: string, egressCaCert: string) => `${egressCaCert}\0${hostname}`;

  const prune = (nowMs: number) => {
    for (const [key, entry] of cache) {
      if (entry.expiresAtMs <= nowMs) cache.delete(key);
    }
    while (cache.size >= MAX_CACHED_LEAVES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  return {
    cachedLeafFor(hostname, egressCaCert) {
      const entry = cache.get(cacheKey(hostname.toLowerCase(), egressCaCert));
      if (entry === undefined || entry.expiresAtMs <= now()) return null;
      return { cert: entry.cert, key: entry.key };
    },
    async leafFor(hostname, binding) {
      const normalized = hostname.toLowerCase();
      const key = cacheKey(normalized, binding.egressCaCert);
      const nowMs = now();
      const cached = cache.get(key);
      if (cached !== undefined && nowMs < cached.refreshAfterMs) {
        return { cert: cached.cert, key: cached.key };
      }
      const pending = inFlight.get(key);
      if (pending !== undefined) return pending;

      const task = (async () => {
        const endpoint = new URL("/v1/oma/egress/sign", binding.endpoint);
        if (endpoint.protocol !== "https:") throw new Error("Credential relay signing requires HTTPS");
        const pair = await subtle.generateKey(KEY_GEN, true, ["sign", "verify"]) as webcrypto.CryptoKeyPair;
        const spkiDer = new Uint8Array(await subtle.exportKey("spki", pair.publicKey) as ArrayBuffer);
        const pkcs8Der = new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey) as ArrayBuffer);
        const publicKeyPem = encodePem(spkiDer, "PUBLIC KEY");
        const privateKeyPem = encodePem(pkcs8Der, "PRIVATE KEY");

        const response = await send(new Request(endpoint, {
          method: "POST",
          headers: {
            authorization: relayAuthorization(binding),
            "content-type": "application/json",
          },
          body: JSON.stringify({ hostname: normalized, publicKey: publicKeyPem }),
        }), binding.ca, binding.upstreamProxy);

        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`Gateway leaf signing refused (${response.status})`);
        }
        const body = await response.json() as { cert?: unknown; expires_at?: unknown };
        if (
          typeof body?.cert !== "string"
          || !body.cert.includes("-----BEGIN CERTIFICATE-----")
          || !body.cert.includes("-----END CERTIFICATE-----")
          || body.cert.includes("PRIVATE KEY")
        ) {
          throw new Error("Gateway leaf signing returned an invalid certificate");
        }
        const issuedAtMs = now();
        const parsedExpiry = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
        const rawExpiry = Number.isFinite(parsedExpiry) && parsedExpiry > issuedAtMs
          ? Math.min(parsedExpiry, issuedAtMs + MAX_CACHE_TTL_MS)
          : issuedAtMs + DEFAULT_FALLBACK_TTL_MS;
        const ttlMs = Math.max(1_000, rawExpiry - issuedAtMs);
        const refreshAfterMs = issuedAtMs + Math.max(1_000, Math.floor(ttlMs * 0.75));
        prune(issuedAtMs);
        const entry: CachedLeaf = {
          cert: body.cert,
          key: privateKeyPem,
          expiresAtMs: rawExpiry,
          refreshAfterMs,
        };
        cache.set(key, entry);
        return { cert: entry.cert, key: entry.key };
      })();

      inFlight.set(key, task);
      try {
        return await task;
      } finally {
        if (inFlight.get(key) === task) inFlight.delete(key);
      }
    },
    clear() {
      cache.clear();
      inFlight.clear();
    },
  };
}

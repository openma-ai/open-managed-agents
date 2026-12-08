// Opaque server-resolved Environment Work `sessions_token` handle (#561).
//
// Format: `sk-ant-req-v2_<random><crc>` — 14-char prefix + 32 random bytes in
// base62 (43 chars) + 6-char base62 CRC32 over prefix + random = 63 chars total
// (constant length <= 64 chars regardless of attached skills, files, or memory
// stores). Only the SHA-256 hex digest is persisted in the authoritative store;
// the raw handle is never stored on disk. The checksum rejects typos or
// truncation before any database read.
//
// Legacy sealed `sk-ant-req-v1.` tokens remain accepted until expiry during the
// transition window; only `sk-ant-req-v2_` handles are newly issued.

export const ENVIRONMENT_WORK_TOKEN_PREFIX = "sk-ant-req-v2_";
export const SEALED_ENVIRONMENT_WORK_TOKEN_PREFIX = "sk-ant-req-v1.";
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const RANDOM_LENGTH = 43;
const CHECKSUM_LENGTH = 6;
export const ENVIRONMENT_WORK_TOKEN_LENGTH =
  ENVIRONMENT_WORK_TOKEN_PREFIX.length + RANDOM_LENGTH + CHECKSUM_LENGTH;
const SHAPE = new RegExp(
  `^${ENVIRONMENT_WORK_TOKEN_PREFIX}([0-9A-Za-z]{${RANDOM_LENGTH}})([0-9A-Za-z]{${CHECKSUM_LENGTH}})$`,
  "u",
);
const SHA256_HEX = /^[0-9a-f]{64}$/u;

function base62(value: bigint, width: number): string {
  let out = "";
  let remaining = value;
  for (let i = 0; i < width; i++) {
    out = ALPHABET[Number(remaining % 62n)] + out;
    remaining /= 62n;
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(text: string): number {
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(text)) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function checksum(randomPart: string): string {
  return base62(
    BigInt(crc32(ENVIRONMENT_WORK_TOKEN_PREFIX + randomPart)),
    CHECKSUM_LENGTH,
  );
}

export function generateOpaqueEnvironmentWorkToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  const randomPart = base62(BigInt(`0x${hex}`), RANDOM_LENGTH);
  return `${ENVIRONMENT_WORK_TOKEN_PREFIX}${randomPart}${checksum(randomPart)}`;
}

/** True when the string carries the opaque v2 Environment Work handle prefix. */
export function isOpaqueEnvironmentWorkToken(value: string): boolean {
  return value.startsWith(ENVIRONMENT_WORK_TOKEN_PREFIX);
}

/** True when the string carries the legacy sealed v1 Work token prefix. */
export function isSealedEnvironmentWorkToken(value: string): boolean {
  return value.startsWith(SEALED_ENVIRONMENT_WORK_TOKEN_PREFIX);
}

/** True for either the opaque v2 Work handle or legacy sealed v1 Work token. */
export function isEnvironmentWorkTokenShaped(value: string): boolean {
  return isOpaqueEnvironmentWorkToken(value) || isSealedEnvironmentWorkToken(value);
}

/** Returns the 43-char random body when shape and CRC32 match; null otherwise. No I/O. */
export function opaqueEnvironmentWorkTokenRandomPart(token: string): string | null {
  const match = SHAPE.exec(token);
  return match !== null && match[2] === checksum(match[1]!) ? match[1]! : null;
}

/** SHA-256 hex digest of an arbitrary UTF-8 string. */
export async function environmentWorkTokenSha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Authoritative persisted digest for an opaque v2 handle; null when malformed. */
export async function opaqueEnvironmentWorkTokenSha256(token: string): Promise<string | null> {
  if (opaqueEnvironmentWorkTokenRandomPart(token) === null) return null;
  return environmentWorkTokenSha256Hex(token);
}

/** Constant-time string comparison for fixed-length hex digests. */
export function constantTimeEqualHex(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

/** Live Session resources resolved from the authoritative Session row at
 * verification time (never from a snapshot frozen inside the token). */
export interface ResolvedEnvironmentWorkSessionResources {
  archivedAt: string | null;
  environmentId: string;
  skills: ReadonlyArray<{ skillId: string; version: string }>;
  files: ReadonlyArray<{ fileId: string }>;
  memoryStores: ReadonlyArray<{
    memoryStoreId: string;
    access: "read_only" | "read_write";
  }>;
}

/** Authoritative server-side record for an opaque Environment Work token. */
export interface ResolvedEnvironmentWorkTokenRecord {
  workspaceId: string;
  environmentId: string;
  sessionId: string;
  workId: string;
  state: "queued" | "starting" | "active" | "stopping" | "stopped";
  claim: {
    claimedAt: string;
    workerId: string | null;
    generation: number;
  } | null;
  heartbeatTtlSeconds: number;
  tokenHash: string;
  expiresAt: string;
  session: ResolvedEnvironmentWorkSessionResources;
}

/** Match a presented Work token against a stored secret (hash-only for v2,
 * exact match for legacy v1 / synthetic test secrets). */
export async function environmentWorkSecretMatchesToken(
  secret: { readonly sessionsToken: string; readonly tokenHash?: string },
  token: string,
): Promise<boolean> {
  if (typeof secret.tokenHash === "string" && SHA256_HEX.test(secret.tokenHash)) {
    if (!isOpaqueEnvironmentWorkToken(token)) return false;
    const hash = await opaqueEnvironmentWorkTokenSha256(token);
    return hash !== null && constantTimeEqualHex(hash, secret.tokenHash);
  }
  return secret.sessionsToken.length > 0 && secret.sessionsToken === token;
}

// Per-attempt egress CA and gateway-side X.509 leaf signing (#590).
//
// Pure WebCrypto + ASN.1 DER (ECDSA P-256 / SHA-256, zero external crypto
// dependencies) so Cloudflare Workers and Node run the exact same code.
// The CA private key is generated on the gateway at token issuance, encrypted
// with purpose "managed.egress.ca" (Node KMS-compatible `secrets.cipherFor` /
// CF `WebCryptoAesGcm`), stored on the attempt row beside `sandbox_token_hashes`,
// and NEVER leaves the gateway.

export const EGRESS_CA_CIPHER_PURPOSE = "managed.egress.ca";

/** Default maximum leaf certificate lifetime (1 hour, bounded by execution lease). */
export const DEFAULT_EGRESS_LEAF_MAX_LIFETIME_MS = 60 * 60 * 1_000;
/** Per-attempt CA validity window (7 days; attempt fencing revokes it far earlier). */
export const DEFAULT_EGRESS_CA_LIFETIME_MS = 7 * 24 * 60 * 60 * 1_000;
/** Clock-skew buffer applied to notBefore on CA and leaf certificates. */
const CA_CLOCK_SKEW_MS = 5 * 60 * 1_000;
const LEAF_CLOCK_SKEW_MS = 60 * 1_000;

const ECDSA_P256_KEY = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDSA_P256_IMPORT = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDSA_SHA256_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

const OID_ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";
const OID_COMMON_NAME = "2.5.4.3";
const OID_SUBJECT_KEY_IDENTIFIER = "2.5.29.14";
const OID_KEY_USAGE = "2.5.29.15";
const OID_SUBJECT_ALT_NAME = "2.5.29.17";
const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const OID_AUTHORITY_KEY_IDENTIFIER = "2.5.29.35";
const OID_EXT_KEY_USAGE = "2.5.29.37";
const OID_EKU_SERVER_AUTH = "1.3.6.1.5.5.7.3.1";

const MAX_PUBLIC_KEY_PEM_LENGTH = 4096;

/** Minimal encrypt/decrypt port satisfied by NodeSecrets.cipherFor and WebCryptoAesGcm. */
export interface EgressCaCipher {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

/** Gateway-side CA material (private key NEVER serialized to sandbox or logs). */
export interface EgressCaMaterial {
  certPem: string;
  keyPem: string;
  subjectCn: string;
  skiHex: string;
  notAfterMs: number;
}

interface SealedEgressCaColumn {
  v: 1;
  /** Public CA certificate PEM (safe to deliver to sandbox binding.json without decrypting). */
  cert: string;
  /** AES-GCM ciphertext of JSON { cert, key, cn, ski, notAfterMs }. */
  sealed: string;
}

interface SealedEgressCaPlaintext {
  cert: string;
  key: string;
  cn: string;
  ski: string;
  notAfterMs: number;
}

const encoder = new TextEncoder();

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function derTag(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes([Uint8Array.of(tag), derLength(content.byteLength), content]);
}

function derSequence(...items: Uint8Array[]): Uint8Array {
  return derTag(0x30, concatBytes(items));
}

function derSet(...items: Uint8Array[]): Uint8Array {
  return derTag(0x31, concatBytes(items));
}

function derContextConstructed(num: number, ...items: Uint8Array[]): Uint8Array {
  return derTag(0xa0 | num, concatBytes(items));
}

function derContextPrimitive(num: number, content: Uint8Array): Uint8Array {
  return derTag(0x80 | num, content);
}

function derBoolean(value: boolean): Uint8Array {
  return derTag(0x01, Uint8Array.of(value ? 0xff : 0x00));
}

function derOctetString(bytes: Uint8Array): Uint8Array {
  return derTag(0x04, bytes);
}

function derBitString(bytes: Uint8Array, unusedBits = 0): Uint8Array {
  return derTag(0x03, concatBytes([Uint8Array.of(unusedBits), bytes]));
}

function derUtf8String(text: string): Uint8Array {
  return derTag(0x0c, encoder.encode(text));
}

function derUnsignedInteger(raw: Uint8Array): Uint8Array {
  let start = 0;
  while (start < raw.byteLength - 1 && raw[start] === 0x00) start += 1;
  const trimmed = raw.subarray(start);
  if ((trimmed[0]! & 0x80) !== 0) {
    return derTag(0x02, concatBytes([Uint8Array.of(0x00), trimmed]));
  }
  return derTag(0x02, trimmed);
}

function derSmallInteger(value: number): Uint8Array {
  return derTag(0x02, Uint8Array.of(value));
}

function derOid(dotted: string): Uint8Array {
  const parts = dotted.split(".").map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let value = parts[i]!;
    if (value === 0) {
      out.push(0);
      continue;
    }
    const encoded: number[] = [];
    while (value > 0) {
      encoded.unshift(value & 0x7f);
      value >>>= 7;
    }
    for (let j = 0; j < encoded.length - 1; j++) {
      encoded[j] = encoded[j]! | 0x80;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Uint8Array.of(...out));
}

function derTime(date: Date): Uint8Array {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const year = date.getUTCFullYear();
  const rest =
    pad2(date.getUTCMonth() + 1)
    + pad2(date.getUTCDate())
    + pad2(date.getUTCHours())
    + pad2(date.getUTCMinutes())
    + pad2(date.getUTCSeconds())
    + "Z";
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, encoder.encode(pad2(year % 100) + rest));
  }
  return derTag(0x18, encoder.encode(String(year).padStart(4, "0") + rest));
}

function derCommonName(cn: string): Uint8Array {
  return derSequence(derSet(derSequence(derOid(OID_COMMON_NAME), derUtf8String(cn))));
}

function derExtension(oid: string, critical: boolean, value: Uint8Array): Uint8Array {
  return critical
    ? derSequence(derOid(oid), derBoolean(true), derOctetString(value))
    : derSequence(derOid(oid), derOctetString(value));
}

function derAlgorithmEcdsaSha256(): Uint8Array {
  // RFC 5758 §3.2: parameters MUST be omitted for ecdsa-with-SHA256.
  return derSequence(derOid(OID_ECDSA_WITH_SHA256));
}

function p1363ToDerEcdsaSignature(raw: Uint8Array): Uint8Array {
  if (raw.byteLength !== 64) {
    throw new Error(`Unexpected P-256 ECDSA signature length: ${raw.byteLength}`);
  }
  return derSequence(
    derUnsignedInteger(raw.subarray(0, 32)),
    derUnsignedInteger(raw.subarray(32, 64)),
  );
}

function randomSerialNumber(): Uint8Array {
  const serial = crypto.getRandomValues(new Uint8Array(16));
  // Ensure positive non-zero 16-octet serial number (RFC 5280 §4.1.2.2).
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  return serial;
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(hex)) {
    throw new Error("Invalid hex encoding");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function encodePem(der: Uint8Array, label: string): string {
  let binary = "";
  for (let i = 0; i < der.byteLength; i += 8192) {
    binary += String.fromCharCode(...der.subarray(i, i + 8192));
  }
  const b64 = btoa(binary);
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

export function decodePem(pem: string, expectedLabel: string): Uint8Array | null {
  if (typeof pem !== "string" || pem.length === 0 || pem.length > 16_384) return null;
  const trimmed = pem.trim();
  const header = `-----BEGIN ${expectedLabel}-----`;
  const footer = `-----END ${expectedLabel}-----`;
  if (!trimmed.startsWith(header) || !trimmed.endsWith(footer)) return null;
  const inner = trimmed.slice(header.length, trimmed.length - footer.length).replace(/\s+/gu, "");
  if (inner.length === 0 || inner.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(inner)) {
    return null;
  }
  try {
    const binary = atob(inner);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

type WebCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type WebCryptoKeyPair = { publicKey: WebCryptoKey; privateKey: WebCryptoKey };
type WebCryptoBuffer = Parameters<typeof crypto.subtle.sign>[2];

async function computeKeyIdentifier(publicKey: WebCryptoKey): Promise<Uint8Array> {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey) as ArrayBuffer);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
  // RFC 7093 method 1: 160-bit truncated SHA-256.
  return hash.subarray(0, 20);
}

async function signTbsCertificate(tbs: Uint8Array, signingKey: WebCryptoKey): Promise<Uint8Array> {
  const rawSig = new Uint8Array(await crypto.subtle.sign(ECDSA_SHA256_SIGN, signingKey, tbs as WebCryptoBuffer));
  const derSig = p1363ToDerEcdsaSignature(rawSig);
  return derSequence(tbs, derAlgorithmEcdsaSha256(), derBitString(derSig, 0));
}

/** Generate a fresh per-attempt ECDSA P-256 CA (`BasicConstraints: CA=true, pathlen:0`). */
export async function generateEgressCa(options: { nowMs?: number; lifetimeMs?: number } = {}): Promise<EgressCaMaterial> {
  const nowMs = options.nowMs ?? Date.now();
  const lifetimeMs = options.lifetimeMs ?? DEFAULT_EGRESS_CA_LIFETIME_MS;
  const keys = await crypto.subtle.generateKey(ECDSA_P256_KEY, true, ["sign", "verify"]) as WebCryptoKeyPair;
  const spkiDer = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey) as ArrayBuffer);
  const pkcs8Der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey) as ArrayBuffer);
  const ski = await computeKeyIdentifier(keys.publicKey);
  const skiHex = bytesToHex(ski);
  const tag = bytesToHex(crypto.getRandomValues(new Uint8Array(4)));
  const subjectCn = `OpenMA Egress Attempt CA ${tag}`;
  const notBeforeMs = nowMs - CA_CLOCK_SKEW_MS;
  const notAfterMs = Math.floor((nowMs + lifetimeMs) / 1_000) * 1_000;
  const subject = derCommonName(subjectCn);
  const extensions = derSequence(
    // BasicConstraints: critical, cA=TRUE, pathLenConstraint=0
    derExtension(OID_BASIC_CONSTRAINTS, true, derSequence(derBoolean(true), derSmallInteger(0))),
    // KeyUsage: critical, keyCertSign (bit 5 = 0x04) | cRLSign (bit 6 = 0x02) -> 0x06 with 1 unused bit
    derExtension(OID_KEY_USAGE, true, derBitString(Uint8Array.of(0x06), 1)),
    // SubjectKeyIdentifier
    derExtension(OID_SUBJECT_KEY_IDENTIFIER, false, derOctetString(ski)),
  );
  const tbs = derSequence(
    derContextConstructed(0, derSmallInteger(2)), // v3
    derUnsignedInteger(randomSerialNumber()),
    derAlgorithmEcdsaSha256(),
    subject, // self-signed issuer
    derSequence(derTime(new Date(notBeforeMs)), derTime(new Date(notAfterMs))),
    subject,
    spkiDer,
    derContextConstructed(3, extensions),
  );
  const certDer = await signTbsCertificate(tbs, keys.privateKey);
  return {
    certPem: encodePem(certDer, "CERTIFICATE"),
    keyPem: encodePem(pkcs8Der, "PRIVATE KEY"),
    subjectCn,
    skiHex,
    notAfterMs,
  };
}

/** Seal per-attempt CA material into the JSON column stored in `sealed_egress_ca`.
 * The outer `cert` allows reading the public CA cert on same-attempt token rotation
 * without decrypting; signing always opens the authenticated `sealed` ciphertext. */
export async function sealEgressCa(ca: EgressCaMaterial, cipher: EgressCaCipher): Promise<string> {
  const plaintext: SealedEgressCaPlaintext = {
    cert: ca.certPem,
    key: ca.keyPem,
    cn: ca.subjectCn,
    ski: ca.skiHex,
    notAfterMs: ca.notAfterMs,
  };
  const column: SealedEgressCaColumn = {
    v: 1,
    cert: ca.certPem,
    sealed: await cipher.encrypt(JSON.stringify(plaintext)),
  };
  return JSON.stringify(column);
}

/** Extract the public CA certificate PEM from a `sealed_egress_ca` column value. */
export function extractEgressCaCertPem(sealedRowValue: string | null | undefined): string | null {
  if (!sealedRowValue) return null;
  try {
    const parsed = JSON.parse(sealedRowValue) as Partial<SealedEgressCaColumn>;
    if (
      parsed.v !== 1
      || typeof parsed.cert !== "string"
      || !parsed.cert.includes("-----BEGIN CERTIFICATE-----")
      || !parsed.cert.includes("-----END CERTIFICATE-----")
      || parsed.cert.includes("PRIVATE KEY")
    ) {
      return null;
    }
    return parsed.cert;
  } catch {
    return null;
  }
}

/** Decrypt and validate gateway-side CA material from `sealed_egress_ca`. */
export async function openEgressCa(sealedRowValue: string, cipher: EgressCaCipher): Promise<EgressCaMaterial> {
  const column = JSON.parse(sealedRowValue) as Partial<SealedEgressCaColumn>;
  if (column.v !== 1 || typeof column.sealed !== "string" || column.sealed === "") {
    throw new Error("Invalid sealed egress CA envelope");
  }
  const plaintext = JSON.parse(await cipher.decrypt(column.sealed)) as Partial<SealedEgressCaPlaintext>;
  if (
    typeof plaintext.cert !== "string"
    || typeof plaintext.key !== "string"
    || typeof plaintext.cn !== "string"
    || typeof plaintext.ski !== "string"
    || typeof plaintext.notAfterMs !== "number"
    || !Number.isFinite(plaintext.notAfterMs)
  ) {
    throw new Error("Invalid decrypted egress CA payload");
  }
  return {
    certPem: plaintext.cert,
    keyPem: plaintext.key,
    subjectCn: plaintext.cn,
    skiHex: plaintext.ski,
    notAfterMs: plaintext.notAfterMs,
  };
}

/** Strict DNS hostname validation for `POST /v1/oma/egress/sign`.
 * Rejects empty strings, wildcards, IPv4/IPv6 literals (including numeric/hex forms),
 * ports, schemes, paths, trailing dots, and control/injection characters. */
export function validateEgressSignHostname(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 253) return null;
  // ASCII hostname characters only — immediately rejects *, :, [, ], /, \, whitespace, control chars, commas, etc.
  if (!/^[A-Za-z0-9.-]+$/u.test(raw)) return null;
  if (raw.startsWith(".") || raw.endsWith(".") || raw.includes("..")) return null;
  const normalized = raw.toLowerCase();
  const labels = normalized.split(".");
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return null;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) return null;
  }
  // Reject IPv4 literals and numeric/hex-encoded IP forms (RFC 3986 / RFC 1123: TLD/final label cannot be all-digits).
  const last = labels[labels.length - 1]!;
  if (/^\d+$/u.test(last)) return null;
  if (labels.every((label) => /^(?:\d+|0x[0-9a-f]+)$/u.test(label))) return null;
  return normalized;
}

/** Parse and validate an ECDSA P-256 SubjectPublicKeyInfo PEM, returning
 * canonical re-exported SPKI DER and its CryptoKey (never trusts caller DER bytes verbatim). */
export async function importValidatedLeafPublicKey(publicKeyPem: unknown): Promise<{
  publicKey: WebCryptoKey;
  spkiDer: Uint8Array;
}> {
  if (typeof publicKeyPem !== "string" || publicKeyPem.length === 0 || publicKeyPem.length > MAX_PUBLIC_KEY_PEM_LENGTH) {
    throw new Error("Invalid public key PEM");
  }
  const der = decodePem(publicKeyPem, "PUBLIC KEY");
  if (der === null) throw new Error("Invalid public key PEM");
  const publicKey = await crypto.subtle.importKey("spki", der as WebCryptoBuffer, ECDSA_P256_IMPORT, true, ["verify"]);
  const spkiDer = new Uint8Array(await crypto.subtle.exportKey("spki", publicKey) as ArrayBuffer);
  return { publicKey, spkiDer };
}

export interface SignEgressLeafInput {
  ca: EgressCaMaterial;
  /** Already validated strict DNS hostname (re-validated defensively). */
  hostname: string;
  /** Caller's ECDSA P-256 SPKI PEM. */
  publicKeyPem: string;
  nowMs?: number;
  /** Execution attempt lease expiry (epoch ms); leaf notAfter is strictly bounded by this. */
  leaseExpiresAtMs: number;
  /** Maximum leaf lifetime in ms (defaults to 1 hour). */
  maxLifetimeMs?: number;
}

export interface SignedEgressLeaf {
  certPem: string;
  notBeforeMs: number;
  notAfterMs: number;
}

/** Construct and sign an X.509 v3 leaf certificate on the gateway:
 *  - Exactly 1 DNS SAN matching `hostname`
 *  - BasicConstraints: critical, CA=false
 *  - KeyUsage: critical, digitalSignature
 *  - ExtendedKeyUsage: serverAuth (1.3.6.1.5.5.7.3.1)
 *  - Short validity bounded by `maxLifetimeMs` (hours), `leaseExpiresAtMs`, and CA `notAfterMs`
 *  - Signed by the attempt's P-256 CA (`pathlen:0`) */
export async function signEgressLeafCertificate(input: SignEgressLeafInput): Promise<SignedEgressLeaf> {
  const hostname = validateEgressSignHostname(input.hostname);
  if (hostname === null) throw new Error("Invalid hostname for egress leaf certificate");
  const nowMs = input.nowMs ?? Date.now();
  const maxLifetimeMs = input.maxLifetimeMs ?? DEFAULT_EGRESS_LEAF_MAX_LIFETIME_MS;
  const boundMs = Math.min(nowMs + maxLifetimeMs, input.leaseExpiresAtMs, input.ca.notAfterMs);
  const notAfterMs = Math.floor(boundMs / 1_000) * 1_000;
  if (notAfterMs <= Math.floor(nowMs / 1_000) * 1_000 - 1_000) {
    throw new Error("Execution lease has expired for leaf certificate signing");
  }
  const notBeforeMs = Math.floor((nowMs - LEAF_CLOCK_SKEW_MS) / 1_000) * 1_000;

  const { publicKey, spkiDer } = await importValidatedLeafPublicKey(input.publicKeyPem);
  const caKeyDer = decodePem(input.ca.keyPem, "PRIVATE KEY");
  if (caKeyDer === null) throw new Error("Invalid egress CA private key");
  const signingKey = await crypto.subtle.importKey("pkcs8", caKeyDer as WebCryptoBuffer, ECDSA_P256_IMPORT, false, ["sign"]);

  const leafSki = await computeKeyIdentifier(publicKey);
  const caSki = hexToBytes(input.ca.skiHex);

  const extensions = derSequence(
    // BasicConstraints: critical, CA=FALSE (DER omits FALSE default -> empty SEQUENCE)
    derExtension(OID_BASIC_CONSTRAINTS, true, derSequence()),
    // KeyUsage: critical, digitalSignature (bit 0 = 0x80 -> 7 unused bits)
    derExtension(OID_KEY_USAGE, true, derBitString(Uint8Array.of(0x80), 7)),
    // ExtendedKeyUsage: serverAuth only
    derExtension(OID_EXT_KEY_USAGE, false, derSequence(derOid(OID_EKU_SERVER_AUTH))),
    // SubjectAlternativeName: exactly 1 dNSName ([2] IMPLICIT IA5String)
    derExtension(OID_SUBJECT_ALT_NAME, false, derSequence(derContextPrimitive(2, encoder.encode(hostname)))),
    // SubjectKeyIdentifier
    derExtension(OID_SUBJECT_KEY_IDENTIFIER, false, derOctetString(leafSki)),
    // AuthorityKeyIdentifier: [0] IMPLICIT keyIdentifier
    derExtension(OID_AUTHORITY_KEY_IDENTIFIER, false, derSequence(derContextPrimitive(0, caSki))),
  );

  const tbs = derSequence(
    derContextConstructed(0, derSmallInteger(2)), // v3
    derUnsignedInteger(randomSerialNumber()),
    derAlgorithmEcdsaSha256(),
    derCommonName(input.ca.subjectCn),
    derSequence(derTime(new Date(notBeforeMs)), derTime(new Date(notAfterMs))),
    derCommonName(hostname),
    spkiDer,
    derContextConstructed(3, extensions),
  );
  const certDer = await signTbsCertificate(tbs, signingKey);
  return {
    certPem: encodePem(certDer, "CERTIFICATE"),
    notBeforeMs,
    notAfterMs,
  };
}

/** Sign an IPv4 or DNS certificate for local TLS test fixtures only (never called by /v1/oma/egress/sign). */
export async function signTestServerLeafCertificate(input: {
  ca: EgressCaMaterial;
  host: string;
  nowMs?: number;
}): Promise<{ cert: string; key: string }> {
  const nowMs = input.nowMs ?? Date.now();
  const keys = await crypto.subtle.generateKey(ECDSA_P256_KEY, true, ["sign", "verify"]) as WebCryptoKeyPair;
  const spkiDer = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey) as ArrayBuffer);
  const pkcs8Der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keys.privateKey) as ArrayBuffer);
  const caKeyDer = decodePem(input.ca.keyPem, "PRIVATE KEY");
  if (caKeyDer === null) throw new Error("Invalid test CA private key");
  const signingKey = await crypto.subtle.importKey("pkcs8", caKeyDer as WebCryptoBuffer, ECDSA_P256_IMPORT, false, ["sign"]);
  const leafSki = await computeKeyIdentifier(keys.publicKey);
  const caSki = hexToBytes(input.ca.skiHex);
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(input.host);
  const sanEntry = ipv4
    ? derContextPrimitive(7, Uint8Array.of(Number(ipv4[1]), Number(ipv4[2]), Number(ipv4[3]), Number(ipv4[4])))
    : derContextPrimitive(2, encoder.encode(input.host.toLowerCase()));
  const extensions = derSequence(
    derExtension(OID_BASIC_CONSTRAINTS, true, derSequence()),
    derExtension(OID_KEY_USAGE, true, derBitString(Uint8Array.of(0x80), 7)),
    derExtension(OID_EXT_KEY_USAGE, false, derSequence(derOid(OID_EKU_SERVER_AUTH))),
    derExtension(OID_SUBJECT_ALT_NAME, false, derSequence(sanEntry)),
    derExtension(OID_SUBJECT_KEY_IDENTIFIER, false, derOctetString(leafSki)),
    derExtension(OID_AUTHORITY_KEY_IDENTIFIER, false, derSequence(derContextPrimitive(0, caSki))),
  );
  const tbs = derSequence(
    derContextConstructed(0, derSmallInteger(2)),
    derUnsignedInteger(randomSerialNumber()),
    derAlgorithmEcdsaSha256(),
    derCommonName(input.ca.subjectCn),
    derSequence(derTime(new Date(nowMs - CA_CLOCK_SKEW_MS)), derTime(new Date(Math.min(nowMs + 24 * 60 * 60 * 1_000, input.ca.notAfterMs)))),
    derCommonName(input.host),
    spkiDer,
    derContextConstructed(3, extensions),
  );
  const certDer = await signTbsCertificate(tbs, signingKey);
  return {
    cert: encodePem(certDer, "CERTIFICATE"),
    key: encodePem(pkcs8Der, "PRIVATE KEY"),
  };
}

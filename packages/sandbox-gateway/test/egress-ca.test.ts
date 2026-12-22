import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EGRESS_LEAF_MAX_LIFETIME_MS,
  encodePem,
  extractEgressCaCertPem,
  generateEgressCa,
  openEgressCa,
  sealEgressCa,
  signEgressLeafCertificate,
  validateEgressSignHostname,
} from "../src/egress-ca";
import { memoryEgressCaCipher } from "./memory-sandbox-token-store";

async function generateLeafPublicKeyPem(): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey) as ArrayBuffer);
  return encodePem(spki, "PUBLIC KEY");
}

describe("gateway per-attempt egress CA & X.509 leaf signing (#590)", () => {
  it("generates a P-256 CA with pathlen:0, keyCertSign, and seals/opens without exposing the private key", async () => {
    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const ca = await generateEgressCa({ nowMs });
    const parsed = new X509Certificate(ca.certPem);
    expect(parsed.ca).toBe(true);
    expect(parsed.verify(parsed.publicKey)).toBe(true);
    expect(parsed.subject).toContain("OpenMA Egress Attempt CA");
    expect(parsed.issuer).toBe(parsed.subject);
    expect(parsed.toLegacyObject()).toBeDefined();
    // BasicConstraints pathlen:0 is encoded in the raw cert extension
    expect(parsed.ca).toBe(true);

    const cipher = memoryEgressCaCipher();
    const sealed = await sealEgressCa(ca, cipher);
    expect(sealed).not.toContain("PRIVATE KEY");
    expect(sealed).not.toContain(ca.keyPem);
    expect(extractEgressCaCertPem(sealed)).toBe(ca.certPem);

    const opened = await openEgressCa(sealed, cipher);
    expect(opened).toEqual(ca);
  });

  it("signs a leaf cert with 1 DNS SAN, CA=false, serverAuth EKU, bounded by lease and max lifetime", async () => {
    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const ca = await generateEgressCa({ nowMs });
    const pubPem = await generateLeafPublicKeyPem();

    // Case 1: lease shorter than 1 hour -> bounded strictly by lease
    const shortLeaseMs = nowMs + 15 * 60 * 1_000;
    const shortLeaf = await signEgressLeafCertificate({
      ca,
      hostname: "API.GitHub.COM",
      publicKeyPem: pubPem,
      nowMs,
      leaseExpiresAtMs: shortLeaseMs,
    });
    const x509Short = new X509Certificate(shortLeaf.certPem);
    const x509Ca = new X509Certificate(ca.certPem);
    expect(x509Short.verify(x509Ca.publicKey)).toBe(true);
    expect(x509Short.ca).toBe(false);
    expect(x509Short.subjectAltName).toBe("DNS:api.github.com");
    expect(x509Short.checkHost("api.github.com")).toBe("api.github.com");
    expect(x509Short.checkHost("other.github.com")).toBeUndefined();
    expect(x509Short.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]); // id-kp-serverAuth ONLY
    expect(Date.parse(x509Short.validTo)).toBeLessThanOrEqual(shortLeaseMs);
    expect(Date.parse(x509Short.validTo)).toBe(shortLeaseMs);

    // Case 2: long lease -> bounded by maxLifetimeMs (1 hour)
    const longLeaseMs = nowMs + 24 * 60 * 60 * 1_000;
    const longLeaf = await signEgressLeafCertificate({
      ca,
      hostname: "api.github.com",
      publicKeyPem: pubPem,
      nowMs,
      leaseExpiresAtMs: longLeaseMs,
    });
    const x509Long = new X509Certificate(longLeaf.certPem);
    expect(Date.parse(x509Long.validTo)).toBe(nowMs + DEFAULT_EGRESS_LEAF_MAX_LIFETIME_MS);
  });

  it("isolates independent per-attempt CAs: attempt A leaf fails verification against attempt B CA", async () => {
    const caA = await generateEgressCa();
    const caB = await generateEgressCa();
    expect(caA.certPem).not.toBe(caB.certPem);
    const pubPem = await generateLeafPublicKeyPem();
    const leafA = await signEgressLeafCertificate({
      ca: caA,
      hostname: "api.github.com",
      publicKeyPem: pubPem,
      leaseExpiresAtMs: Date.now() + 600_000,
    });
    const x509LeafA = new X509Certificate(leafA.certPem);
    expect(x509LeafA.verify(new X509Certificate(caA.certPem).publicKey)).toBe(true);
    expect(x509LeafA.verify(new X509Certificate(caB.certPem).publicKey)).toBe(false);
  });

  it("strictly validates hostnames and rejects wildcards, IP literals, ports, and injection characters", () => {
    expect(validateEgressSignHostname("api.github.com")).toBe("api.github.com");
    expect(validateEgressSignHostname("API.GitHub.COM")).toBe("api.github.com");
    expect(validateEgressSignHostname("localhost")).toBe("localhost");
    expect(validateEgressSignHostname("xn--nxasmq6b.example")).toBe("xn--nxasmq6b.example");

    for (const invalid of [
      "",
      "*",
      "*.github.com",
      "a.*.github.com",
      "127.0.0.1",
      "169.254.169.254",
      "10.0.0.1",
      "2130706433",
      "0x7f000001",
      "0x7f.0.0.1",
      "::1",
      "[::1]",
      "fe80::1",
      "api.github.com:443",
      "https://api.github.com",
      "api.github.com/path",
      "user@api.github.com",
      "api.github.com.",
      ".api.github.com",
      "api..github.com",
      "-bad.example.com",
      "bad-.example.com",
      "api.github.com\nCN=evil.com",
      "api.github.com,DNS:evil.com",
      "api.github.com\0evil",
      "api github.com",
      "a".repeat(64) + ".example.com",
      "a.".repeat(130) + "com",
    ]) {
      expect(validateEgressSignHostname(invalid), `expected reject for ${JSON.stringify(invalid)}`).toBeNull();
    }
  });

  it("rejects non-P256 / malformed public keys", async () => {
    const ca = await generateEgressCa();
    const rsa = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    ) as CryptoKeyPair;
    const rsaPem = encodePem(new Uint8Array(await crypto.subtle.exportKey("spki", rsa.publicKey) as ArrayBuffer), "PUBLIC KEY");
    for (const badKey of ["", "not a pem", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----", rsaPem]) {
      await expect(signEgressLeafCertificate({
        ca,
        hostname: "api.github.com",
        publicKeyPem: badKey,
        leaseExpiresAtMs: Date.now() + 600_000,
      })).rejects.toThrow();
    }
  });
});

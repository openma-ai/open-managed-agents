import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  encodePem,
  generateEgressCa,
  sealEgressCa,
  type EgressCaCipher,
} from "@open-managed-agents/sandbox-gateway";
import {
  createCredentialEgressCore,
  createCredentialEgressRelay,
  createEgressSignRateLimiter,
  type CredentialEgressCorePorts,
} from "../src/relay";

const scope = { workspaceId: "ws", sessionId: "session", vaultIds: ["vault"] };
const DENIED = "Credential relay request denied";

function fixture(respond: (request: Request) => Response = () => new Response("ok")) {
  const sent: Request[] = [];
  const lookups: Array<{ scope: unknown; hostname: string }> = [];
  const credentials = {
    outboundTarget: async (lookupScope: unknown, hostname: string) => {
      lookups.push({ scope: lookupScope, hostname });
      return hostname === "upstream.example" ? { upstreamUrl: "https://upstream.example", upstreamToken: "real-token" } : null;
    },
    forward: async (_workspaceId: string, target: { upstreamToken: string }, send: (token: string) => Promise<Response>) => ({ response: await send(target.upstreamToken) }),
  } as unknown as CredentialEgressCorePorts["credentials"];
  const ports = { credentials, send: async (request: Request) => { sent.push(request); return respond(request); } };
  return { core: createCredentialEgressCore(ports), ports, sent, lookups };
}
const input = (overrides: Partial<{ target: string; method: string; headers: Headers; body: ArrayBuffer | null }> = {}) => ({
  target: "https://upstream.example/a%2Fb?q=1", method: "POST", headers: new Headers({ authorization: "Bearer __cap_managed__" }),
  body: new Uint8Array([0, 255, 128]).buffer, ...overrides,
});
async function expectDenied(response: Response, status: number) {
  expect(response.status).toBe(status); expect(await response.text()).toBe(DENIED);
}
const invalidTargets = ["http://upstream.example/", "https://user@upstream.example/", "https://:secret@upstream.example/",
  "https://upstream.example/#fragment", "https://upstream.example/v1/oma/egress/forward", "not a url", ""];

describe("credential egress core", () => {
  it("resolves whether the Session has a Vault target for the hostname", async () => {
    const f = fixture();
    const injected = await f.core.resolve(scope, "https://upstream.example/path");
    expect(injected.status).toBe(200); expect(await injected.json()).toEqual({ inject: true });
    expect(await (await f.core.resolve(scope, "https://public.example/")).json()).toEqual({ inject: false });
    expect(f.lookups).toEqual([{ scope, hostname: "upstream.example" }, { scope, hostname: "public.example" }]);
    expect(f.sent).toHaveLength(0);
  });

  it.each(invalidTargets)("rejects target %j with 400 before any Vault lookup", async target => {
    const f = fixture();
    await expectDenied(await f.core.resolve(scope, target), 400);
    await expectDenied(await f.core.forward(scope, input({ target })), 400);
    expect(f.lookups).toHaveLength(0); expect(f.sent).toHaveLength(0);
  });

  it.each(["", "get", "PO ST", "P0ST", "CONNECT", "TRACE"])("rejects method %j with 400", async method => {
    const f = fixture();
    await expectDenied(await f.core.forward(scope, input({ method })), 400);
    expect(f.sent).toHaveLength(0);
  });

  it("refuses with 403 when no Vault target matches, before validating the method", async () => {
    const f = fixture();
    await expectDenied(await f.core.forward(scope, input({ target: "https://public.example/" })), 403);
    await expectDenied(await f.core.forward(scope, input({ target: "https://public.example/", method: "TRACE" })), 403);
    expect(f.sent).toHaveLength(0);
  });

  it("injects the real token and strips hop, proxy and relay headers on the way out", async () => {
    const f = fixture();
    const headers = new Headers({
      authorization: "Bearer __cap_managed__", connection: "x-hop, keep-alive", "x-hop": "strip", "keep-alive": "timeout=5",
      "proxy-authorization": "strip", "proxy-connection": "strip", te: "trailers", trailer: "x-t", upgrade: "h2c",
      "x-oma-egress-target": "strip", "x-client": "keep", "content-type": "application/octet-stream",
    });
    const response = await f.core.forward(scope, input({ headers }));
    expect(response.status).toBe(200);
    const request = f.sent[0]!;
    expect(request.url).toBe("https://upstream.example/a%2Fb?q=1");
    expect(request.method).toBe("POST"); expect(request.redirect).toBe("manual");
    expect(request.headers.get("authorization")).toBe("Bearer real-token");
    expect(request.headers.get("x-client")).toBe("keep");
    expect(request.headers.get("content-type")).toBe("application/octet-stream");
    for (const name of ["connection", "x-hop", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "upgrade", "x-oma-egress-target"]) {
      expect(request.headers.has(name), name).toBe(false);
    }
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(new Uint8Array([0, 255, 128]));
    expect(headers.get("x-hop")).toBe("strip");
  });

  it("rejects inbound headers it cannot sanitize with 400", async () => {
    const f = fixture();
    await expectDenied(await f.core.forward(scope, input({ headers: new Headers({ connection: "bad name" }) })), 400);
    expect(f.sent).toHaveLength(0);
  });

  it("strips hop and relay headers from the upstream response and forwards status, statusText and body", async () => {
    const f = fixture(() => new Response(new Uint8Array([1, 255]), { status: 418, statusText: "Teapot", headers: {
      connection: "x-hop", "x-hop": "strip", "proxy-authenticate": "strip", "transfer-encoding": "chunked",
      "x-oma-egress-head-content-length": "9", "x-upstream": "keep",
    } }));
    const response = await f.core.forward(scope, input());
    expect(response.status).toBe(418); expect(response.statusText).toBe("Teapot");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 255]));
    expect(response.headers.get("x-upstream")).toBe("keep");
    for (const name of ["connection", "x-hop", "proxy-authenticate", "transfer-encoding", "x-oma-egress-head-content-length"]) {
      expect(response.headers.has(name), name).toBe(false);
    }
  });

  it.each(["GET", "HEAD"])("sends no body for %s even when one is supplied", async method => {
    const f = fixture();
    expect((await f.core.forward(scope, input({ method }))).status).toBe(200);
    expect(f.sent[0]!.method).toBe(method); expect(f.sent[0]!.body).toBeNull();
  });

  it("sends a null body for other methods when none is supplied", async () => {
    const f = fixture();
    expect((await f.core.forward(scope, input({ method: "DELETE", body: null }))).status).toBe(200);
    expect(f.sent[0]!.method).toBe("DELETE"); expect(f.sent[0]!.body).toBeNull();
  });
});

describe("credential egress relay envelope over the core", () => {
  /** The sandbox-gateway decision is the port: accepted / rejected (401) / unavailable (503). */
  async function relayFixture(decision: "accepted" | "rejected" | "unavailable" = "accepted") {
    const f = fixture();
    const seen: Array<string | null> = [];
    const warnings: string[] = [];
    const relay = createCredentialEgressRelay({ ...f.ports,
      log: { warn: (_fields, message) => { warnings.push(message); } },
      authenticate: async (authorization) => {
        seen.push(authorization);
        if (authorization !== "Basic valid") return { type: "rejected" };
        return decision === "accepted" ? { type: "accepted", scope: { workspaceId: "ws", sessionId: "session", vaultIds: ["vault"] } }
          : decision === "rejected" ? { type: "rejected" } : { type: "unavailable", error: new Error("db down") };
      } });
    const request = (headers: Record<string, string>, authorization = "Basic valid") => new Request("https://control.example/forward", {
      method: "POST", headers: { authorization, "x-oma-egress-method": "POST", ...headers }, body: new Uint8Array([7, 8]),
    });
    return { ...f, relay, request, seen, warnings };
  }

  it("authenticates before the core: rejected = 401, could-not-check = 503 (the forwarder stays up), never a lookup", async () => {
    const f = await relayFixture();
    await expectDenied(await f.relay.handle("resolve", f.request({ "x-oma-egress-target": "https://upstream.example/" }, "")), 401);
    await expectDenied(await f.relay.handle("forward", f.request({ "x-oma-egress-target": "https://upstream.example/" }, "Bearer forged.pass")), 401);
    const ended = await relayFixture("rejected");
    await expectDenied(await ended.relay.handle("forward", ended.request({ "x-oma-egress-target": "https://upstream.example/" })), 401);
    const down = await relayFixture("unavailable");
    const response = await down.relay.handle("forward", down.request({ "x-oma-egress-target": "https://upstream.example/" }));
    expect(response.status).toBe(503);
    expect(down.warnings).toHaveLength(1);
    for (const g of [f, ended, down]) expect(g.lookups).toHaveLength(0);
  });

  it("keeps the Vault 403 ahead of envelope errors and never buffers a denied body", async () => {
    const f = await relayFixture();
    const bad = { "x-oma-egress-headers": "[\"not-an-object\"]" };
    const noTarget = f.request({ "x-oma-egress-target": "https://public.example/", ...bad });
    await expectDenied(await f.relay.handle("forward", noTarget), 403);
    expect(noTarget.bodyUsed).toBe(false);
    for (const envelope of ["[\"x\"]", "null", "{\"a\":1}", "not json", "{\"bad name\":\"v\"}"]) {
      const denied = f.request({ "x-oma-egress-target": "https://upstream.example/", "x-oma-egress-headers": envelope });
      await expectDenied(await f.relay.handle("forward", denied), 400);
      expect(denied.bodyUsed).toBe(false);
    }
    expect(await (await f.relay.handle("resolve", f.request({ "x-oma-egress-target": "https://upstream.example/", ...bad }))).json()).toEqual({ inject: true });
    expect(f.sent).toHaveLength(0);
    expect((await f.relay.handle("forward", f.request({ "x-oma-egress-target": "https://upstream.example/" }))).status).toBe(200);
    expect(new Uint8Array(await f.sent[0]!.arrayBuffer())).toEqual(new Uint8Array([7, 8]));
  });
});

function testAesGcmCipher(secret = "resolver-test-egress-ca-secret"): EgressCaCipher {
  const keyPromise = crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(`test:${secret}`))
    .then((raw) => crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]));
  return {
    async encrypt(plaintext: string) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyPromise, new TextEncoder().encode(plaintext)));
      const combined = new Uint8Array(12 + ct.byteLength);
      combined.set(iv, 0); combined.set(ct, 12);
      return Buffer.from(combined).toString("base64");
    },
    async decrypt(ciphertext: string) {
      const combined = Buffer.from(ciphertext, "base64");
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: combined.subarray(0, 12) }, await keyPromise, combined.subarray(12));
      return new TextDecoder().decode(plain);
    },
  };
}

async function generateLeafPublicKeyPem(): Promise<{ publicKeyPem: string; privateKeyPem: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  return {
    publicKeyPem: encodePem(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey) as ArrayBuffer), "PUBLIC KEY"),
    privateKeyPem: encodePem(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey) as ArrayBuffer), "PRIVATE KEY"),
  };
}

describe("POST /v1/oma/egress/sign gateway leaf certificate signing (#590)", () => {
  async function signFixture(opts: {
    nowMs?: number;
    leaseExpiresAtMs?: number;
    decision?: "accepted" | "rejected" | "unavailable";
    omitCipher?: boolean;
    omitSealedCa?: boolean;
    maxPerAttempt?: number;
    maxPerSession?: number;
  } = {}) {
    const f = fixture();
    const nowMs = opts.nowMs ?? Date.UTC(2026, 11, 21, 12, 0, 0);
    const cipher = testAesGcmCipher();
    const ca = await generateEgressCa({ nowMs });
    const sealedEgressCa = opts.omitSealedCa ? null : await sealEgressCa(ca, cipher);
    const logs: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const relay = createCredentialEgressRelay({
      ...f.ports,
      ...(opts.omitCipher ? {} : { egressCaCipher: cipher }),
      signRateLimit: createEgressSignRateLimiter({
        maxPerAttempt: opts.maxPerAttempt ?? 60,
        maxPerSession: opts.maxPerSession ?? 120,
      }),
      now: () => nowMs,
      log: { warn: (fields, message) => { logs.push({ fields, message }); } },
      authenticate: async (authorization) => {
        if (authorization !== "Basic valid-token") return { type: "rejected" };
        if (opts.decision === "rejected") return { type: "rejected" };
        if (opts.decision === "unavailable") return { type: "unavailable", error: new Error("db down") };
        return {
          type: "accepted",
          scope,
          attempt: {
            executionId: "exe_1",
            attemptId: "att_1",
            generation: 1,
            leaseExpiresAtMs: opts.leaseExpiresAtMs ?? nowMs + 30 * 60 * 1_000,
            sealedEgressCa,
          },
        };
      },
    });
    const sign = (body: unknown, authorization = "Basic valid-token") =>
      relay.handle("sign", new Request("https://control.example/v1/oma/egress/sign", {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }));
    return { ...f, relay, ca, cipher, logs, sign, nowMs };
  }

  it("signs an X.509 leaf for an inject=true host: 1 DNS SAN, serverAuth EKU, CA=false, verified by attempt CA, bounded by lease", async () => {
    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const leaseExpiresAtMs = nowMs + 20 * 60 * 1_000;
    const f = await signFixture({ nowMs, leaseExpiresAtMs });
    const leafKeys = await generateLeafPublicKeyPem();

    const response = await f.sign({ hostname: "UPSTREAM.EXAMPLE", publicKey: leafKeys.publicKeyPem });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const payload = await response.json() as { cert: string; expires_at: string };
    expect(payload.expires_at).toBe(new Date(leaseExpiresAtMs).toISOString());

    const x509Leaf = new X509Certificate(payload.cert);
    const x509Ca = new X509Certificate(f.ca.certPem);
    expect(x509Ca.ca).toBe(true);
    // BasicConstraints pathLenConstraint=0 (SEQUENCE { BOOLEAN TRUE, INTEGER 0 } -> 30 06 01 01 ff 02 01 00)
    expect(Buffer.from(x509Ca.raw).includes(Buffer.from("30060101ff020100", "hex"))).toBe(true);
    expect(x509Leaf.verify(x509Ca.publicKey)).toBe(true);
    expect(x509Leaf.ca).toBe(false);
    expect(x509Leaf.subjectAltName).toBe("DNS:upstream.example");
    expect(x509Leaf.checkHost("upstream.example")).toBe("upstream.example");
    expect(x509Leaf.checkHost("evil.example")).toBeUndefined();
    expect(x509Leaf.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
    expect(Date.parse(x509Leaf.validTo)).toBe(leaseExpiresAtMs);
    expect(f.sent).toHaveLength(0);
    // Ensure zero secrets appear in logs or response.
    const serialized = JSON.stringify({ logs: f.logs, payload });
    expect(serialized).not.toContain(f.ca.keyPem);
    expect(serialized).not.toContain(leafKeys.privateKeyPem);
    expect(serialized).not.toContain("valid-token");
  });

  it("caps leaf certificate validity at 1 hour even when the lease is much longer", async () => {
    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const f = await signFixture({ nowMs, leaseExpiresAtMs: nowMs + 48 * 60 * 60 * 1_000 });
    const { publicKeyPem } = await generateLeafPublicKeyPem();
    const response = await f.sign({ hostname: "upstream.example", publicKey: publicKeyPem });
    expect(response.status).toBe(200);
    const { cert, expires_at } = await response.json() as { cert: string; expires_at: string };
    expect(expires_at).toBe(new Date(nowMs + 60 * 60 * 1_000).toISOString());
    expect(Date.parse(new X509Certificate(cert).validTo)).toBe(nowMs + 60 * 60 * 1_000);
  });

  it("rejects auth failures (401), unavailable store (503), expired lease (401), and missing CA/cipher", async () => {
    const { publicKeyPem } = await generateLeafPublicKeyPem();
    const okBody = { hostname: "upstream.example", publicKey: publicKeyPem };

    const authBad = await signFixture();
    await expectDenied(await authBad.sign(okBody, "Basic wrong"), 401);
    await expectDenied(await authBad.sign(okBody, ""), 401);

    const fenceLost = await signFixture({ decision: "rejected" });
    await expectDenied(await fenceLost.sign(okBody), 401);

    const storeDown = await signFixture({ decision: "unavailable" });
    expect((await storeDown.sign(okBody)).status).toBe(503);

    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const expired = await signFixture({ nowMs, leaseExpiresAtMs: nowMs });
    await expectDenied(await expired.sign(okBody), 401);

    const noCipher = await signFixture({ omitCipher: true });
    expect((await noCipher.sign(okBody)).status).toBe(503);

    const noCa = await signFixture({ omitSealedCa: true });
    await expectDenied(await noCa.sign(okBody), 403);
  });

  it("rejects inject=false hosts with 403 and invalid hostnames / public keys / bodies with 400", async () => {
    const f = await signFixture();
    const { publicKeyPem } = await generateLeafPublicKeyPem();

    // Non-credential host -> 403 (calls resolve first)
    await expectDenied(await f.sign({ hostname: "public.example", publicKey: publicKeyPem }), 403);
    expect(f.lookups).toEqual([{ scope, hostname: "public.example" }]);

    // Invalid hostnames -> 400 (before any Vault lookup)
    f.lookups.length = 0;
    for (const hostname of ["", "*.upstream.example", "127.0.0.1", "[::1]", "::1", "upstream.example:443", "https://upstream.example", "upstream.example\nCN=evil", "upstream.example,DNS:evil"]) {
      await expectDenied(await f.sign({ hostname, publicKey: publicKeyPem }), 400);
    }
    expect(f.lookups).toHaveLength(0);

    // Invalid public keys & malformed bodies -> 400
    await expectDenied(await f.sign({ hostname: "upstream.example", publicKey: "not-a-key" }), 400);
    await expectDenied(await f.sign("not json"), 400);
    await expectDenied(await f.sign(["upstream.example"]), 400);
    await expectDenied(await f.sign("x".repeat(9_000)), 400);
  });

  it("enforces per-attempt and per-session rate limits and returns 429 with retry-after", async () => {
    const f = await signFixture({ maxPerAttempt: 2, maxPerSession: 5 });
    const { publicKeyPem } = await generateLeafPublicKeyPem();
    const body = { hostname: "upstream.example", publicKey: publicKeyPem };

    expect((await f.sign(body)).status).toBe(200);
    expect((await f.sign(body)).status).toBe(200);
    const limited = await f.sign(body);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(f.logs).toContainEqual(expect.objectContaining({
      fields: expect.objectContaining({ op: "credential_egress.sign_rate_limited", session_id: "session" }),
    }));
    expect(JSON.stringify(f.logs)).not.toContain(f.ca.keyPem);
    expect(JSON.stringify(f.logs)).not.toContain("valid-token");
  });
});

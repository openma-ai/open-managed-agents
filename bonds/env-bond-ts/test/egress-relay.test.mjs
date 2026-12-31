import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import tls from "node:tls";

import { startSandboxEgressRelay } from "../src/index.mjs";

// Pure zero-dep Node `node:crypto` RFC-5280 X.509 v3 DER helper (works identically on macOS LibreSSL & Linux OpenSSL 3)
function derTlv(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  let lenBytes;
  if (buf.length < 0x80) lenBytes = Buffer.from([buf.length]);
  else if (buf.length <= 0xff) lenBytes = Buffer.from([0x81, buf.length]);
  else lenBytes = Buffer.from([0x82, buf.length >> 8, buf.length & 0xff]);
  return Buffer.concat([Buffer.from([tag]), lenBytes, buf]);
}
const derSeq = (items) => derTlv(0x30, Buffer.concat(items));
const derSet = (items) => derTlv(0x31, Buffer.concat(items));
const derOid = (bytes) => derTlv(0x06, Buffer.from(bytes));
const derBool = (v) => derTlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const derInt = (bytes) => {
  let b = Buffer.from(bytes);
  if ((b[0] & 0x80) !== 0) b = Buffer.concat([Buffer.from([0x00]), b]);
  return derTlv(0x02, b);
};
const derBitStr = (unused, bytes) => derTlv(0x03, Buffer.concat([Buffer.from([unused]), Buffer.from(bytes)]));
const derOctet = (bytes) => derTlv(0x04, Buffer.from(bytes));
const derUtc = (date) => {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mi = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return derTlv(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
};
const derCn = (cn) =>
  derSeq([derSet([derSeq([derOid([0x55, 0x04, 0x03]), derTlv(0x0c, Buffer.from(cn, "utf8"))])])]);
const derExt = (oid, critical, val) =>
  derSeq(critical ? [derOid(oid), derBool(true), derOctet(val)] : [derOid(oid), derOctet(val)]);
const ecdsaSha256Alg = () => derSeq([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])]);

function toPem(der) {
  const b64 = der.toString("base64");
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

function spkiPemToDer(pem) {
  const b64 = String(pem)
    .split(/\r?\n/)
    .filter((l) => !l.startsWith("-----"))
    .join("");
  return Buffer.from(b64, "base64");
}

function createInMemoryTestCa() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const caSpkiDer = publicKey.export({ type: "spki", format: "der" });
  const caSki = createHash("sha256").update(caSpkiDer).digest().subarray(0, 20);
  const caCn = "OpenMA Relay Test CA";
  const now = new Date(Date.now() - 60_000);
  const exp = new Date(Date.now() + 86_400_000);
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;

  const caExts = derTlv(
    0xa3,
    derSeq([
      derExt([0x55, 0x1d, 0x13], true, derSeq([derBool(true), derInt([0])])),
      derExt([0x55, 0x1d, 0x0f], true, derBitStr(1, [0x06])),
      derExt([0x55, 0x1d, 0x0e], false, derOctet(caSki)),
    ]),
  );
  const caTbs = derSeq([
    derTlv(0xa0, derInt([2])),
    derInt(serial),
    ecdsaSha256Alg(),
    derCn(caCn),
    derSeq([derUtc(now), derUtc(exp)]),
    derCn(caCn),
    caSpkiDer,
    caExts,
  ]);
  const caSig = cryptoSign("sha256", caTbs, privateKey);
  const caCertPem = toPem(derSeq([caTbs, ecdsaSha256Alg(), derBitStr(0, caSig)]));

  return {
    caCertPem,
    signLeaf(host, leafSpkiPem) {
      const leafSpkiDer = spkiPemToDer(leafSpkiPem);
      const leafSerial = randomBytes(16);
      leafSerial[0] = (leafSerial[0] & 0x7f) | 0x01;
      const leafExts = derTlv(
        0xa3,
        derSeq([
          derExt([0x55, 0x1d, 0x13], true, derSeq([])),
          derExt([0x55, 0x1d, 0x0f], true, derBitStr(7, [0x80])),
          derExt([0x55, 0x1d, 0x25], false, derSeq([derOid([0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01])])),
          derExt([0x55, 0x1d, 0x11], false, derSeq([derTlv(0x82, Buffer.from(host, "ascii"))])),
          derExt([0x55, 0x1d, 0x23], false, derSeq([derTlv(0x80, caSki)])),
        ]),
      );
      const leafTbs = derSeq([
        derTlv(0xa0, derInt([2])),
        derInt(leafSerial),
        ecdsaSha256Alg(),
        derCn(caCn),
        derSeq([derUtc(now), derUtc(exp)]),
        derCn(host),
        leafSpkiDer,
        leafExts,
      ]);
      const leafSig = cryptoSign("sha256", leafTbs, privateKey);
      return toPem(derSeq([leafTbs, ecdsaSha256Alg(), derBitStr(0, leafSig)]));
    },
  };
}

async function createMockControlPlane() {
  const ca = createInMemoryTestCa();
  let revoked = false;
  const seenSpkiPems = [];
  const forwardedRequests = [];

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (revoked) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "fence_settled", message: "revoked" } }));
      return;
    }

    if (req.url === "/v1/oma/egress/resolve") {
      if (body.host === "inject.example.test") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ allow: true, inject: true, host: body.host, matched_class: "allowed_host" }));
      } else if (body.host === "passthrough.example.test") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ allow: true, inject: false, host: body.host, matched_class: "allowed_host" }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ allow: false, inject: false, host: body.host, matched_class: "host_not_allowed", reason: "blocked" }));
      }
      return;
    }

    if (req.url === "/v1/oma/egress/sign") {
      seenSpkiPems.push(body.spki_pem);
      assert.ok(String(body.spki_pem).includes("BEGIN PUBLIC KEY"));
      assert.ok(!String(body.spki_pem).includes("PRIVATE KEY"));
      const certPem = ca.signLeaf(body.host, body.spki_pem);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          cert_pem: certPem,
          ca_cert_pem: ca.caCertPem,
          host: body.host,
          expires_at_ms: Date.now() + 3_600_000,
        }),
      );
      return;
    }

    if (req.url === "/v1/oma/egress/forward") {
      forwardedRequests.push(body);
      const replyBody = Buffer.from(JSON.stringify({ forwarded: true, url: body.url, method: body.method }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: 200,
          headers: [
            ["content-type", "application/json"],
            ["x-gateway-scrubbed", "true"],
          ],
          body_base64: replyBody.toString("base64"),
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    caCertPem: ca.caCertPem,
    seenSpkiPems,
    forwardedRequests,
    revoke() {
      revoked = true;
    },
    async close() {
      await new Promise((r) => server.close(() => r()));
    },
  };
}

function sendConnect(proxyHost, proxyPort, authority) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, proxyHost, () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    sock.on("data", function onHdr(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      sock.off("data", onHdr);
      const header = buf.slice(0, idx).toString("utf8");
      const status = Number.parseInt(header.split(" ")[1] || "0", 10);
      const remainder = buf.slice(idx + 4);
      resolve({ status, header, sock, remainder });
    });
    sock.on("error", reject);
  });
}

test("startSandboxEgressRelay enforces selective MITM, zero-MITM passthrough, port allowlist, leaf cache, and 401 revocation", async () => {
  const cp = await createMockControlPlane();
  const rawEcho = net.createServer((sock) => {
    sock.once("data", (buf) => {
      sock.end(Buffer.concat([Buffer.from("DIRECT:"), buf]));
    });
  });
  await new Promise((r) => rawEcho.listen(0, "127.0.0.1", r));
  const rawEchoPort = rawEcho.address().port;

  let revokedCallbackFired = false;
  const relay = await startSandboxEgressRelay({
    gatewayBaseUrl: cp.baseUrl,
    sessionId: "sess_relay_1",
    sandboxToken: "oma_sbx_testtoken_placeholder",
    caCertPem: cp.caCertPem,
    connectHostOverride: () => ({ host: "127.0.0.1", port: rawEchoPort }),
    onFenceRevoked: () => {
      revokedCallbackFired = true;
    },
  });

  try {
    // 1. sandboxEnvVars exposes ONLY public CA cert path, NEVER any private key!
    const env = relay.sandboxEnvVars();
    assert.equal(env.HTTPS_PROXY, relay.proxyUrl);
    assert.equal(env.SSL_CERT_FILE, relay.caFilePath);
    assert.equal(env.NODE_EXTRA_CA_CERTS, relay.caFilePath);
    const caDisk = readFileSync(relay.caFilePath, "utf8");
    assert.ok(caDisk.includes("BEGIN CERTIFICATE"));
    assert.ok(!caDisk.includes("PRIVATE KEY"));

    // 2. Disallowed CONNECT port (:22) fails closed 403 before calling /resolve
    const badPort = await sendConnect(relay.host, relay.port, "inject.example.test:22");
    assert.equal(badPort.status, 403);
    badPort.sock.destroy();
    assert.equal(relay.stats.resolveCalls, 0);

    // 3. Denied host fails closed 403 without calling /sign
    const denied = await sendConnect(relay.host, relay.port, "evil.example.test:443");
    assert.equal(denied.status, 403);
    denied.sock.destroy();
    assert.equal(relay.stats.signCalls, 0);

    // 4. Non-inject host -> ZERO-MITM direct TCP passthrough (signCalls stays 0!)
    const pass = await sendConnect(relay.host, relay.port, "passthrough.example.test:443");
    assert.equal(pass.status, 200);
    const directReply = await new Promise((resolve, reject) => {
      const chunks = pass.remainder.length > 0 ? [pass.remainder] : [];
      pass.sock.on("data", (c) => chunks.push(c));
      pass.sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      pass.sock.on("error", reject);
      pass.sock.write("PING_RAW");
    });
    assert.equal(directReply, "DIRECT:PING_RAW");
    assert.equal(relay.stats.signCalls, 0);
    assert.equal(relay.stats.directPassthroughs, 1);

    // 5. Inject host -> selective MITM with real TLS termination & HTTP forwarding through `/v1/oma/egress/forward`
    const mitm = await sendConnect(relay.host, relay.port, "inject.example.test:443");
    assert.equal(mitm.status, 200);
    const mitmResp = await new Promise((resolve, reject) => {
      const tlsSock = tls.connect(
        {
          socket: mitm.sock,
          servername: "inject.example.test",
          ca: cp.caCertPem,
          rejectUnauthorized: true,
        },
        () => {
          assert.equal(tlsSock.authorized, true);
          tlsSock.write(
            "POST /v1/items HTTP/1.1\r\nHost: inject.example.test\r\nAuthorization: Bearer oma_vault_dummy\r\nContent-Length: 11\r\nConnection: close\r\n\r\nhello-world",
          );
        },
      );
      const chunks = [];
      tlsSock.on("data", (c) => chunks.push(c));
      tlsSock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      tlsSock.on("error", reject);
    });
    assert.ok(mitmResp.includes("HTTP/1.1 200 OK"), mitmResp);
    assert.ok(mitmResp.includes("x-gateway-scrubbed: true"), mitmResp);
    assert.ok(mitmResp.includes("https://inject.example.test/v1/items"), mitmResp);
    assert.equal(relay.stats.signCalls, 1);
    assert.equal(relay.stats.mitmConnections, 1);
    assert.equal(cp.forwardedRequests.length, 1);
    assert.equal(cp.forwardedRequests[0].url, "https://inject.example.test/v1/items");

    // 6. Second CONNECT to same inject host hits leaf cache (`signCalls` stays 1, `leafCacheHits === 1`)
    const mitm2 = await sendConnect(relay.host, relay.port, "inject.example.test:443");
    assert.equal(mitm2.status, 200);
    mitm2.sock.destroy();
    assert.equal(relay.stats.signCalls, 1);
    assert.equal(relay.stats.leafCacheHits, 1);

    // 7. Control Plane 401 revokes fence immediately & shuts down relay fail-closed!
    cp.revoke();
    const afterRevoke = await sendConnect(relay.host, relay.port, "inject.example.test:443");
    assert.equal(afterRevoke.status, 401);
    afterRevoke.sock.destroy();
    assert.equal(relay.stats.fenceRevoked, true);
    assert.equal(revokedCallbackFired, true);
  } finally {
    await relay.close();
    rawEcho.close();
    await cp.close();
  }
});

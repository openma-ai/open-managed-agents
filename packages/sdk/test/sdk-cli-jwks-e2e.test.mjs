#!/usr/bin/env node
/**
 * Open Managed Agents v2 — OIDC JWKS (RS256 & ES256 + Key Rotation), SDK (`@open-managed-agents/sdk`),
 * `oma` CLI, and Multi-Dialect (`postgres`/`mysql`) Migration Emitter End-to-End Verification.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { verifyJwksJwt } from "../../../deploy/cloudflare/src/kernel-app.mjs";
import { OpenMAClient, OpenMAError } from "../src/index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const OMA_CLI = resolve(REPO_ROOT, "packages/cli/src/oma.mjs");

function getFreePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.unref();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      s.close(() => res(addr.port));
    });
  });
}

async function waitForHttpOk(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function resolveOpenmaHostBinary() {
  let targetDir = join(REPO_ROOT, "target");
  try {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }),
    );
    if (meta.target_directory) targetDir = meta.target_directory;
  } catch {
    // ignore
  }
  for (const profile of ["release", "debug"]) {
    const p = join(targetDir, profile, "openma-host");
    if (existsSync(p)) return p;
  }
  return null;
}

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

function signAsymmetricJwt({ alg, kid, privateKey, claims }) {
  const header = b64url(JSON.stringify({ alg, typ: "JWT", kid }));
  const payload = b64url(JSON.stringify(claims));
  const input = `${header}.${payload}`;
  let sig;
  if (alg === "RS256") {
    sig = crypto.sign("sha256", Buffer.from(input), privateKey);
  } else if (alg === "ES256") {
    // IEEE P1363 raw 64-byte R || S required by RFC 7515 ES256!
    sig = crypto.sign("sha256", Buffer.from(input), {
      key: privateKey,
      dsaEncoding: "ieee-p1363",
    });
  } else {
    throw new Error(`unsupported alg ${alg}`);
  }
  return `${input}.${b64url(sig)}`;
}

async function main() {
  // 1. Generate REAL RSA-2048 (RS256) and ECDSA P-256 (ES256) keypairs + rotation keypair!
  const rsa1 = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const ec1 = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecRotated = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });

  const jwkRsa1 = { ...rsa1.publicKey.export({ format: "jwk" }), kid: "rsa-k1", use: "sig", alg: "RS256" };
  const jwkEc1 = { ...ec1.publicKey.export({ format: "jwk" }), kid: "ec-k1", use: "sig", alg: "ES256" };
  const jwkEc2 = { ...ecRotated.publicKey.export({ format: "jwk" }), kid: "ec-k2", use: "sig", alg: "ES256" };

  let activeKeys = [jwkRsa1, jwkEc1];
  let jwksFetches = 0;

  const jwksSrv = http.createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      jwksFetches += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: activeKeys }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => jwksSrv.listen(0, "127.0.0.1", r));
  const jwksUrl = `http://127.0.0.1:${jwksSrv.address().port}/.well-known/jwks.json`;

  const nowSec = Math.floor(Date.now() / 1000);
  const rs256Jwt = signAsymmetricJwt({
    alg: "RS256",
    kid: "rsa-k1",
    privateKey: rsa1.privateKey,
    claims: {
      sub: "oidc_rsa_operator",
      iss: "https://idp.openma.test",
      aud: "openma-api",
      org_id: "ws_oidc_rs256",
      exp: nowSec + 300,
    },
  });
  const es256Jwt = signAsymmetricJwt({
    alg: "ES256",
    kid: "ec-k1",
    privateKey: ec1.privateKey,
    claims: {
      sub: "oidc_ec_operator",
      iss: "https://idp.openma.test",
      aud: "openma-api",
      org_id: "ws_oidc_es256",
      exp: nowSec + 300,
    },
  });
  const tamperedJwt = `${rs256Jwt.slice(0, -4)}AAAA`;

  // 2. Verify Cloud Shell WebCrypto `verifyJwksJwt` (RS256, ES256, tamper reject, AND live key rotation!)
  const cloudEnv = {
    OPENMA_AUTH_JWKS_URL: jwksUrl,
    OPENMA_AUTH_JWT_ISSUER: "https://idp.openma.test",
    OPENMA_AUTH_JWT_AUDIENCE: "openma-api",
  };
  const pRsaCloud = await verifyJwksJwt(rs256Jwt, cloudEnv);
  assert.equal(pRsaCloud?.subjectId, "oidc_rsa_operator");
  assert.equal(pRsaCloud?.workspaceId, "ws_oidc_rs256");
  assert.equal(pRsaCloud?.authKind, "oidc_jwks_rs256");

  const pEcCloud = await verifyJwksJwt(es256Jwt, cloudEnv);
  assert.equal(pEcCloud?.subjectId, "oidc_ec_operator");
  assert.equal(pEcCloud?.authKind, "oidc_jwks_es256");
  assert.equal(jwksFetches, 1, "Second verification must hit ILVM JWKS cache (no extra fetch)");

  assert.equal(await verifyJwksJwt(tamperedJwt, cloudEnv), null, "Tampered RS256 signature must fail");

  // Rotate JWKS to new key `ec-k2` -> unknown `kid` triggers single-flight ILVM cache refresh!
  activeKeys = [jwkRsa1, jwkEc1, jwkEc2];
  const rotatedJwt = signAsymmetricJwt({
    alg: "ES256",
    kid: "ec-k2",
    privateKey: ecRotated.privateKey,
    claims: {
      sub: "oidc_rotated_user",
      iss: "https://idp.openma.test",
      aud: "openma-api",
      org_id: "ws_rotated",
      exp: nowSec + 300,
    },
  });
  const pRotCloud = await verifyJwksJwt(rotatedJwt, cloudEnv);
  assert.equal(pRotCloud?.subjectId, "oidc_rotated_user");
  assert.equal(jwksFetches, 2, "Unknown kid must trigger single-flight JWKS rotation refresh");

  // 3. Boot LIVE Rust `openma-host` configured with `OPENMA_AUTH_JWKS_URL` and test RS256 + ES256 + SDK + CLI!
  const hostBin = resolveOpenmaHostBinary();
  assert.ok(hostBin, "openma-host binary must be built");
  const workdir = mkdtempSync(join(tmpdir(), "openma-sdk-cli-jwks-"));
  const hostPort = await getFreePort();
  let hostStderr = "";
  const hostProc = spawn(
    hostBin,
    [
      "--role",
      "api",
      "--bind",
      `127.0.0.1:${hostPort}`,
      "--db",
      `sqlite://${join(workdir, "v2.sqlite")}`,
      "--workdir",
      workdir,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        OPENMA_API_KEY: "oma_sdk_fallback",
        OPENMA_AUTH_JWKS_URL: jwksUrl,
        OPENMA_AUTH_JWT_ISSUER: "https://idp.openma.test",
        OPENMA_AUTH_JWT_AUDIENCE: "openma-api",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  hostProc.stderr.on("data", (d) => {
    hostStderr += String(d);
  });

  const baseUrl = `http://127.0.0.1:${hostPort}`;
  try {
    await waitForHttpOk(`${baseUrl}/healthz`, 20_000);

    // 3a. Rust RS256 & ES256 live verification via `@open-managed-agents/sdk`
    const rsaClient = new OpenMAClient({ baseUrl, bearerToken: rs256Jwt });
    const rsaWho = await rsaClient.auth.session();
    assert.equal(rsaWho.subject_id, "oidc_rsa_operator");
    assert.equal(rsaWho.workspace_id, "ws_oidc_rs256");

    const ecClient = new OpenMAClient({ baseUrl, bearerToken: es256Jwt });
    const ecWho = await ecClient.auth.session();
    assert.equal(ecWho.subject_id, "oidc_ec_operator");
    assert.equal(ecWho.workspace_id, "ws_oidc_es256");

    const badClient = new OpenMAClient({ baseUrl, bearerToken: tamperedJwt });
    await assert.rejects(
      () => badClient.auth.session(),
      (err) => err instanceof OpenMAError && err.status === 401,
    );

    // 3b. SDK full control-plane + live SSE async iterator + ATIF trajectory!
    const agt = await rsaClient.agents.create({
      name: "SDK OIDC Agent",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    });
    const sess = await rsaClient.sessions.create({ agent_id: agt.agent_id });
    await rsaClient.sessions.appendEvents(sess.session_id, {
      thread_id: "main",
      events: [{ type: "user.message", payload: { text: "hello via RS256 SDK" } }],
    });

    const ac = new AbortController();
    const sseFrames = [];
    for await (const frame of rsaClient.sessions.streamEvents(
      sess.session_id,
      { after_seq: 0 },
      ac.signal,
    )) {
      sseFrames.push(frame);
      if (sseFrames.length >= 1) {
        ac.abort();
        break;
      }
    }
    assert.ok(sseFrames.length >= 1, "SDK SSE async generator must yield live events");
    const atif = await rsaClient.sessions.trajectory(sess.session_id, "atif");
    assert.equal(atif.schema_version, "ATIF-v1.6");

    const runs = await rsaClient.evals.listRuns();
    assert.ok(Array.isArray(runs.data));

    // 3c. `oma` CLI live verification (auth whoami + agents list + Postgres/MySQL SQL migrator!)
    const cliWho = JSON.parse(
      execFileSync(process.execPath, [OMA_CLI, "auth", "whoami", "--url", baseUrl, "--token", rs256Jwt], {
        encoding: "utf8",
      }),
    );
    assert.equal(cliWho.subject_id, "oidc_rsa_operator");

    const cliAgents = JSON.parse(
      execFileSync(process.execPath, [OMA_CLI, "agents", "list", "--url", baseUrl, "--token", rs256Jwt], {
        encoding: "utf8",
      }),
    );
    assert.equal(cliAgents.data.length, 1);
    assert.equal(cliAgents.data[0].name, "SDK OIDC Agent");

    // 3d. `oma migrate --emit-sql ... --dialect postgres` & `--dialect mysql`
    const v1Sample = join(workdir, "v1-mini.sqlite");
    const v1Db = new DatabaseSync(v1Sample);
    v1Db.exec(`
      CREATE TABLE managed_agents (id TEXT PRIMARY KEY, workspace_id TEXT, version INTEGER, document TEXT, archived_at INTEGER, created_at INTEGER, updated_at INTEGER);
      INSERT INTO managed_agents VALUES ('agt_1', 'ws_1', 1, '{"name":"PG Migrated Agent","provider":"anthropic","model":"claude-sonnet-4-6"}', NULL, 1700000000000, 1700000000000);
    `);
    v1Db.close();

    const pgSqlPath = join(workdir, "v2-pg.sql");
    const mysqlSqlPath = join(workdir, "v2-mysql.sql");
    execFileSync(
      process.execPath,
      [OMA_CLI, "migrate", "--from", v1Sample, "--emit-sql", pgSqlPath, "--dialect", "postgres", "--json"],
      { encoding: "utf8" },
    );
    execFileSync(
      process.execPath,
      [OMA_CLI, "migrate", "--from", v1Sample, "--emit-sql", mysqlSqlPath, "--dialect", "mysql", "--json"],
      { encoding: "utf8" },
    );
    const pgSql = readFileSync(pgSqlPath, "utf8");
    const mysqlSql = readFileSync(mysqlSqlPath, "utf8");
    assert.ok(pgSql.includes("BEGIN;") && pgSql.includes("ON CONFLICT DO NOTHING;") && pgSql.includes("PG Migrated Agent"));
    assert.ok(mysqlSql.includes("START TRANSACTION;") && mysqlSql.includes("INSERT IGNORE INTO agents") && mysqlSql.includes("PG Migrated Agent"));

    console.log(
      `OK OIDC JWKS (RS256+ES256+rotation) + @open-managed-agents/sdk (SSE+ATIF) + oma CLI + PG/MySQL SQL migrator verified | rust_host=ok | cloud_webcrypto=ok | jwks_fetches=${jwksFetches}`,
    );
  } catch (err) {
    console.error("Host stderr:", hostStderr);
    throw err;
  } finally {
    if (hostProc.exitCode === null) {
      hostProc.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => hostProc.once("exit", r)),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }
    await new Promise((r) => jwksSrv.close(r));
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error("SDK/CLI/JWKS E2E FAILED:", err);
  process.exit(1);
});

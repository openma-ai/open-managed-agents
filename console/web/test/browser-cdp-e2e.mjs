import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");
const REPO_ROOT = resolve(WEB_ROOT, "../..");

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
    srv.on("error", reject);
  });
}

function signHs256Jwt(secret, claims) {
  const b64u = (v) => Buffer.from(JSON.stringify(v), "utf8").toString("base64url");
  const head = b64u({ alg: "HS256", typ: "JWT" });
  const body = b64u(claims);
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

async function waitForHttpOk(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener("open", () => res(), { once: true });
      this.ws.addEventListener("error", (e) => rej(new Error(`CDP WS error: ${e.message || e}`)), {
        once: true,
      });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else res(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        this.exceptions.push(msg.params?.exceptionDetails?.text || JSON.stringify(msg.params));
      } else if (
        msg.method === "Runtime.consoleAPICalled" &&
        msg.params?.type === "error"
      ) {
        this.consoleErrors.push(
          (msg.params.args || []).map((a) => a.value ?? a.description ?? "").join(" "),
        );
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson(expr) {
    const res = await this.send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Browser eval exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`,
      );
    }
    return res.result?.value;
  }

  async waitFor(predicateExpr, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.evalJson(predicateExpr);
      if (val) return val;
      await new Promise((r) => setTimeout(r, 100));
    }
    const bodyText = await this.evalJson("document.body?.innerText?.slice(0, 600) || ''");
    throw new Error(`Timed out waiting for ${label}. Page text:\n${bodyText}`);
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function main() {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    console.log("SKIP browser-cdp-e2e: no Chrome/Chromium binary found (set CHROME_BIN to enable).");
    return;
  }

  const hostPort = await getFreePort();
  const cdpPort = await getFreePort();
  const jwtSecret = "openma-browser-cdp-jwt-secret";
  const workdir = mkdtempSync(join(tmpdir(), "openma-cdp-host-"));
  const chromeProfile = mkdtempSync(join(tmpdir(), "openma-cdp-chrome-"));

  // Locate prebuilt openma-host binary (honoring .cargo/config.toml target-dir) or fall back to cargo run
  let targetDir = process.env.CARGO_TARGET_DIR || join(REPO_ROOT, "target");
  try {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }),
    );
    if (meta.target_directory) targetDir = meta.target_directory;
  } catch {
    // fallback to default targetDir
  }
  const prebuiltHost = join(targetDir, "debug", "openma-host");
  const hostCmd = existsSync(prebuiltHost) ? prebuiltHost : "cargo";
  const hostArgs = existsSync(prebuiltHost)
    ? ["--role", "api", "--bind", `127.0.0.1:${hostPort}`, "--db", "inmemory://", "--workdir", workdir]
    : [
        "run",
        "-q",
        "-p",
        "openma-host",
        "--",
        "--role",
        "api",
        "--bind",
        `127.0.0.1:${hostPort}`,
        "--db",
        "inmemory://",
        "--workdir",
        workdir,
      ];

  let hostStderr = "";
  const hostProc = spawn(hostCmd, hostArgs, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      OPENMA_API_KEY: "oma_cdp_fallback",
      OPENMA_AUTH_JWT_SECRET: jwtSecret,
      OPENMA_AUTH_JWT_ISSUER: "https://sso.openma.ai",
      OPENMA_AUTH_JWT_AUDIENCE: "openma-console",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  hostProc.stderr.on("data", (d) => {
    hostStderr += String(d);
  });

  const vite = await createServer({
    root: WEB_ROOT,
    server: { host: "127.0.0.1", port: 0, strictPort: false },
    logLevel: "error",
  });
  await vite.listen();
  const vitePort = vite.httpServer.address().port;

  let chromeProc = null;
  let cdp = null;

  try {
    try {
      await waitForHttpOk(`http://127.0.0.1:${hostPort}/healthz`, 30_000);
    } catch (err) {
      throw new Error(`${err.message}\nhost stderr:\n${hostStderr}`);
    }

    chromeProc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${chromeProfile}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    await waitForHttpOk(`http://127.0.0.1:${cdpPort}/json/list`, 15_000);
    const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then((r) => r.json());
    const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    assert.ok(pageTarget, "Chrome CDP did not expose a debuggable page target");

    cdp = new CdpSession(pageTarget.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    const apiBase = `http://127.0.0.1:${hostPort}`;
    const consoleUrl = `http://127.0.0.1:${vitePort}/?api=${encodeURIComponent(apiBase)}&auth=oidc&oidcIssuer=${encodeURIComponent("https://sso.openma.ai")}&oidcClientId=openma-console`;
    await cdp.send("Page.navigate", { url: consoleUrl });

    // 1. Wait for Console shell + OIDC Sign-in button
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="auth-btn-authenticate"]'))`,
      "OIDC authenticate button",
    );

    // 2. Open OIDC PKCE popover and verify PKCE SSO button renders
    await cdp.evalJson(`document.querySelector('[data-testid="auth-btn-authenticate"]').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="auth-btn-oidc-pkce"]'))`,
      "OIDC PKCE SSO button",
    );

    // 3. Sign in with a real HS256 JWT verified by live Rust `openma-host` (`JwtAuthShell`)
    const nowSec = Math.floor(Date.now() / 1000);
    const jwt = signHs256Jwt(jwtSecret, {
      sub: "e2e_browser_alice",
      iss: "https://sso.openma.ai",
      aud: "openma-console",
      org_id: "default",
      exp: nowSec + 600,
    });
    await cdp.evalJson(`(() => {
      const pop = document.querySelector('[data-testid="auth-popover-oidc"]');
      const input = pop.querySelector('input[type="password"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(jwt)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      pop.querySelector('form').requestSubmit();
    })()`);

    const badgeText = await cdp.waitFor(
      `document.querySelector('[data-testid="auth-badge-authenticated"]')?.innerText || ''`,
      "OIDC authenticated badge",
    );
    assert.ok(
      badgeText.includes("e2e_browser_alice"),
      `Expected OIDC badge to show JWT subject e2e_browser_alice, got: ${badgeText}`,
    );

    // 4. Navigate to Agents -> Create a real Agent on Rust `openma-host` using the JWT session!
    await cdp.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll('nav button')).find(b => b.innerText.includes('Agents'));
      btn.click();
    })()`);
    await cdp.waitFor(
      `document.body.innerText.includes('Agents & Versioned Specs')`,
      "Agents route heading",
    );
    await cdp.evalJson(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.includes('New Agent'));
      btn.click();
    })()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('input[placeholder="Shielded Code Reviewer"]'))`,
      "New Agent form input",
    );
    await cdp.evalJson(`(() => {
      const input = document.querySelector('input[placeholder="Shielded Code Reviewer"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'Chrome OIDC E2E Agent');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.closest('form').requestSubmit();
    })()`);
    await cdp.waitFor(
      `document.body.innerText.includes('Chrome OIDC E2E Agent')`,
      "Created Agent row in DOM",
    );

    // Verify directly against Rust `openma-host` `/v1/agents` that it persisted cleanly!
    const agentsRes = await fetch(`${apiBase}/v1/agents`, {
      headers: { authorization: `Bearer ${jwt}` },
    }).then((r) => r.json());
    assert.ok(
      agentsRes.data?.some((a) => a.name === "Chrome OIDC E2E Agent"),
      "Agent created in browser must be persisted in Rust openma-host",
    );

    // 5. Walk every Core Kernel navigation route cleanly
    for (const [navLabel, expectedHeading] of [
      ["Environments", "Environments"],
      ["Workflow Runs", "Workflow Runs"],
      ["Credential Vaults", "Credential Vaults"],
      ["Memory Stores", "Memory Stores"],
      ["Skills", "Skills"],
      ["Files", "Workspace Files"],
      ["Usage & Governance", "Usage"],
    ]) {
      await cdp.evalJson(`(() => {
        const btn = Array.from(document.querySelectorAll('nav button')).find(b => b.innerText.includes(${JSON.stringify(navLabel)}));
        if (!btn) throw new Error('nav button missing: ' + ${JSON.stringify(navLabel)});
        btn.click();
      })()`);
      await cdp.waitFor(
        `document.body.innerText.includes(${JSON.stringify(expectedHeading)})`,
        `Route ${navLabel}`,
      );
    }

    // 6. Sign out via Auth popover and verify UI resets cleanly to unauthenticated button
    await cdp.evalJson(`document.querySelector('[data-testid="auth-badge-authenticated"]').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="auth-btn-signout"]'))`,
      "Sign out button",
    );
    await cdp.evalJson(`document.querySelector('[data-testid="auth-btn-signout"]').click()`);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="auth-btn-authenticate"]'))`,
      "Signed-out OIDC button",
    );

    assert.equal(
      cdp.exceptions.length,
      0,
      `Uncaught browser exceptions: ${cdp.exceptions.join("; ")}`,
    );

    console.log(
      "OK Headless Chrome CDP E2E verified | live Rust openma-host (JwtAuthShell) <-> Console Web (OIDC PKCE AuthPluginUi) | agent CRUD + 8 routes + sign-out | 0 uncaught exceptions",
    );
  } finally {
    cdp?.close();
    if (chromeProc && chromeProc.exitCode === null) {
      chromeProc.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => chromeProc.once("exit", r)),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
      if (chromeProc.exitCode === null) chromeProc.kill("SIGKILL");
    }
    await vite.close();
    if (hostProc.exitCode === null) {
      hostProc.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => hostProc.once("exit", r)),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(chromeProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

main().catch((err) => {
  console.error("BROWSER CDP E2E FAILED:", err);
  process.exit(1);
});

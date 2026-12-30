import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const E2E_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)));
const ROOT = resolve(E2E_DIR, "../..");
const WEB_DIST = resolve(E2E_DIR, "../web/dist");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function resolveHostBinary() {
  const candidates = [];
  if (process.env.OPENMA_HOST_BIN) {
    candidates.push(resolve(process.env.OPENMA_HOST_BIN));
  }
  candidates.push(join(ROOT, "target/debug/openma-host"));
  candidates.push(join(ROOT, "target/release/openma-host"));
  try {
    const raw = execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const meta = JSON.parse(raw);
    if (meta?.target_directory) {
      candidates.push(join(meta.target_directory, "debug/openma-host"));
      candidates.push(join(meta.target_directory, "release/openma-host"));
    }
  } catch {
    // Ignore when cargo is unavailable (e.g. inside Playwright container using OPENMA_HOST_BIN)
  }
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  throw new Error(
    `openma-host binary not found (checked: ${candidates.join(", ")}). Build with 'cargo build -p openma-host' or set OPENMA_HOST_BIN.`,
  );
}

async function waitForHealth(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "no response";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/healthz`);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`openma-host did not become healthy at ${url}/healthz within ${timeoutMs}ms (${lastErr})`);
}

function startStaticWebServer(distDir, port) {
  if (!existsSync(join(distDir, "index.html"))) {
    throw new Error(
      `Console web build missing at ${distDir}/index.html. Run 'pnpm --dir console build' first.`,
    );
  }
  return new Promise((resolveSrv, reject) => {
    const server = createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rel = normalize(decodeURIComponent(reqUrl.pathname)).replace(/^(\.\.[/\\])+/, "");
      let filePath = join(distDir, rel === "/" ? "index.html" : rel);
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        filePath = join(distDir, "index.html");
      }
      try {
        const bytes = readFileSync(filePath);
        const contentType = MIME_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream";
        res.writeHead(200, { "content-type": contentType });
        res.end(bytes);
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(String(err));
      }
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => resolveSrv(server));
  });
}

export async function startConsoleE2EHarness() {
  const hostBin = resolveHostBinary();
  const [apiPort, webPort] = await Promise.all([getFreePort(), getFreePort()]);
  const scratchDir = mkdtempSync(join(tmpdir(), "openma-console-e2e-"));
  const dbPath = join(scratchDir, "console-e2e.sqlite");
  const workdir = join(scratchDir, "workdir");
  const apiKey = "oma_pw_e2e_key";
  const workspaceId = "default";

  const logs = [];
  const hostProc = spawn(
    hostBin,
    [
      "--role",
      "all",
      "--db",
      `sqlite://${dbPath}`,
      "--bind",
      `127.0.0.1:${apiPort}`,
      "--api-key",
      apiKey,
      "--workdir",
      workdir,
      "--provider",
      "local-demo",
      "--model",
      "local-demo-v2",
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        RUST_LOG: process.env.RUST_LOG || "warn",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  hostProc.stdout?.on("data", (chunk) => logs.push(chunk.toString("utf8")));
  hostProc.stderr?.on("data", (chunk) => logs.push(chunk.toString("utf8")));

  const apiBaseUrl = `http://127.0.0.1:${apiPort}`;
  const webBaseUrl = `http://127.0.0.1:${webPort}`;
  let webServer = null;

  try {
    await waitForHealth(apiBaseUrl);
    webServer = await startStaticWebServer(WEB_DIST, webPort);
  } catch (err) {
    hostProc.kill("SIGKILL");
    rmSync(scratchDir, { recursive: true, force: true });
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nHost logs:\n${logs.join("")}`);
  }

  return {
    apiBaseUrl,
    webBaseUrl,
    apiKey,
    workspaceId,
    consoleUrl(extraParams = {}) {
      const qs = new URLSearchParams({
        api: apiBaseUrl,
        apiKey,
        workspace: workspaceId,
        ...extraParams,
      });
      return `${webBaseUrl}/?${qs.toString()}`;
    },
    async stop() {
      if (webServer) {
        webServer.closeAllConnections?.();
        await new Promise((r) => webServer.close(r));
      }
      if (!hostProc.killed) {
        hostProc.kill("SIGTERM");
        await Promise.race([
          new Promise((r) => hostProc.once("exit", r)),
          new Promise((r) => setTimeout(r, 3_000)),
        ]);
        if (hostProc.exitCode === null) {
          hostProc.kill("SIGKILL");
        }
      }
      rmSync(scratchDir, { recursive: true, force: true });
    },
  };
}

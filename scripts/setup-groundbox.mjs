#!/usr/bin/env node

/**
 * Sign in with Groundbox and write the sandbox settings into .env.
 *
 * Opens Groundbox in the browser; after you approve, the Groundbox API key
 * comes back to this script on a loopback address (127.0.0.1) and is written
 * to .env together with SANDBOX_PROVIDER=groundbox and the SDK name, so
 * nothing is copied or pasted. The key is never printed.
 *
 * Usage:
 *   pnpm setup:groundbox              # sign in
 *   pnpm setup:groundbox --signup     # open the Groundbox sign-up page first
 *   pnpm setup:groundbox --env-file deploy/.env --no-open
 *
 * Environment:
 *   GROUNDBOX_API_URL          optional  API base (default https://api.groundbox.dev/v1);
 *                                        its origin is the OAuth issuer
 *   GROUNDBOX_OAUTH_CLIENT_ID  optional  OAuth client id (default: OpenMA's
 *                                        registered Groundbox app)
 *
 * The flow is OAuth 2.1 authorization code with PKCE (S256) for a public
 * client (no secret) and redirects to http://127.0.0.1:<random port>/callback,
 * so no hosted callback is needed. It uses OpenMA's registered Groundbox app;
 * when that client is unset or refused, it registers one with Dynamic Client
 * Registration instead.
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_API_URL = "https://api.groundbox.dev/v1";
export const SCOPES = "sandboxes:read sandboxes:write";
export const SDK_PACKAGE = "@groundbox/sdk";
/** OpenMA's registered Groundbox app (a public client id, not a secret). */
export const DEFAULT_CLIENT_ID = "gbc_5Ybd089kAopNHUxRkJFQVAN7";
const CLIENT_NAME = "OpenMA";
const CALLBACK_PATH = "/callback";
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;

const USAGE = "Usage: pnpm setup:groundbox [--signup] [--env-file <path>] [--no-open]";

export function parseSetupArgs(argv = [], env = {}) {
  const config = {
    envFile: ".env",
    signup: false,
    open: true,
    issuer: new URL(env.GROUNDBOX_API_URL?.trim() || DEFAULT_API_URL).origin,
    clientId: env.GROUNDBOX_OAUTH_CLIENT_ID?.trim() || DEFAULT_CLIENT_ID,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--signup") config.signup = true;
    else if (arg === "--no-open") config.open = false;
    else if (arg === "--env-file" && argv[index + 1]) config.envFile = argv[(index += 1)];
    else if (arg.startsWith("--env-file=") && arg.length > "--env-file=".length) {
      config.envFile = arg.slice("--env-file=".length);
    } else throw new Error(`Unknown argument ${arg}\n${USAGE}`);
  }
  return config;
}

export function createPkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function readJson(response, step) {
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  if (!response.ok) {
    const reason = body.error_description || body.error || `HTTP ${response.status}`;
    throw new Error(`Groundbox ${step} failed: ${reason}`);
  }
  return body;
}

export async function discover(issuer, fetchImpl = fetch) {
  const metadata = await readJson(
    await fetchImpl(`${issuer}/.well-known/oauth-authorization-server`),
    "OAuth discovery",
  );
  for (const field of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
    if (typeof metadata[field] !== "string") throw new Error(`Groundbox OAuth metadata has no ${field}`);
  }
  if (!metadata.code_challenge_methods_supported?.includes("S256")) {
    throw new Error("Groundbox OAuth server does not offer PKCE S256");
  }
  return metadata;
}

export async function registerClient(metadata, redirectUri, fetchImpl = fetch) {
  const body = await readJson(
    await fetchImpl(metadata.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: SCOPES,
      }),
    }),
    "client registration",
  );
  if (typeof body.client_id !== "string" || !body.client_id) {
    throw new Error("Groundbox client registration returned no client_id");
  }
  return body.client_id;
}

export function authorizeUrl(metadata, { clientId, redirectUri, challenge, state, signup }) {
  const url = new URL(metadata.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(signup ? { prompt: "create" } : {}),
  }).toString();
  return url.toString();
}

/**
 * Whether Groundbox accepts this client and redirect: a valid authorize
 * request redirects to the consent page, a refused one answers 4xx.
 */
export async function clientAccepted(url, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(url, { redirect: "manual" });
    await response.body?.cancel();
    return response.status >= 300 && response.status < 400;
  } catch {
    return false;
  }
}

const PAGE = (title, text) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;line-height:1.5">` +
  `<h1 style="font-size:1.25rem">${title}</h1><p>${text}</p></body>`;

/**
 * Listen on 127.0.0.1 (random port) for the authorization redirect.
 * Resolves `{ redirectUri, code: Promise<string>, close }`.
 */
export async function listenForCode({ state, timeoutMs = SIGN_IN_TIMEOUT_MS } = {}) {
  let settle;
  const code = new Promise((resolveCode, rejectCode) => {
    settle = { resolve: resolveCode, reject: rejectCode };
  });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404).end();
      return;
    }
    const send = (status, title, text) => {
      response.writeHead(status, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE(title, text));
    };
    if (url.searchParams.get("state") !== state) {
      send(400, "Sign-in not accepted", "This sign-in link does not belong to the running setup. Start it again.");
      return;
    }
    const error = url.searchParams.get("error");
    if (error) {
      send(400, "Sign-in cancelled", "No key was saved. You can close this tab.");
      settle.reject(new Error(error === "access_denied" ? "Sign-in was cancelled in Groundbox" : `Groundbox sign-in failed: ${error}`));
      return;
    }
    const value = url.searchParams.get("code");
    if (!value) {
      send(400, "Sign-in not accepted", "The redirect carried no authorization code. Start the setup again.");
      return;
    }
    send(200, "Signed in to Groundbox", "Return to the terminal: OpenMA is saving your key. You can close this tab.");
    settle.resolve(value);
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const timer = setTimeout(() => settle.reject(new Error("Timed out waiting for Groundbox sign-in")), timeoutMs);
  timer.unref?.();
  const close = () => {
    clearTimeout(timer);
    server.closeAllConnections?.();
    server.close();
  };
  code.catch(() => undefined);
  return { redirectUri: `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`, code, close };
}

export async function exchangeCode(metadata, { clientId, redirectUri, code, verifier }, fetchImpl = fetch) {
  const body = await readJson(
    await fetchImpl(metadata.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    }),
    "token exchange",
  );
  if (typeof body.access_token !== "string" || !body.access_token.startsWith("gbx_")) {
    throw new Error("Groundbox token exchange returned no gbx_ API key");
  }
  return body.access_token;
}

/**
 * Set keys in .env text: replace the first active assignment of each key
 * (commented examples stay), append the rest, keep every other line.
 * SANDBOX_PROVIDERS keeps the SDKs already listed.
 */
export function updateEnvText(text, apiKey) {
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const assignment = (key) => lines.findIndex((line) => new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(line));
  const valueOf = (index) => lines[index].slice(lines[index].indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");

  const providersIndex = assignment("SANDBOX_PROVIDERS");
  const providers = providersIndex === -1 ? [] : valueOf(providersIndex).split(/[\s,]+/).filter(Boolean);
  if (!providers.includes(SDK_PACKAGE)) providers.push(SDK_PACKAGE);

  const values = {
    SANDBOX_PROVIDER: "groundbox",
    SANDBOX_PROVIDERS: providers.join(","),
    GROUNDBOX_API_KEY: apiKey,
  };
  const appended = [];
  for (const [key, value] of Object.entries(values)) {
    const index = assignment(key);
    if (index === -1) appended.push(`${key}=${value}`);
    else lines[index] = `${key}=${value}`;
  }
  if (appended.length > 0) {
    if (lines.length > 0 && lines.at(-1).trim() !== "") lines.push("");
    lines.push("# Groundbox sandboxes (pnpm setup:groundbox)", ...appended);
  }
  return `${lines.join("\n")}\n`;
}

export async function writeEnvFile(path, apiKey) {
  let text = "";
  let created = false;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    created = true;
  }
  await writeFile(path, updateEnvText(text, apiKey), { mode: 0o600 });
  if (created) await chmod(path, 0o600);
  return { created };
}

export function openBrowser(url, platform = process.platform, spawnImpl = spawn) {
  const [command, args] =
    platform === "darwin" ? ["open", [url]]
    : platform === "win32" ? ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]]
    : ["xdg-open", [url]];
  try {
    const child = spawnImpl(command, args, { stdio: "ignore", detached: true });
    child.on?.("error", () => undefined);
    child.unref?.();
  } catch {
    // The URL is printed too; opening it is only a convenience.
  }
}

export async function signIn(config, { fetchImpl = fetch, open = openBrowser, log = console.log, timeoutMs } = {}) {
  const metadata = await discover(config.issuer, fetchImpl);
  const state = randomBytes(16).toString("base64url");
  const pkce = createPkce();
  const listener = await listenForCode({ state, timeoutMs });
  try {
    const request = (clientId) => authorizeUrl(metadata, {
      clientId,
      redirectUri: listener.redirectUri,
      challenge: pkce.challenge,
      state,
      signup: config.signup,
    });
    let clientId = config.clientId;
    if (!clientId || !(await clientAccepted(request(clientId), fetchImpl))) {
      clientId = await registerClient(metadata, listener.redirectUri, fetchImpl);
    }
    const url = request(clientId);
    log(`Opening Groundbox to ${config.signup ? "create an account" : "sign in"}. If no browser opens, visit:\n\n  ${url}\n`);
    if (config.open) open(url);
    const code = await listener.code;
    return await exchangeCode(
      metadata,
      { clientId, redirectUri: listener.redirectUri, code, verifier: pkce.verifier },
      fetchImpl,
    );
  } finally {
    listener.close();
  }
}

async function main() {
  const config = parseSetupArgs(process.argv.slice(2), process.env);
  const apiKey = await signIn(config);
  const path = resolve(config.envFile);
  const { created } = await writeEnvFile(path, apiKey);
  console.log(
    `${created ? "Created" : "Updated"} ${config.envFile}: SANDBOX_PROVIDER=groundbox, ` +
      `SANDBOX_PROVIDERS includes ${SDK_PACKAGE}, GROUNDBOX_API_KEY saved (not shown).\n` +
      "Docker: run `docker compose build` so the image includes the SDK, then restart. " +
      `Native: run \`pnpm add -w ${SDK_PACKAGE}\` once, then restart the server.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

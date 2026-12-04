import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_API_URL,
  DEFAULT_CLIENT_ID,
  SCOPES,
  clientAccepted,
  authorizeUrl,
  createPkce,
  discover,
  exchangeCode,
  listenForCode,
  openBrowser,
  parseSetupArgs,
  registerClient,
  signIn,
  updateEnvText,
  writeEnvFile,
} from "./setup-groundbox.mjs";

const KEY = "gbx_test_secret_value";

/** Minimal Groundbox OAuth server: discovery, DCR, consent (auto-approve) and token. */
async function fakeGroundbox({ approve = true, tokenStatus = 200, token = KEY, metadataPatch = {}, knownClients = [] } = {}) {
  const seen = { registrations: [], tokens: [], preflights: [] };
  const clients = new Set(knownClients);
  const issued = new Map();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture");
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const json = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        code_challenge_methods_supported: ["S256"],
        ...metadataPatch,
      });
    }
    if (url.pathname === "/oauth/register" && request.method === "POST") {
      const body = JSON.parse(raw);
      seen.registrations.push(body);
      clients.add("client_dcr_1");
      return json(201, { client_id: "client_dcr_1", ...body });
    }
    if (url.pathname === "/oauth/authorize") {
      seen.preflights.push(url.searchParams.get("client_id"));
      if (!clients.has(url.searchParams.get("client_id"))) return json(400, { error: "invalid_client" });
      response.writeHead(302, { location: "https://app.example.test/oauth/consent?request=r" });
      return response.end();
    }
    if (url.pathname === "/oauth/token" && request.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(raw));
      seen.tokens.push(form);
      const grant = issued.get(form.code);
      const challenge = createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
      if (tokenStatus !== 200) return json(tokenStatus, { error: "invalid_grant", error_description: "code expired" });
      if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.redirect_uri) {
        return json(400, { error: "invalid_grant" });
      }
      return json(200, { access_token: token, token_type: "Bearer", scope: SCOPES });
    }
    response.writeHead(404).end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;

  /** What the browser does: the consent page redirects back to the loopback URI. */
  const browser = (authorize) => (seen.done = visit(authorize).catch((error) => (seen.browserError = error)));
  const visit = async (authorize) => {
    const url = new URL(authorize);
    seen.authorize = url;
    const redirect = new URL(url.searchParams.get("redirect_uri"));
    redirect.searchParams.set("state", url.searchParams.get("state"));
    if (approve) {
      const code = `code_${issued.size + 1}`;
      issued.set(code, {
        challenge: url.searchParams.get("code_challenge"),
        redirectUri: url.searchParams.get("redirect_uri"),
      });
      redirect.searchParams.set("code", code);
    } else {
      redirect.searchParams.set("error", "access_denied");
    }
    seen.callback = await fetch(redirect);
    seen.callbackBody = await seen.callback.text();
  };
  return { origin, seen, browser, close: () => new Promise((done) => server.close(done)) };
}

test("parses flags and derives the issuer from GROUNDBOX_API_URL", () => {
  assert.deepEqual(parseSetupArgs([], {}), {
    envFile: ".env",
    signup: false,
    open: true,
    issuer: new URL(DEFAULT_API_URL).origin,
    clientId: DEFAULT_CLIENT_ID,
  });
  assert.deepEqual(
    parseSetupArgs(["--signup", "--no-open", "--env-file", "deploy/.env"], {
      GROUNDBOX_API_URL: "https://staging.example.test/v1",
    }),
    { envFile: "deploy/.env", signup: true, open: false, issuer: "https://staging.example.test", clientId: DEFAULT_CLIENT_ID },
  );
  assert.equal(parseSetupArgs(["--env-file=x.env"]).envFile, "x.env");
  assert.equal(parseSetupArgs([], { GROUNDBOX_OAUTH_CLIENT_ID: " gbc_custom " }).clientId, "gbc_custom");
  assert.throws(() => parseSetupArgs(["--env-file"]), /Unknown argument --env-file/);
  assert.throws(() => parseSetupArgs(["--key", "gbx_x"]), /Unknown argument --key\nUsage/);
});

test("PKCE verifier hashes to the S256 challenge", () => {
  const { verifier, challenge } = createPkce();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
  assert.notEqual(createPkce().verifier, verifier);
});

test("signs in end to end: DCR, PKCE, loopback redirect and token exchange", async () => {
  const groundbox = await fakeGroundbox();
  const logs = [];
  try {
    const key = await signIn(
      { issuer: groundbox.origin, signup: true, open: true },
      { open: groundbox.browser, log: (line) => logs.push(line) },
    );
    assert.equal(key, KEY);
    await groundbox.seen.done;
    const [registration] = groundbox.seen.registrations;
    assert.equal(registration.client_name, "OpenMA");
    assert.equal(registration.token_endpoint_auth_method, "none");
    assert.match(registration.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const authorize = groundbox.seen.authorize;
    assert.equal(authorize.searchParams.get("client_id"), "client_dcr_1");
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorize.searchParams.get("scope"), SCOPES);
    assert.equal(authorize.searchParams.get("prompt"), "create");
    assert.equal(authorize.searchParams.get("redirect_uri"), registration.redirect_uris[0]);
    assert.equal(groundbox.seen.callback.status, 200);
    assert.match(groundbox.seen.callbackBody, /Signed in to Groundbox/);
    assert.equal(groundbox.seen.tokens[0].client_id, "client_dcr_1");
    assert.ok(logs.join("\n").includes(authorize.toString()));
    assert.ok(!logs.join("\n").includes(KEY), "the key is never logged");
  } finally {
    await groundbox.close();
  }
});

test("uses the registered client when Groundbox accepts it, and falls back to DCR when it refuses", async () => {
  const accepted = await fakeGroundbox({ knownClients: ["gbc_openma"] });
  try {
    const key = await signIn(
      { issuer: accepted.origin, clientId: "gbc_openma", open: true },
      { open: accepted.browser, log: () => undefined },
    );
    assert.equal(key, KEY);
    await accepted.seen.done;
    assert.deepEqual(accepted.seen.registrations, []);
    assert.deepEqual(accepted.seen.preflights, ["gbc_openma"]);
    assert.equal(accepted.seen.tokens[0].client_id, "gbc_openma");
  } finally {
    await accepted.close();
  }
  const refused = await fakeGroundbox();
  try {
    await signIn(
      { issuer: refused.origin, clientId: "gbc_revoked", open: true },
      { open: refused.browser, log: () => undefined },
    );
    await refused.seen.done;
    assert.equal(refused.seen.registrations.length, 1);
    assert.equal(refused.seen.tokens[0].client_id, "client_dcr_1");
  } finally {
    await refused.close();
  }
  assert.equal(await clientAccepted("http://fixture", async () => { throw new Error("offline"); }), false);
});

test("prints the URL without opening a browser when --no-open is set", async () => {
  const groundbox = await fakeGroundbox();
  let opened = false;
  try {
    const pending = signIn(
      { issuer: groundbox.origin, signup: false, open: false },
      {
        open: () => (opened = true),
        log: (line) => groundbox.browser(line.match(/https?:\S+authorize\S+/)[0]),
      },
    );
    assert.equal(await pending, KEY);
    assert.equal(opened, false);
    assert.equal(groundbox.seen.authorize.searchParams.has("prompt"), false);
  } finally {
    await groundbox.close();
  }
});

test("a cancelled consent rejects without saving anything", async () => {
  const groundbox = await fakeGroundbox({ approve: false });
  try {
    await assert.rejects(
      signIn({ issuer: groundbox.origin, open: true }, { open: groundbox.browser, log: () => undefined }),
      /Sign-in was cancelled in Groundbox/,
    );
    await groundbox.seen.done;
    assert.match(groundbox.seen.callbackBody, /No key was saved/);
    assert.equal(groundbox.seen.tokens.length, 0);
  } finally {
    await groundbox.close();
  }
});

test("token errors and non-gbx tokens are refused", async () => {
  for (const [options, pattern] of [
    [{ tokenStatus: 400 }, /Groundbox token exchange failed: code expired/],
    [{ token: "not-a-groundbox-key" }, /returned no gbx_ API key/],
  ]) {
    const groundbox = await fakeGroundbox(options);
    try {
      await assert.rejects(
        signIn({ issuer: groundbox.origin, open: true }, { open: groundbox.browser, log: () => undefined }),
        pattern,
      );
    } finally {
      await groundbox.close();
    }
  }
});

test("discovery refuses metadata without the needed endpoints or S256", async () => {
  for (const [patch, pattern] of [
    [{ registration_endpoint: undefined }, /has no registration_endpoint/],
    [{ code_challenge_methods_supported: ["plain"] }, /does not offer PKCE S256/],
  ]) {
    const groundbox = await fakeGroundbox({ metadataPatch: patch });
    try {
      await assert.rejects(discover(groundbox.origin), pattern);
    } finally {
      await groundbox.close();
    }
  }
  const failing = async () => new Response("not json", { status: 503 });
  await assert.rejects(discover("http://fixture", failing), /OAuth discovery failed: HTTP 503/);
  const noClient = async () => Response.json({});
  await assert.rejects(
    registerClient({ registration_endpoint: "http://fixture/r" }, "http://127.0.0.1:1/callback", noClient),
    /returned no client_id/,
  );
  const rejected = async () => Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
  await assert.rejects(
    exchangeCode({ token_endpoint: "http://fixture/t" }, { clientId: "c", redirectUri: "r", code: "x", verifier: "v" }, rejected),
    /token exchange failed: invalid_redirect_uri/,
  );
});

test("the loopback listener ignores foreign state, other paths and empty codes, and times out", async () => {
  const listener = await listenForCode({ state: "expected", timeoutMs: 300 });
  try {
    const base = new URL(listener.redirectUri);
    assert.equal(base.hostname, "127.0.0.1");
    assert.equal((await fetch(new URL("/other", base))).status, 404);
    const foreign = await fetch(`${listener.redirectUri}?state=forged&code=stolen`);
    assert.equal(foreign.status, 400);
    assert.match(await foreign.text(), /does not belong to the running setup/);
    assert.equal((await fetch(`${listener.redirectUri}?state=expected`)).status, 400);
    await assert.rejects(listener.code, /Timed out waiting for Groundbox sign-in/);
  } finally {
    listener.close();
  }
  const failed = await listenForCode({ state: "s" });
  try {
    await fetch(`${failed.redirectUri}?state=s&error=server_error`);
    await assert.rejects(failed.code, /Groundbox sign-in failed: server_error/);
  } finally {
    failed.close();
  }
});

test("authorize URL carries PKCE and only asks for sandbox scopes", () => {
  const url = new URL(
    authorizeUrl(
      { authorization_endpoint: "https://api.groundbox.dev/oauth/authorize" },
      { clientId: "c1", redirectUri: "http://127.0.0.1:5/callback", challenge: "ch", state: "st", signup: false },
    ),
  );
  assert.equal(url.origin + url.pathname, "https://api.groundbox.dev/oauth/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: "code",
    client_id: "c1",
    redirect_uri: "http://127.0.0.1:5/callback",
    scope: "sandboxes:read sandboxes:write",
    state: "st",
    code_challenge: "ch",
    code_challenge_method: "S256",
  });
});

test("updates .env in place, keeps comments and other SDKs, appends what is missing", () => {
  assert.equal(
    updateEnvText("", KEY),
    `# Groundbox sandboxes (pnpm setup:groundbox)\nSANDBOX_PROVIDER=groundbox\nSANDBOX_PROVIDERS=@groundbox/sdk\nGROUNDBOX_API_KEY=${KEY}\n`,
  );
  const before = [
    "# SANDBOX_PROVIDER=daytona",
    "API_KEY=keep-me",
    "SANDBOX_PROVIDER=daytona",
    'SANDBOX_PROVIDERS="@daytonaio/sdk e2b"',
    "export GROUNDBOX_API_KEY=gbx_old",
  ].join("\n");
  assert.equal(
    updateEnvText(before, KEY),
    [
      "# SANDBOX_PROVIDER=daytona",
      "API_KEY=keep-me",
      "SANDBOX_PROVIDER=groundbox",
      "SANDBOX_PROVIDERS=@daytonaio/sdk,e2b,@groundbox/sdk",
      `GROUNDBOX_API_KEY=${KEY}`,
      "",
    ].join("\n"),
  );
  assert.equal(
    updateEnvText("SANDBOX_PROVIDERS=@groundbox/sdk\n", KEY),
    `SANDBOX_PROVIDERS=@groundbox/sdk\n\n# Groundbox sandboxes (pnpm setup:groundbox)\nSANDBOX_PROVIDER=groundbox\nGROUNDBOX_API_KEY=${KEY}\n`,
  );
});

test("writes .env with owner-only permissions when it creates it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "openma-setup-groundbox-"));
  try {
    const path = join(dir, ".env");
    assert.deepEqual(await writeEnvFile(path, KEY), { created: true });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await writeFile(path, "API_KEY=x\n");
    assert.deepEqual(await writeEnvFile(path, KEY), { created: false });
    assert.match(await readFile(path, "utf8"), /^API_KEY=x\n\n# Groundbox[\s\S]*GROUNDBOX_API_KEY=gbx_test_secret_value\n$/);
    await assert.rejects(writeEnvFile(join(dir, "missing", "deep", ".env"), KEY), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("opens the browser with the platform's opener and never throws", () => {
  const calls = [];
  const fakeSpawn = (command, args) => {
    calls.push([command, args]);
    return { on() {}, unref() {} };
  };
  openBrowser("https://x.test/a?b=1&c=2", "darwin", fakeSpawn);
  openBrowser("https://x.test/a?b=1&c=2", "linux", fakeSpawn);
  openBrowser("https://x.test/a?b=1&c=2", "win32", fakeSpawn);
  assert.deepEqual(calls, [
    ["open", ["https://x.test/a?b=1&c=2"]],
    ["xdg-open", ["https://x.test/a?b=1&c=2"]],
    ["cmd", ["/c", "start", "", "https://x.test/a?b=1^&c=2"]],
  ]);
  assert.doesNotThrow(() =>
    openBrowser("https://x.test", "linux", () => {
      throw new Error("no xdg-open");
    }),
  );
});

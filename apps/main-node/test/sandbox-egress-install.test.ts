import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareSandboxEgress, clearSandboxEgress } from "../../../packages/sandbox-egress/src/install";
import { sendDirectHttps } from "../../../packages/sandbox-egress/src/direct-https";
import { createTestTlsAuthority } from "./helpers/test-tls-ca";
import { optionsFromEnvironment } from "../../../packages/sandbox-adapter-opensandbox/src/index";
import { createOpenSandboxV2Adapter } from "../../../packages/sandbox-adapter-opensandbox/src/v2";
import { mockSdkServer } from "../../../packages/sandbox-adapter-opensandbox/test/sdk-http";
import { SpritesRuntime } from "../../../packages/managed-runtime-sprites/src/sprites";
import type { SandboxPort } from "@open-managed-agents/sandbox";
import { LocalSubprocessSandbox } from "../../../packages/sandbox/src/adapters/local-subprocess";
import { DefaultNodeManagedSessionRunner } from "../../../packages/control-plane-node/src/lib/node-managed-session-runner";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
const scope = { workspaceId: "workspace", sessionId: "session", vaultIds: ["vault"] };
const TEST_CA_CERT_PEM = "-----BEGIN CERTIFICATE-----\nMIIBtestcert\n-----END CERTIFICATE-----\n";
const input = (sandbox: SandboxPort) => ({ sandbox, scope, relay: { endpoint: "https://control.example", egressCaCert: TEST_CA_CERT_PEM }, issueToken: async () => "session-token", placeholders: async () => ({ GITHUB_TOKEN: "__cap_managed__" }) });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("sandbox credential egress installation boundary", () => {
  it.each(["stop", "refresh failure", "cold refresh failure"])("terminates a real local health relay on %s after refresh revocation", async (reason) => {
    const root = await mkdtemp(join(tmpdir(), "oma-egress-lifecycle-"));
    const raw = new LocalSubprocessSandbox({ workdir: root });
    const relayPort = await raw.egressRelayPort();
    const write = raw.writeFile.bind(raw);
    raw.writeFile = (path, content) => write(path, path.endsWith("/relay.cjs")
      ? `const fs=require('fs'),http=require('http'),path=require('path');const dir=process.argv[2];const b=path.join(dir,'binding.json');let id=null;const take=()=>{try{id=JSON.parse(fs.readFileSync(b,'utf8')).deliveryId;fs.unlinkSync(b)}catch{}};take();const s=http.createServer((q,r)=>r.end('ok'));const pub=()=>fs.writeFileSync(path.join(dir,'ready.json'),JSON.stringify({pid:process.pid,port:s.address().port,protocol:5,bindingId:id,bindingError:null,caFile:path.join(dir,'ca.crt'),caBundleFile:path.join(dir,'ca-bundle.crt')}));s.listen(${relayPort},'127.0.0.1',()=>{pub();setInterval(()=>{if(fs.existsSync(b)){take();pub()}},50)});process.on('SIGTERM',()=>s.close(()=>process.exit(0)));`
      : content);
    let pid = 0; let fail = false;
    const runner = new DefaultNodeManagedSessionRunner({
      buildSandbox: async () => raw, probeSandbox: async () => "alive",
      refreshSandboxEnvironment: async ({ sandbox, registerCleanup }) => {
        if (fail) throw new Error("refresh failed");
        const ready = await prepareSandboxEgress({ ...input(sandbox), registerCleanup });
        pid = ready.pid!;
        if (reason === "cold refresh failure") throw new Error("cold refresh failed");
      },
      outcomes: {} as never, confirmedTools: {} as never, buildModel: async () => ({} as never), buildTools: async () => ({}),
      buildHarness: () => ({ run: async () => {} }), buildHarnessContext: async () => ({} as never),
      clock: { now: () => new Date() }, ids: { nextEventId: () => "event_egress" },
    });
    const start = { workspaceId: "workspace", sessionId: "session", session: { id: "session", agent: { skills: [] }, resources: [] } as never,
      environment: { id: "env", config: {} } as never, initialEvents: [] };
    try {
      if (reason === "cold refresh failure") await expect(runner.start(start)).rejects.toThrow("cold refresh failed");
      else {
        await runner.start(start); process.kill(pid, 0);
        if (reason === "stop") await runner.stop(start);
        else { fail = true; await expect(runner.start(start)).rejects.toThrow("refresh failed"); }
      }
      await vi.waitFor(() => { expect(() => process.kill(pid, 0)).toThrow(); });
    } finally {
      if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} }
      await raw.destroy(); await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["node missing", "health check failed"])("fails explicitly instead of installing proxy env when %s", async reason => {
    const setEnvVars = vi.fn();
    const sandbox: SandboxPort = { exec: async command => command.includes("EGRESS_DIR:") ? "EGRESS_DIR:/workspace/.oma-egress" : command.includes("echo EGRESS_DELIVERED") ? "EGRESS_DELIVERED" : reason, readFile: async () => "", writeFile: async path => path, setEnvVars };
    await expect(prepareSandboxEgress(input(sandbox))).rejects.toThrow(/installation\/readiness failed/);
    expect(setEnvVars).not.toHaveBeenCalled();
  });

  it("installs via the real OpenSandbox SDK command/file boundary and clears on removal", async () => {
    const server = mockSdkServer();
    // The SDK expects SSE command events even for installation probes.
    server.override = call => {
      if (!call.url.pathname.endsWith("/command")) return;
      const command = (call.body as { command: string }).command;
      const text = command.includes("EGRESS_DIR:") ? "EGRESS_DIR:/workspace/.oma-egress" : command.includes("echo EGRESS_DELIVERED") ? "EGRESS_DELIVERED" : command.includes("EGRESS_READY:") ? 'EGRESS_READY:{"pid":42,"port":18081,"caFile":"/workspace/.oma-egress/ca.crt","caBundleFile":"/workspace/.oma-egress/ca-bundle.crt"}' : "";
      return new Response(`data: ${JSON.stringify({ type: "stdout", text })}\n\ndata: {"type":"execution_complete","execution_time":1}\n\n`, { headers: { "content-type": "text/event-stream" } });
    };
    const adapter = createOpenSandboxV2Adapter({
      backend: "docker",
      deploymentId: "test",
      connection: optionsFromEnvironment({ OPENSANDBOX_DOMAIN: "control.test:8080", OPENSANDBOX_API_KEY: "provider-key" }),
      leaseMs: 1_800_000,
    });
    const acquired = await adapter.lifecycle.acquire({
      scope: { workspaceId: "workspace", environmentId: "env", sessionId: "session", workId: "work" },
      plan: {
        from: { image: "node:22" },
        egress: null,
        stores: [],
        outputs: { bindingId: "outputs:session", mountPath: "/mnt/session/outputs" },
        idleMs: 300_000,
        labels: { workspaceId: "workspace", sessionId: "session" },
      },
      signal: new AbortController().signal,
    });
    if (acquired === "gone") throw new Error("unexpected gone");
    const sandbox = acquired.runtime;
    await prepareSandboxEgress(input(sandbox));
    await sandbox.exec("gh api user");
    const command = server.calls.filter(call => call.url.pathname === "/command").at(-1)!.body as { envs: Record<string, string> };
    expect(command.envs).toMatchObject({ GITHUB_TOKEN: "__cap_managed__", HTTPS_PROXY: "http://127.0.0.1:18081", NODE_EXTRA_CA_CERTS: "/workspace/.oma-egress/ca.crt" });
    const uploads = server.calls.filter(call => call.url.pathname.endsWith("/files/upload"));
    expect(uploads.length).toBeGreaterThanOrEqual(2);
    for (const call of uploads) expect(await ((call.body as FormData).get("file") as Blob).text()).not.toContain("real-token");
    await clearSandboxEgress(sandbox);
    await sandbox.exec("gh api user");
    const cleared = server.calls.filter(call => call.url.pathname === "/command").at(-1)!.body as { envs: Record<string,string> };
    expect(cleared.envs.HTTPS_PROXY).toBe(""); expect(cleared.envs.GITHUB_TOKEN).toBe("");
    await sandbox.destroy();
  });

  it("uses Sprites exec/files APIs without requiring provider startProcess support", async () => {
    const writes: string[] = []; const commands: Array<{ command: string; env: Record<string,string> }> = [];
    const sprite = {
      name: "test", labels: [], filesystem: () => ({ writeFile: async (path: string) => { writes.push(path); }, readFile: async () => "", mkdir: async () => {} }),
      execFileHTTP: async (_file: string, args: string[], options: { env?: Record<string,string> }) => {
        const command = args.at(-1)!; commands.push({ command, env: options.env ?? {} });
        return { stdout: command.includes("EGRESS_DIR:") ? "EGRESS_DIR:/workspace/.oma-egress" : command.includes("echo EGRESS_DELIVERED") ? "EGRESS_DELIVERED" : command.includes("EGRESS_READY:") ? 'EGRESS_READY:{"pid":43,"port":18080,"caFile":"/workspace/.oma-egress/ca.crt","caBundleFile":"/workspace/.oma-egress/ca-bundle.crt"}' : "", stderr: "", exitCode: 0 };
      }, delete: async () => {}, closeControlConnection() {},
    };
    const sandbox = new SpritesRuntime({ client: {} as never, sprite: sprite as never });
    await prepareSandboxEgress(input(sandbox)); await sandbox.exec("gh api user");
    expect(writes).toContain("/workspace/.oma-egress/relay.cjs");
    expect(writes.filter((path) => /^\/workspace\/\.oma-egress\/binding\.[0-9a-f]{24}\.next\.json$/u.test(path))).toHaveLength(1);
    expect(commands.at(-1)!.env).toMatchObject({ HTTPS_PROXY: "http://127.0.0.1:18080", GITHUB_TOKEN: "__cap_managed__" });
  });

  it("writes a global npmrc stub and sets NPM_CONFIG_GLOBALCONFIG when NPM_TOKEN is present", async () => {
    const writes: Array<{ path: string; content: string }> = [];
    const envHistory: Array<Record<string, string>> = [];
    const sandbox: SandboxPort = {
      exec: async (command) => command.includes("EGRESS_DIR:")
        ? "EGRESS_DIR:/workspace/.oma-egress"
        : command.includes("echo EGRESS_DELIVERED")
          ? "EGRESS_DELIVERED"
          : command.includes("EGRESS_READY:")
            ? 'EGRESS_READY:{"pid":44,"port":18080,"caFile":"/workspace/.oma-egress/ca.crt","caBundleFile":"/workspace/.oma-egress/ca-bundle.crt"}'
            : "",
      readFile: async () => "",
      writeFile: async (path, content) => { writes.push({ path, content }); return path; },
      setEnvVars: async (env) => { envHistory.push(env); },
    };
    await prepareSandboxEgress({
      ...input(sandbox),
      placeholders: async () => ({ NPM_TOKEN: "oma_vault_npm_placeholder" }),
    });
    expect(writes).toContainEqual({
      path: "/workspace/.oma-egress/npmrc",
      content: "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n",
    });
    expect(envHistory.at(-1)).toMatchObject({
      NPM_TOKEN: "oma_vault_npm_placeholder",
      NPM_CONFIG_GLOBALCONFIG: "/workspace/.oma-egress/npmrc",
    });
    await clearSandboxEgress(sandbox);
    expect(envHistory.at(-1)).toMatchObject({
      NPM_TOKEN: "",
      NPM_CONFIG_GLOBALCONFIG: "",
    });
  });

  it("propagates sandbox.egressUpstreamProxy() into the delivered relay binding", async () => {
    const writes: Array<{ path: string; content: string }> = [];
    const sandbox: SandboxPort = {
      egressUpstreamProxy: async () => "http://127.0.0.1:8118",
      exec: async (command) => command.includes("EGRESS_DIR:")
        ? "EGRESS_DIR:/workspace/.oma-egress"
        : command.includes("echo EGRESS_DELIVERED")
          ? "EGRESS_DELIVERED"
          : command.includes("EGRESS_READY:")
            ? 'EGRESS_READY:{"pid":45,"port":18080,"caFile":"/workspace/.oma-egress/ca.crt","caBundleFile":"/workspace/.oma-egress/ca-bundle.crt"}'
            : "",
      readFile: async () => "",
      writeFile: async (path, content) => { writes.push({ path, content }); return path; },
      setEnvVars: async () => {},
    };
    await prepareSandboxEgress(input(sandbox));
    const bindingWrite = writes.find((w) => /binding\.[0-9a-f]{24}\.next\.json$/u.test(w.path));
    expect(bindingWrite).toBeDefined();
    expect(JSON.parse(bindingWrite!.content)).toMatchObject({
      upstreamProxy: "http://127.0.0.1:8118",
    });
  });

  it("tunnels sendDirectHttps end-to-end TLS through an explicit upstream HTTP CONNECT proxy", async () => {
    const authority = await createTestTlsAuthority();
    const leaf = await authority.leafFor("127.0.0.1");
    const connectAuthorities: string[] = [];

    const httpsServer = createHttpsServer({ key: leaf.key, cert: leaf.cert }, (req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ok:${req.method}:${req.url}`);
    });
    const proxyServer = createHttpServer();
    const proxySockets = new Set<{ destroy(): void }>();
    proxyServer.on("connect", (req, client, head) => {
      proxySockets.add(client);
      connectAuthorities.push(req.url ?? "");
      const [host, portStr] = (req.url ?? "").split(":");
      const upstream = tcpConnect({ host: host!, port: Number(portStr) }, () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      proxySockets.add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
      client.on("close", () => upstream.destroy());
    });

    await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const httpsPort = (httpsServer.address() as AddressInfo).port;
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    try {
      const response = await sendDirectHttps(
        new Request(`https://127.0.0.1:${httpsPort}/v1/oma/egress/resolve`, { method: "POST", body: "{}" }),
        authority.certificatePem,
        `http://127.0.0.1:${proxyPort}`,
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok:POST:/v1/oma/egress/resolve");
      expect(connectAuthorities).toEqual([`127.0.0.1:${httpsPort}`]);
    } finally {
      for (const s of proxySockets) s.destroy();
      httpsServer.closeAllConnections();
      proxyServer.closeAllConnections();
      await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });
});

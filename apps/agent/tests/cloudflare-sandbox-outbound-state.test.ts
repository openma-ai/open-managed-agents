import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudflareSandbox, setCloudflareSandboxForTest } from "../src/runtime/sandbox";

describe("CloudflareSandbox outbound context atomicity & destroy cleanup", () => {
  afterEach(() => {
    setCloudflareSandboxForTest(undefined);
  });

  it("does not leave torn outbound state when validation or RPC fails", async () => {
    const calls: Array<{ fn: string; arg: unknown }> = [];
    setCloudflareSandboxForTest({
      setOutboundHandler: vi.fn(async (name: string, ctx: unknown) => {
        calls.push({ fn: "setOutboundHandler", arg: { name, ctx } });
        if (name === "inject_vault_creds" && (ctx as { tokenSha256?: string }).tokenSha256 === "bad-token") {
          throw new Error("rpc failure");
        }
      }),
      setOutboundByHost: vi.fn(async (host: string, name: string, ctx: unknown) => {
        calls.push({ fn: "setOutboundByHost", arg: { host, name, ctx } });
      }),
      startProcess: vi.fn(async () => ({
        id: "proc_1",
        pid: 1,
        kill: async () => undefined,
        getStatus: async () => ({ status: "running" }),
      })),
    });

    const sb = new CloudflareSandbox({ SANDBOX: {}, MAIN_MCP: undefined } as never, "sess_1");
    await sb.setOutboundContext({
      tenantId: "t1",
      sessionId: "sess_1",
      environmentId: "env_good",
      tokenSha256: "good-token",
      controlPlaneBaseUrl: "https://cp-good.example.com",
      required: false,
    });

    // Missing MAIN_MCP with required: true must throw without corrupting outboundRequired or lastOutboundOpts
    await expect(
      sb.setOutboundContext({
        tenantId: "t1",
        sessionId: "sess_1",
        environmentId: "env_bad",
        tokenSha256: "torn-token",
        controlPlaneBaseUrl: "https://cp-bad.example.com",
        required: true,
      }),
    ).rejects.toThrow(/MAIN_MCP/);

    await sb.startToolWorker({
      workspaceId: "t1",
      sessionId: "sess_1",
      token: "oma_tw_v1.test",
      controlPlaneBaseUrl: "https://cp-after-torn.example.com",
      command: "/opt/openma/bin/worker",
    });
    const sbInject = calls.filter((c) => c.fn === "setOutboundHandler").at(-1)?.arg as {
      ctx: { tokenSha256?: string; required?: boolean };
    };
    expect(sbInject.ctx.tokenSha256).toBe("good-token");
    expect(sbInject.ctx.required).toBe(false);

    // Verify revokeOutboundContext does not throw due to a torn outboundRequired=true
    setCloudflareSandboxForTest({
      setOutboundHandler: vi.fn(async () => {
        throw new Error("transient rpc err");
      }),
      startProcess: vi.fn(async () => ({
        id: "proc_1",
        pid: 1,
        kill: async () => undefined,
        getStatus: async () => ({ status: "running" }),
      })),
    });
    await expect(
      sb.revokeOutboundContext({ workId: "work_1", generation: 1, reason: "completed" }),
    ).resolves.toBeUndefined();

    // Restore mock for sb2 tests
    setCloudflareSandboxForTest({
      setOutboundHandler: vi.fn(async (name: string, ctx: unknown) => {
        calls.push({ fn: "setOutboundHandler", arg: { name, ctx } });
        if (name === "inject_vault_creds" && (ctx as { tokenSha256?: string }).tokenSha256 === "bad-token") {
          throw new Error("rpc failure");
        }
      }),
      setOutboundByHost: vi.fn(async (host: string, name: string, ctx: unknown) => {
        calls.push({ fn: "setOutboundByHost", arg: { host, name, ctx } });
      }),
      startProcess: vi.fn(async () => ({
        id: "proc_1",
        pid: 1,
        kill: async () => undefined,
        getStatus: async () => ({ status: "running" }),
      })),
    });

    // Now test required:true + MAIN_MCP present, invalid URL then RPC failure:
    const sb2 = new CloudflareSandbox({ SANDBOX: {}, MAIN_MCP: {} } as never, "sess_2");
    await sb2.setOutboundContext({
      tenantId: "t1",
      sessionId: "sess_2",
      environmentId: "env_good",
      tokenSha256: "good-token",
      controlPlaneBaseUrl: "https://cp-good.example.com",
      required: false,
    });
    await expect(
      sb2.setOutboundContext({
        tenantId: "t1",
        sessionId: "sess_2",
        tokenSha256: "bad-url-token",
        controlPlaneBaseUrl: "ftp://invalid.example.com",
        required: true,
      }),
    ).rejects.toThrow(/HTTP/);
    await expect(
      sb2.setOutboundContext({
        tenantId: "t1",
        sessionId: "sess_2",
        tokenSha256: "bad-token",
        controlPlaneBaseUrl: "https://cp-rpc-bad.example.com",
        required: true,
      }),
    ).rejects.toThrow(/rpc failure/);

    // Subsequent startToolWorker with a new controlPlane origin should preserve good-token, NOT bad-token
    await sb2.startToolWorker({
      workspaceId: "t1",
      sessionId: "sess_2",
      token: "oma_tw_v1.test",
      controlPlaneBaseUrl: "https://cp-next.example.com",
      command: "/opt/openma/bin/worker",
    });
    const lastInject = calls.filter((c) => c.fn === "setOutboundHandler").at(-1)?.arg as { ctx: { tokenSha256?: string } };
    expect(lastInject.ctx.tokenSha256).toBe("good-token");
  });

  it("resets outbound state on destroy()", async () => {
    const seenContexts: Array<{ tokenSha256?: string; required?: boolean }> = [];
    setCloudflareSandboxForTest({
      setOutboundHandler: vi.fn(async (_name: string, ctx: { tokenSha256?: string; required?: boolean }) => {
        seenContexts.push(ctx);
      }),
      setOutboundByHost: vi.fn(async () => undefined),
      startProcess: vi.fn(async () => ({
        id: "proc_1",
        pid: 1,
        kill: async () => undefined,
        getStatus: async () => ({ status: "running" }),
      })),
      destroy: vi.fn(async () => undefined),
    });

    const sb = new CloudflareSandbox({ SANDBOX: {}, MAIN_MCP: {} } as never, "sess_3");
    await sb.setOutboundContext({
      tenantId: "t1",
      sessionId: "sess_3",
      environmentId: "env_stale",
      tokenSha256: "stale-sha",
      controlPlaneBaseUrl: "https://cp-old.example.com",
      required: true,
    });
    await sb.destroy();

    await sb.startToolWorker({
      workspaceId: "t1",
      sessionId: "sess_3",
      token: "oma_tw_v1.test",
      controlPlaneBaseUrl: "https://cp-new.example.com",
      command: "/opt/openma/bin/worker",
    });
    const afterDestroyCtx = seenContexts.at(-1)!;
    expect(afterDestroyCtx.tokenSha256).toBeUndefined();
    expect(afterDestroyCtx.required).toBe(false);
  });
});

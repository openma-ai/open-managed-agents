import { SandboxPlease } from "sandboxplease";
import { describe, expect, it } from "vitest";
import { SandboxPleaseSandbox, sandboxFactory, sandboxProvider } from "../src/index";

const ctx = { sessionId: "session", workdir: "/workspace" };

describe("SandboxPlease adapter", () => {
  it("requires a key before allocating", async () => {
    await expect(sandboxFactory(ctx, { SANDBOXPLEASE_API_KEY: " " })).rejects.toThrow("SANDBOXPLEASE_API_KEY");
  });

  it("rejects a catalog image or deployment image on E2B before allocating", async () => {
    const env = { SANDBOXPLEASE_SANDBOX: "e2b", SANDBOX_IMAGE: "node:22-slim" };
    await expect(sandboxFactory(ctx, env)).rejects.toThrow("cannot use a custom OpenMA container image on E2B");
    await expect(sandboxFactory({ ...ctx, image: { alias: "node", reference: "node:22-slim" } }, {
      ...env, SANDBOX_IMAGE: undefined,
    })).rejects.toThrow("cannot use a custom OpenMA container image on E2B");
  });

  it("rejects foreign runtime handles before contacting the service", async () => {
    await expect(sandboxProvider.resume({ provider: "e2b", runtimeId: "other" }, ctx, {}))
      .rejects.toThrow("Incompatible SandboxPlease runtime handle");
  });

  it("reports unsupported process and lease capabilities without contacting the service", async () => {
    const client = new SandboxPlease({
      apiKey: "test-key",
      fetch: async () => { throw new Error("Unexpected SDK request"); },
    });
    const runtime = new SandboxPleaseSandbox(client, {} as Awaited<ReturnType<typeof client.sandboxes.get>>, "/workspace");
    expect(runtime.runtimeCapabilities()).toEqual({ lease: false, suspend: [], checkpoint: [] });
    expect(runtime).not.toHaveProperty("spawnDuplexProcess");
    await expect(runtime.renewLease()).rejects.toThrow("lease renewal");
    await expect(runtime.startProcess()).rejects.toThrow("detached commands");
  });
});

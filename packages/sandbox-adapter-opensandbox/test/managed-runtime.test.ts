import { afterEach, expect, it, vi } from "vitest";
import { openSandboxDurableMount, optionsFromEnvironment } from "../src/index";
import { createOpenSandboxV2Adapter } from "../src/v2";
import { completed, mockSdkServer } from "./sdk-http";

afterEach(() => vi.unstubAllGlobals());

it("acquires OpenSandbox through Sandbox SDK v2 and renews its lease via keepAlive", async () => {
  const scope = { workspaceId: "ws", environmentId: "env", sessionId: "session", workId: "work" };
  const signal = new AbortController().signal;
  const server = mockSdkServer();
  server.commands = [{ type: "stdout", text: "__OPENMA_RUNTIME_READY__" }, completed];
  const connection = optionsFromEnvironment({
    OPENSANDBOX_DOMAIN: "control.test",
    SANDBOX_IMAGE: "openma-runtime:test",
    OPENSANDBOX_RUNTIME: "docker",
  });
  const adapter = createOpenSandboxV2Adapter({
    connection,
    backend: "docker",
    deploymentId: "test-deploy",
    leaseMs: 90_000,
    networkEnforcement: false,
  });
  const acquired = await adapter.lifecycle.acquire({
    scope,
    plan: {
      from: { image: "openma-runtime:test" },
      egress: null,
      stores: [],
      outputs: { bindingId: "outputs:session", mountPath: "/mnt/session/outputs" },
      idleMs: 30_000,
      labels: { workspaceId: scope.workspaceId, sessionId: scope.sessionId },
    },
    signal,
  });
  if (acquired === "gone") throw new Error("unexpected gone");
  expect(acquired.handle).toMatchObject({ provider: "opensandbox" });
  expect(await adapter.lifecycle.keepAlive({ runtime: acquired.runtime, handle: acquired.handle })).toBe("alive");
  const creation = server.calls.find(call => call.url.href === "http://control.test/v1/sandboxes" && call.method === "POST");
  expect(creation!.body).toMatchObject({ image: { uri: "openma-runtime:test" } });
  expect(server.calls.some(call => call.url.pathname.endsWith("/renew-expiration"))).toBe(true);
});

it("accepts the mapped durable mount configuration alongside Sandbox SDK v2", () => {
  const env = {
    OPENSANDBOX_DOMAIN: "control.test", OPENSANDBOX_RUNTIME: "docker",
    OPENSANDBOX_VOLUMES: JSON.stringify([{ name: "ws", pvc: { claimName: "oma-ws" }, mountPath: "/workspace" }]),
  };
  const mount = openSandboxDurableMount(env, "/workspace");
  expect(mount.identity()).toBe("opensandbox:pvc://oma-ws#/workspace");
  const adapter = createOpenSandboxV2Adapter({
    connection: optionsFromEnvironment(env),
    backend: "docker",
    deploymentId: "test-deploy",
    leaseMs: 90_000,
  });
  expect(adapter.name).toBe("opensandbox");
});

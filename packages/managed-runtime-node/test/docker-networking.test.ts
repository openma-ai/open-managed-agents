import { describe, expect, it, vi } from "vitest";
import { DockerManagedRuntimeAdapter, resolveDockerNetworkArgument } from "../src/docker";

const scope = {
  workspaceId: "workspace_1",
  environmentId: "environment_1",
  sessionId: "session_1",
  workId: "work_1",
};
const fence = {
  ...scope,
  ownerId: "worker_1",
  generation: 1,
  token: "secret-fence",
  expiresAt: "2030-01-01T00:00:00.000Z",
};
const workspace = {
  bindingId: "ws-binding",
  mountPath: "/workspace" as const,
  metadata: { hostPath: "/tmp/openma/workspace" },
};
const basePlan = {
  workspaceStrategy: "checkpoint_restore" as const,
  outputStrategy: null,
  runtimeCheckpoint: null,
  driver: {
    type: "ama_worker" as const,
    process: { command: "node", args: ["/opt/worker.mjs"] },
  },
};

function recordingDocker() {
  const calls: string[][] = [];
  const docker = {
    run: vi.fn(async (args: readonly string[]) => {
      calls.push([...args]);
      if (args[0] === "create") return { stdout: "ctr_net_1\n", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    }),
  };
  return { docker, calls };
}

describe("DockerManagedRuntimeAdapter environment networking enforcement (#295)", () => {
  it("keeps unrestricted or omitted networking unchanged", async () => {
    const { docker, calls } = recordingDocker();
    const adapter = new DockerManagedRuntimeAdapter({
      image: "node:24-alpine",
      networking: { type: "unrestricted" },
      docker,
    });
    await adapter.acquire({ scope, fence, plan: basePlan, workspace, outputs: null, signal: new AbortController().signal });
    expect(calls[0]).not.toContain("--network");
  });

  it("uses --network none for air-gapped limited networking when no gateway/proxy is needed", async () => {
    const { docker, calls } = recordingDocker();
    const adapter = new DockerManagedRuntimeAdapter({
      image: "node:24-alpine",
      networking: {
        type: "limited",
        allowedHosts: [],
        allowPackageManagers: false,
        allowMcpServers: false,
      },
      docker,
    });
    await adapter.acquire({ scope, fence, plan: basePlan, workspace, outputs: null, signal: new AbortController().signal });
    const netIdx = calls[0]!.indexOf("--network");
    expect(netIdx).toBeGreaterThan(-1);
    expect(calls[0]![netIdx + 1]).toBe("none");
  });

  it("fails closed on limited allowlist networking without an isolated egress network or enforced CredentialEgressPort", async () => {
    const { docker, calls } = recordingDocker();
    const adapter = new DockerManagedRuntimeAdapter({
      image: "node:24-alpine",
      networking: {
        type: "limited",
        allowedHosts: ["api.example.com"],
      },
      docker,
    });
    await expect(
      adapter.acquire({ scope, fence, plan: basePlan, workspace, outputs: null, signal: new AbortController().signal }),
    ).rejects.toThrow(/cannot enforce limited allowlist networking/u);
    expect(calls).toHaveLength(0);

    // Default bridge and host networks are also rejected under limited networking
    expect(() =>
      resolveDockerNetworkArgument({
        configuredNetwork: "bridge",
        networking: { type: "limited", allowedHosts: ["api.example.com"] },
      }),
    ).toThrow(/cannot enforce limited allowlist networking/u);
    expect(() =>
      resolveDockerNetworkArgument({
        configuredNetwork: "host",
        networking: { type: "limited", allowedHosts: [] },
      }),
    ).toThrow(/host.*cannot be used with limited/u);
  });

  it("allows limited allowlist networking when routed through an isolated operator network or enforced egress", async () => {
    const { docker, calls } = recordingDocker();
    const isolated = new DockerManagedRuntimeAdapter({
      image: "node:24-alpine",
      network: "oma-isolated-egress",
      networking: {
        type: "limited",
        allowedHosts: ["api.example.com"],
        allowPackageManagers: true,
      },
      docker,
    });
    await isolated.acquire({ scope, fence, plan: basePlan, workspace, outputs: null, signal: new AbortController().signal });
    expect(calls[0]).toEqual(expect.arrayContaining(["--network", "oma-isolated-egress"]));

    // Enforced CredentialEgressPort also permits limited allowlist on plan.networking
    const { docker: d2, calls: c2 } = recordingDocker();
    const withEnforced = new DockerManagedRuntimeAdapter({ image: "node:24-alpine", docker: d2 });
    await withEnforced.acquire({
      scope,
      fence,
      plan: {
        ...basePlan,
        networking: { type: "limited", allowedHosts: ["api.example.com"] },
      },
      workspace,
      outputs: null,
      credentialEgress: { bindingId: "egress_1", enforcement: "enforced", credentialMode: "live" },
      signal: new AbortController().signal,
    });
    expect(c2[0]?.[0]).toBe("create");
  });
});

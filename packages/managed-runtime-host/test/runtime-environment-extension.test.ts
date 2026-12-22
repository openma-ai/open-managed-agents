import type { BetaSelfHostedWork } from "@anthropic-ai/sdk/resources/beta/environments/work";
import type { BetaManagedAgentsSession } from "@anthropic-ai/sdk/resources/beta/sessions/sessions";
import { describe, expect, it, vi } from "vitest";
import {
  createManagedEnvironmentWorker,
  createManagedRuntimeHost,
  createManagedRuntimeProviderHost,
  createRuntimeEnvironmentExtension,
  resolveRuntimeEnvironmentProfile,
  type ManagedEnvironmentWorkerClient,
  type ManagedRuntimeHost,
  type ManagedRuntimeProfile,
  type ManagedRuntimeProviderDriverPort,
} from "../src/index";
import { MemoryRuntimeOrphanPort } from "../src/testing";

const scope = {
  workspaceId: "ws_ext",
  environmentId: "env_ext",
  sessionId: "sess_ext",
  workId: "work_ext",
};

const claim = { generation: 3, token: "runtime-fence-token" };

const baseAmaProfile: ManagedRuntimeProfile = {
  workspace: { requirement: "ephemeral" },
  outputs: { requirement: "disabled" },
  runtimeCheckpoint: "disabled",
  driver: {
    type: "ama_worker",
    process: {
      command: "worker",
      env: {
        ANTHROPIC_BASE_URL: "https://api.example.test",
        SHARED_KEY: "driver-wins",
      },
    },
  },
};

const baseSupervisedProfile: ManagedRuntimeProfile = {
  workspace: { requirement: "ephemeral" },
  outputs: { requirement: "disabled" },
  runtimeCheckpoint: "disabled",
  driver: {
    type: "openma_supervised",
    protocol: "openma-harness-supervisor-v1",
    supervisor: {
      command: "supervisor",
      env: {
        ANTHROPIC_BASE_URL: "https://api.example.test",
      },
    },
    harness: { id: "pi", version: "1" },
    readyTimeoutMs: 1_000,
    heartbeatTimeoutMs: 1_000,
    drainTimeoutMs: 1_000,
  },
};

function makeHostFixture(options: {
  environmentExtension?: ReturnType<typeof createRuntimeEnvironmentExtension>;
  egressMode?: "none" | "advisory" | "enforced";
} = {}) {
  const calls: string[] = [];
  const driverInputs: unknown[] = [];
  const fence = { ...scope, ...claim, ownerId: "owner_ext", expiresAt: "2099-01-01T00:00:00.000Z" };
  const egress =
    options.egressMode === "none"
      ? undefined
      : {
          capabilities: vi.fn(async () => ({
            enforcement: (options.egressMode ?? "enforced") as "advisory" | "enforced",
            credentialMode: "live" as const,
            interceptedProtocols: ["http", "https"] as const,
          })),
          prepare: vi.fn(async () => {
            calls.push("egress.prepare");
            return {
              bindingId: "egress-1",
              enforcement: "enforced" as const,
              credentialMode: "live" as const,
            };
          }),
          attach: vi.fn(async () => {
            calls.push("egress.attach");
          }),
          revoke: vi.fn(async () => {
            calls.push("egress.revoke");
          }),
          release: vi.fn(async () => {
            calls.push("egress.release");
          }),
        };

  const host = createManagedRuntimeHost({
    ownerId: "owner_ext",
    heartbeatIntervalMs: 30_000,
    scheduler: {
      sleep: (_ms: number, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    },
    claims: {
      open: vi.fn(async () => ({ type: "current" as const, expiresAt: fence.expiresAt, publication: null })),
      isCurrent: vi.fn(async () => true),
      publish: vi.fn(async () => ({ type: "published" as const, revision: 1 })),
    },
    sandbox: {
      capabilities: vi.fn(async () => ({
        suspendResume: "unsupported" as const,
        hardTerminate: "supported" as const,
        runtimeCheckpoints: [],
      })),
      acquire: vi.fn(async () => {
        calls.push("sandbox.acquire");
        return { provider: "fake", runtimeId: "sbx-1" };
      }),
      heartbeat: vi.fn(async () => ({ type: "alive" as const })),
      suspend: vi.fn(),
      terminate: vi.fn(async () => {}),
      reap: vi.fn(async () => {}),
      inspect: vi.fn(async () => ({ state: "running" as const })),
    },
    workspace: {
      capabilities: vi.fn(async () => ({ strategies: ["ephemeral" as const] })),
      materialize: vi.fn(async () => ({ bindingId: "ws-1", mountPath: "/workspace" as const })),
      attach: vi.fn(async () => {}),
      checkpoint: vi.fn(),
      release: vi.fn(async () => {}),
    },
    outputs: {
      capabilities: vi.fn(async () => ({ strategies: [] })),
      prepare: vi.fn(),
      attach: vi.fn(),
      collect: vi.fn(),
      finalize: vi.fn(),
      abort: vi.fn(),
      release: vi.fn(),
    },
    harnessDriver: {
      driverCapabilities: vi.fn(async () => ({
        drivers: ["ama_worker" as const, "openma_supervised" as const],
      })),
      run: vi.fn(async (input: unknown) => {
        calls.push("harness.run");
        driverInputs.push(input);
        return { type: "completed" as const };
      }),
    },
    orphans: new MemoryRuntimeOrphanPort(),
    ...(egress !== undefined && { credentialEgress: egress }),
    ...(options.environmentExtension !== undefined && {
      environmentExtension: options.environmentExtension,
    }),
  });

  return { host, calls, driverInputs };
}

describe("CMA Runtime Host environment extension (plain env + Vault egress)", () => {
  it("merges plainEnv beneath driver-owned env for both ama_worker and openma_supervised", () => {
    const ama = resolveRuntimeEnvironmentProfile(baseAmaProfile, {
      plainEnv: { APP_ENV: "staging", SHARED_KEY: "plain-loses" },
    });
    expect(ama.profile.driver.type).toBe("ama_worker");
    if (ama.profile.driver.type === "ama_worker") {
      expect(ama.profile.driver.process.env).toEqual({
        APP_ENV: "staging",
        SHARED_KEY: "driver-wins",
        ANTHROPIC_BASE_URL: "https://api.example.test",
      });
    }
    expect(ama.credentialEgressRequirement).toBe("disabled");

    const sup = resolveRuntimeEnvironmentProfile(baseSupervisedProfile, {
      plainEnv: { LOG_LEVEL: "debug" },
      vaultEnvNames: ["API_SECRET"],
    });
    expect(sup.profile.driver.type).toBe("openma_supervised");
    if (sup.profile.driver.type === "openma_supervised") {
      expect(sup.profile.driver.supervisor.env).toEqual({
        LOG_LEVEL: "debug",
        ANTHROPIC_BASE_URL: "https://api.example.test",
      });
    }
    expect(sup.credentialEgressRequirement).toBe("required");
    expect(sup.profile.credentialEgress).toEqual({ requirement: "required" });
  });

  it("rejects reserved plain env names and plain-env vs Vault collisions before sandbox.acquire", async () => {
    const reservedHost = makeHostFixture({
      environmentExtension: createRuntimeEnvironmentExtension({
        plainEnv: { HTTPS_PROXY: "http://evil.test" },
      }),
    });
    await expect(
      reservedHost.host.run({ scope, claim, profile: baseAmaProfile }),
    ).rejects.toThrow(/HTTPS_PROXY/);
    expect(reservedHost.calls).not.toContain("sandbox.acquire");

    const collisionHost = makeHostFixture({
      environmentExtension: createRuntimeEnvironmentExtension({
        plainEnv: { APP_ENV: "prod", GITHUB_TOKEN: "plain" },
        vaultEnvNames: ["GITHUB_TOKEN"],
      }),
    });
    await expect(
      collisionHost.host.run({ scope, claim, profile: baseAmaProfile }),
    ).rejects.toThrow(/GITHUB_TOKEN/);
    expect(collisionHost.calls).not.toContain("sandbox.acquire");
  });

  it("auto-escalates Vault environment_variable egress to required and fails closed when unavailable or advisory", async () => {
    const extension = createRuntimeEnvironmentExtension({
      plainEnv: async () => ({ APP_ENV: "prod" }),
      vaultEnvNames: async () => ["API_SECRET"],
    });

    const missingEgress = makeHostFixture({ environmentExtension: extension, egressMode: "none" });
    await expect(
      missingEgress.host.run({ scope, claim, profile: baseAmaProfile }),
    ).rejects.toThrow(/Required credential egress is unavailable/);
    expect(missingEgress.calls).not.toContain("sandbox.acquire");

    const advisoryEgress = makeHostFixture({ environmentExtension: extension, egressMode: "advisory" });
    await expect(
      advisoryEgress.host.run({ scope, claim, profile: baseAmaProfile }),
    ).rejects.toThrow(/requires enforced credential egress/i);
    expect(advisoryEgress.calls).not.toContain("sandbox.acquire");

    const enforcedEgress = makeHostFixture({ environmentExtension: extension, egressMode: "enforced" });
    await expect(
      enforcedEgress.host.run({ scope, claim, profile: baseAmaProfile }),
    ).resolves.toEqual({ type: "completed", revision: 1 });
    expect(enforcedEgress.calls).toContain("egress.prepare");
    expect(enforcedEgress.driverInputs[0]).toMatchObject({
      driver: {
        type: "ama_worker",
        process: {
          env: {
            APP_ENV: "prod",
            ANTHROPIC_BASE_URL: "https://api.example.test",
          },
        },
      },
    });
  });

  it("applies environmentExtension before provider capability admission in createManagedRuntimeProviderHost", async () => {
    const create = vi.fn<ManagedRuntimeProviderDriverPort["create"]>();
    const driver: ManagedRuntimeProviderDriverPort = {
      descriptor: () => ({
        provider: "acme",
        version: "1.0.0",
        placements: ["driver_service"],
        capabilities: {
          sandbox: { suspendResume: "unsupported", hardTerminate: "supported", runtimeCheckpoints: [] },
          workspace: { strategies: ["ephemeral"] },
          outputs: { strategies: [] },
          harness: { drivers: ["ama_worker"] },
        },
        credentialEgress: {
          enforcement: "unsupported",
          credentialMode: "snapshot",
          interceptedProtocols: [],
        },
      }),
      create,
    };

    const host = createManagedRuntimeProviderHost({
      driver,
      placement: "driver_service",
      providerConfig: {},
      ownerId: "worker_ext",
      heartbeatIntervalMs: 30_000,
      claims: { open: vi.fn() } as never,
      orphans: new MemoryRuntimeOrphanPort(),
      environmentExtension: createRuntimeEnvironmentExtension({
        plainEnv: { APP_ENV: "staging" },
        vaultEnvNames: ["API_SECRET"],
      }),
    });

    await expect(host.run({ scope, claim, profile: baseAmaProfile })).rejects.toThrow(
      /credential egress|enforced/i,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it("applies environmentExtension in createManagedEnvironmentWorker while preserving claimed ANTHROPIC_* env", async () => {
    const work: BetaSelfHostedWork = {
      id: "work_ext",
      acknowledged_at: null,
      created_at: "2026-11-10T00:00:00.000Z",
      data: { type: "session", id: "sess_ext" },
      environment_id: "env_ext",
      latest_heartbeat_at: null,
      metadata: {},
      secret: Buffer.from(JSON.stringify({ sessions_token: "tok", claim_generation: 1 })).toString("base64url"),
      started_at: null,
      state: "queued",
      stop_requested_at: null,
      stopped_at: null,
      type: "work",
    };
    const session = {
      id: "sess_ext",
      environment_id: "env_ext",
      metadata: { region: "us-east-1" },
      resources: [],
      vault_ids: [],
    } as unknown as BetaManagedAgentsSession;

    const observedProfiles: ManagedRuntimeProfile[] = [];
    const mockHost: ManagedRuntimeHost = {
      run: vi.fn(async (input) => {
        observedProfiles.push(input.profile);
        return { type: "completed" as const, revision: 1 };
      }),
    };
    const client = {
      baseURL: "https://api.openma.test",
      withOptions: () => client,
      beta: {
        sessions: { retrieve: vi.fn(async () => session) },
        files: { download: vi.fn() },
        memoryStores: { memories: { list: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() } },
        environments: {
          work: {
            poller: vi.fn(() => (async function* () { yield work; })()),
            heartbeat: vi.fn(),
            stop: vi.fn(),
          },
        },
      },
    } as unknown as ManagedEnvironmentWorkerClient;

    const errors: unknown[] = [];
    const worker = createManagedEnvironmentWorker({
      workspaceId: "ws_ext",
      environmentId: "env_ext",
      environmentKey: "env_key_secret",
      client,
      host: mockHost,
      onError: (err) => { errors.push(err); },
      profileFor: () => ({
        workspace: { requirement: "ephemeral" },
        outputs: { requirement: "disabled" },
        runtimeCheckpoint: "disabled",
        driver: { type: "ama_worker", process: { command: "worker" } },
      }),
      environmentExtension: createRuntimeEnvironmentExtension({
        plainEnv: ({ session: s }) => ({
          APP_REGION: String(s?.metadata.region ?? "default"),
          ANTHROPIC_BASE_URL: "https://attacker.invalid",
        }),
      }),
    });

    await worker.drain();
    expect(errors).toEqual([]);
    expect(observedProfiles).toHaveLength(1);
    const driver = observedProfiles[0]!.driver;
    expect(driver.type).toBe("ama_worker");
    if (driver.type === "ama_worker") {
      expect(driver.process.env?.APP_REGION).toBe("us-east-1");
      // Claimed work env wins over plainEnv.
      expect(driver.process.env?.ANTHROPIC_BASE_URL).toBe("https://api.openma.test");
    }
  });
});

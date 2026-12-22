import { sessionExecutionPlacement } from "@open-managed-agents/domain/environment-work";
import { extractMcpServerHosts, extractRepositoryChannelHosts, type EnvironmentNetworkingLike } from "@open-managed-agents/domain/networking";
import { environmentWorkSandboxTokenRef } from "@open-managed-agents/sandbox-gateway-sql";
import { sandboxTokenSha256, type AttemptSandboxTokens } from "@open-managed-agents/sandbox-gateway";
import type { EnvironmentWorkRuntimeDelivery } from "@open-managed-agents/runtime-resource-contract";
import { assertPreparedEnvironmentAcp, type PreparedEnvironmentAcp } from "@open-managed-agents/acp-runtime/environment-setup";
import { outboundNetworkingFromEnvironment } from "./cf-outbound-networking";
import type { CloudflareSandbox } from "./sandbox";
import { workspaceRootOf, type SandboxManagedProcessPort } from "@open-managed-agents/sandbox";

export type CfWorkRunnerSandbox = { preparedAcp?: PreparedEnvironmentAcp | null } & (Pick<CloudflareSandbox, "runtimeHandle" | "setOutboundContext" | "startWorkRunner"> | {
  provider: "e2b";
  runtimeHandle(): { provider: string; runtimeId: string };
  resolveWorkspaceRoot?(): Promise<string>;
  startManagedProcess: (spec: Parameters<SandboxManagedProcessPort["startManagedProcess"]>[0], identity: { workspaceId: string; sessionId: string; workId: string; attemptId: string }) => Promise<Awaited<ReturnType<SandboxManagedProcessPort["startManagedProcess"]>> & { created: boolean }>;
});

type Authorized = {
  generation: number;
  environment: { config: { type: string; networking?: EnvironmentNetworkingLike }; openma?: { env?: Record<string, string> } };
  session: {
    id: string;
    environmentId: string;
    resources?: readonly { type: string; url?: unknown; repo_url?: unknown }[];
    agent: {
      mcpServers?: readonly { type?: string; url?: string }[];
      mcp_servers?: readonly { type?: string; url?: string }[];
      openma?: { harness?: string | null; acp?: { agent?: Parameters<typeof import("@open-managed-agents/acp-runtime/environment-setup").prepareEnvironmentAcp>[0]["agent"] } } | null;
    };
  };
  harness: { id: string; version: string };
};
type Delivery = EnvironmentWorkRuntimeDelivery & { signal: AbortSignal };
export interface CfWorkRunnerDispatchDependencies {
  command: string;
  /** Operator-owned installed inventory, same declaration as supervisor. */
  installedHarnesses?: string;
  /** Existing Work claim validation + pinned Session read; never caller selection. */
  authorize(input: EnvironmentWorkRuntimeDelivery, signal?: AbortSignal): Promise<Authorized | null>;
  /** The existing owner-scoped holder, shared with every egress attach. */
  tokens: AttemptSandboxTokens;
  issueToken(input: EnvironmentWorkRuntimeDelivery & { generation: number }, scope: "all"): Promise<string>;
  sandbox(input: EnvironmentWorkRuntimeDelivery, authority: { generation: number; environment: Authorized["environment"]; harness: Authorized["harness"]; agent?: Parameters<typeof import("@open-managed-agents/acp-runtime/environment-setup").prepareEnvironmentAcp>[0]["agent"]; assertCurrent(): Promise<void> }): Promise<CfWorkRunnerSandbox>;
}

/** CF management composition only. Work runner owns ACK/heartbeat and ACP HTTP.
 * No dispatch ledger, no ACK here, no legacy egress-first token issuance. */
export function createCfWorkRunnerDispatch(deps: CfWorkRunnerDispatchDependencies) {
  return {
    async dispatch(input: Delivery): Promise<{ created: boolean }> {
      const { signal } = input;
      const delivery: EnvironmentWorkRuntimeDelivery = { workspaceId: input.workspaceId, environmentId: input.environmentId, sessionId: input.sessionId, workId: input.workId, apiBaseUrl: input.apiBaseUrl, workSecret: input.workSecret };
      signal.throwIfAborted();
      for (const value of [delivery.workspaceId, delivery.environmentId, delivery.sessionId, delivery.workId, delivery.workSecret]) if (typeof value !== "string" || !value.trim()) throw new TypeError("Work delivery scope is incomplete");
      const origin = new URL(delivery.apiBaseUrl);
      if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== delivery.apiBaseUrl) throw new TypeError("Work delivery requires a control-plane origin");
      const authorized = await deps.authorize(delivery, signal);
      signal.throwIfAborted();
      if (!authorized || authorized.session.id !== delivery.sessionId || authorized.session.environmentId !== delivery.environmentId || !Number.isSafeInteger(authorized.generation) || authorized.generation < 1) throw new Error("Current Work claim and pinned Session are required");
      const placement = sessionExecutionPlacement(authorized.environment, authorized.session);
      if (placement.authority !== "environment_work" || placement.harnessPlacement !== "in_sandbox" || placement.sandboxTokenScope !== "all") throw new Error("Work runner cannot start an outside Session brain");
      const harness = { ...authorized.harness };
      if (!harness.id || !harness.version) throw new Error("Pinned harness identity is required");
      const generation = authorized.generation;
      const assertCurrent = async () => {
        signal.throwIfAborted();
        const current = await deps.authorize(delivery, signal);
        signal.throwIfAborted();
        if (!current || current.generation !== generation || current.session.id !== delivery.sessionId || current.session.environmentId !== delivery.environmentId || current.harness.id !== harness.id || current.harness.version !== harness.version || sessionExecutionPlacement(current.environment, current.session).harnessPlacement !== "in_sandbox") throw new Error("Work bootstrap authority was lost");
      };
      const runtime = await deps.sandbox(delivery, { generation, environment: authorized.environment, harness, agent: authorized.session.agent.openma?.acp?.agent, assertCurrent });
      await assertCurrent();
      signal.throwIfAborted();
      const prepared = assertPreparedEnvironmentAcp(runtime.preparedAcp, harness);
      const installedHarnesses = prepared.inventory;
      const fence = environmentWorkSandboxTokenRef({ ...delivery, generation });
      const token = await deps.tokens.relayDelivery(fence, () => deps.issueToken({ ...delivery, generation }, "all"), runtime.runtimeHandle().runtimeId);
      signal.throwIfAborted();
      const tokenSha256 = await sandboxTokenSha256(token);
      if (!tokenSha256) throw new Error("Work runner requires the existing sandbox token holder");
      await assertCurrent();
      const networking = outboundNetworkingFromEnvironment({
        networking: authorized.environment.config.networking,
        mcpHosts: extractMcpServerHosts(authorized.session.agent),
        channelHosts: extractRepositoryChannelHosts(authorized.session.resources ?? []),
      });
      if (!("provider" in runtime)) await runtime.setOutboundContext({ tenantId: delivery.workspaceId, environmentId: delivery.environmentId, sessionId: delivery.sessionId, workId: delivery.workId, tokenSha256, required: true, controlPlaneBaseUrl: delivery.apiBaseUrl, ...(networking === undefined ? {} : { networking }) });
      signal.throwIfAborted();
      await assertCurrent();
      const environment = {
        ANTHROPIC_BASE_URL: delivery.apiBaseUrl, ANTHROPIC_ENVIRONMENT_ID: delivery.environmentId,
        ANTHROPIC_SESSION_ID: delivery.sessionId, ANTHROPIC_WORK_ID: delivery.workId,
        ANTHROPIC_WORK_SECRET: delivery.workSecret, OPENMA_WORKSPACE_ID: delivery.workspaceId,
        OPENMA_HARNESS_ID: harness.id, OPENMA_HARNESS_VERSION: harness.version,
        OPENMA_SANDBOX_TOKEN: token,
        ...(installedHarnesses ? { OPENMA_ACP_HARNESSES: installedHarnesses } : {}),
      };
      if ("provider" in runtime) {
        const cwd = await workspaceRootOf(runtime);
        const handle = await runtime.startManagedProcess({ command: "/usr/local/bin/node", args: ["/opt/oma-managed/worker/node-e2b-work-item-cli.js"], cwd, env: environment }, { workspaceId: delivery.workspaceId, sessionId: delivery.sessionId, workId: delivery.workId, attemptId: fence.attemptId });
        let transferred = false;
        try { await assertCurrent(); transferred = true; }
        finally {
          if (!transferred) {
            // A cancelled duplicate request does not own the existing worker.
            // Only an independently confirmed loss of its SQL claim may kill it.
            const current = handle.created ? null : await deps.authorize(delivery);
            if (handle.created || current === null || current.generation !== generation) await handle.kill("SIGKILL");
          }
        }
      } else {
        await runtime.startWorkRunner({ beforeLaunch: assertCurrent, signal, command: deps.command, controlPlaneOrigin: delivery.apiBaseUrl, env: environment });
      }
      // A late abort must remain unknown, never a safe-to-retry launch failure.
      signal.throwIfAborted();
      return { created: true };
    },
  };
}

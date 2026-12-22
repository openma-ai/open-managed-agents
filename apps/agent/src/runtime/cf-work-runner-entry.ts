import { log, logError } from "@open-managed-agents/shared";
import { prepareNativeWorkStorage, materializeCfWorkMemory } from "../../../main/src/lib/cf-native-work-storage";
import { checkCfWorkLeaseRecovery } from "./cf-work-lease-recovery";
import { type CfE2BWorkLease, createCfE2BWorkLeaseAuthority } from "./cf-work-provider-lease";
import { sandboxIdlePauseMs } from "@open-managed-agents/session-runtime";
import { SANDBOX_LEASE_MARGIN_MS } from "@open-managed-agents/sandbox";
import { sandboxTokenSha256 } from "@open-managed-agents/sandbox-gateway";
import type { Env } from "@open-managed-agents/shared";
import { parseInstalledHarnesses } from "@open-managed-agents/acp-runtime/installed-harnesses";
import { buildCfTenantDbProvider } from "@open-managed-agents/services";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { SqlEnvironmentWorkStore } from "@open-managed-agents/environment-work-store-sql";
import { attemptSandboxTokens } from "@open-managed-agents/sandbox-gateway";
import { createCfSqlWorkRunnerDispatch } from "../../../main/src/lib/cf-work-runner-authority";
import { WebCryptoAesGcm } from "@open-managed-agents/integrations-adapters-cf";
import { CloudflareSandbox } from "./sandbox";
import { createE2BSessionSandbox } from "./e2b-session-sandbox";
import { startE2BWorkProcess } from "./e2b-work-handoff";
import { prepareCloudflareEnvironmentRuntime } from "./cloudflare-environment-cache";
import { applyCloudflareEnvironmentPlainEnv } from "./environment-plain-env";
import type { SessionSandboxStateStorage } from "./session-sandbox-do-state";
import { environmentWorkSandboxTokenRef, createSqlEnvironmentWorkSandboxTokenStore } from "@open-managed-agents/sandbox-gateway-sql";
import { EGRESS_CA_CIPHER_PURPOSE, issueSandboxCredential } from "@open-managed-agents/sandbox-gateway";
import type { SessionNetworking } from "@open-managed-agents/sandbox-port-kit";
import type { EnvironmentWorkRuntimeDelivery } from "@open-managed-agents/runtime-resource-contract";

export const CF_WORK_DISPATCH_PATH = "/__internal/work/dispatch";
// Existing owner-scoped token holder only. No dispatch/claim ledger here.
const holders = new WeakMap<object, ReturnType<typeof attemptSandboxTokens>>();
export async function dispatchCfWorkRunnerRequest(request: Request, env: Env, owner?: { storage: SessionSandboxStateStorage; id: string; hasSessionExecution: boolean; workLease?: CfE2BWorkLease; beforeWorkStart?(scope: { workspaceId: string; environmentId: string; sessionId: string }): Promise<void> }): Promise<Response> {
  let input: EnvironmentWorkRuntimeDelivery;
  try { input = await request.json(); } catch { return Response.json({ error: "Invalid Work delivery" }, { status: 400 }); }
  if (!input || [input.workspaceId, input.environmentId, input.sessionId, input.workId, input.workSecret].some(value => typeof value !== "string" || !value.trim())) return Response.json({ error: "Incomplete Work scope" }, { status: 400 });
  const provider = env.SANDBOX_ADAPTER ?? "cloudflare";
  if (provider !== "cloudflare" && provider !== "e2b") return Response.json({ error: "Unknown Work sandbox provider" }, { status: 503 });
  const command = provider === "e2b" ? "/usr/local/bin/node" : (env as Env & { OPENMA_WORK_RUNNER_COMMAND?: string }).OPENMA_WORK_RUNNER_COMMAND;
  if (!command || !env.PUBLIC_BASE_URL || !env.PLATFORM_ROOT_SECRET) return Response.json({ error: "Work bootstrap is not configured" }, { status: 503 });
  const origin = env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  if (input.apiBaseUrl !== origin) return Response.json({ error: "Work origin rejected" }, { status: 403 });
  let stage = "owner_route";
  const diagnostic = { session_id: input.sessionId, work_id: input.workId, tenant_id: input.workspaceId, environment_id: input.environmentId, provider, call_id: crypto.randomUUID() };
  log({ ...diagnostic, op: "work.dispatch.start" }, "Work dispatch requested");
  try {
    if (provider === "e2b" && !owner) {
      if (!env.SESSION_DO) return Response.json({ error: "Work resource owner is not configured" }, { status: 503 });
      const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(JSON.stringify([input.workspaceId, input.sessionId])));
      return await stub.fetch(new Request("https://internal" + CF_WORK_DISPATCH_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), signal: request.signal }));
    }
    if (owner && provider === "e2b" && (env.SESSION_DO?.idFromName(JSON.stringify([input.workspaceId, input.sessionId])).toString() !== owner.id || owner.hasSessionExecution)) throw new Error("Work resource owner mismatch");
    // Validate the complete deployment inventory before DB/token/provider work,
    // using the same pure parser as the in-sandbox supervisor.
    stage = "inventory";
    const inventoryRaw = (env as Env & { OPENMA_ACP_HARNESSES?: string }).OPENMA_ACP_HARNESSES;
    const inventory = parseInstalledHarnesses(inventoryRaw);
    const sql = new CfD1SqlClient(await buildCfTenantDbProvider(env).resolve(input.workspaceId));
    const cipher = new WebCryptoAesGcm(env.PLATFORM_ROOT_SECRET, "managed.environment-work.secret");
    const egressCaCipher = new WebCryptoAesGcm(env.PLATFORM_ROOT_SECRET, EGRESS_CA_CIPHER_PURPOSE);
    const work = new SqlEnvironmentWorkStore(sql, { seal: async ({ plaintext }) => ({ ciphertext: await cipher.encrypt(plaintext) }), open: async ({ ciphertext }) => ({ plaintext: await cipher.decrypt(ciphertext) }) });
    let tokens = holders.get(env); if (!tokens) { tokens = attemptSandboxTokens(); holders.set(env, tokens); }
    stage = "authority";
    const dispatcher = await createCfSqlWorkRunnerDispatch({ sql, work, controlPlaneOrigin: origin, command, tokens, egressCaCipher, installedHarnesses: inventoryRaw,
      installedHarnessResolver: { async resolve({ pinnedSession, signal }) {
        signal.throwIfAborted();
        if (!inventory) return null;
        const pin = pinnedSession.agent.openma?.acp?.agent;
        if (!pin?.command) return null;
        const matches = inventory.filter(entry => entry.command === pin.command && JSON.stringify(entry.args ?? []) === JSON.stringify(pin.args ?? []));
        if (matches.length !== 1) return null;
        return { id: matches[0].id, version: matches[0].version };
      } },
      sandbox: async (delivery, authority) => {
        stage = "environment_prepare";
        log({ ...diagnostic, op: "work.dispatch.authorized", claim_generation: authority.generation }, "Work claim authorized");
        const setup = { environmentId: delivery.environmentId,
          packages: (authority.environment.config as { packages?: import("@open-managed-agents/sandbox").EnvironmentPackages }).packages ?? {},
          acpRegistry: authority.agent?.registry,
          ...(authority.agent?.pi_version === undefined ? {} : { acpPiVersion: authority.agent.pi_version }) };
        if (provider === "cloudflare") {
          const sandbox = new CloudflareSandbox(env, delivery.sessionId);
          sandbox.sessionOutputsMount({ tenantId: delivery.workspaceId, sessionId: delivery.sessionId });
          log({ ...diagnostic, op: "work.native.resources.bootstrap", claim_generation: authority.generation, sandbox: await sandbox.describeSandbox() }, "Native Work resource bootstrap observation");
          const stored = owner?.storage.kv.get("cloudflare_sandbox_state") as import("@open-managed-agents/session-runtime").SessionSandboxState | undefined;
          const latest = stored?.latestSnapshot;
          const containerSnapshot = latest?.status === "taken" && latest.ref.provider === "cloudflare"
            && latest.ref.kind === "snapshot" && latest.ref.metadata?.kind === "container"
            ? { id: latest.ref.ref } : undefined;
          const resources = await prepareNativeWorkStorage({ env, sql, scope: delivery, runtime: sandbox, containerSnapshot, assertCurrent: authority.assertCurrent });
          await applyCloudflareEnvironmentPlainEnv(sandbox, authority.environment.openma?.env);
          const preparedAcp = await prepareCloudflareEnvironmentRuntime({ runtime: sandbox, setup, agent: authority.agent, installedHarnesses: inventoryRaw, sessionId: delivery.sessionId, assertCurrent: authority.assertCurrent });
          const start = sandbox.startWorkRunner.bind(sandbox);
          return Object.assign(sandbox, { preparedAcp, startWorkRunner: (input: Parameters<CloudflareSandbox["startWorkRunner"]>[0]) => start({ ...input, resources }) });
        }
        if (!owner) throw new Error("E2B requires its existing Session resource owner");
        // Persist the maintenance wake before a native launch can outlive this request.
        await owner.beforeWorkStart?.(delivery);
        // Cold duplicate dispatch must fail before egress rotates the holder.
        // The current native locator cannot bind its process to that new token.
        if (owner.workLease && !owner.workLease.active) {
          await checkCfWorkLeaseRecovery({ sql, work, storage: owner.storage, scope: delivery, env, assertCurrent: authority.assertCurrent });
        }
        const attempt = environmentWorkSandboxTokenRef({ ...delivery, generation: authority.generation });
        const credential = (sandbox: object | string) => tokens!.relayCredential(
          attempt,
          () => issueSandboxCredential(createSqlEnvironmentWorkSandboxTokenStore(sql), attempt, { scope: "all", egressCaCipher }),
          sandbox,
        );
        const token = (sandbox: object | string) => credential(sandbox).then((issued) => issued.token);
        const sandbox = createE2BSessionSandbox({ env, storage: owner.storage, scope: () => delivery,
          networking: async () => (authority.environment.config as { networking?: SessionNetworking }).networking, fence: () => undefined, relayToken: async () => { throw new Error("Work cannot use a SessionExecution token"); },
          resourceStores: async (scope, generation) => {
            const resources = await materializeCfWorkMemory({ env, sql, scope, generation, assertCurrent: authority.assertCurrent });
            return resources.map(({ fact, mountStoreId }) => {
              const name = fact.path.slice("/mnt/memory/".length);
              if (!fact.path.startsWith("/mnt/memory/") || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name)) throw new Error("E2B Work Memory mount path unsupported");
              return { storeName: name, storeId: mountStoreId, readOnly: fact.access === "read_only" };
            });
          },
          workAuthority: { attempt, async isCurrent() { await authority.assertCurrent(); return true; }, token, credential },
        });
        await sandbox.mountSessionOutputs();
        await applyCloudflareEnvironmentPlainEnv(sandbox, authority.environment.openma?.env);
        const runtime = await sandbox.runtime();
        log({ ...diagnostic, op: "work.e2b.resources.bootstrap", stores: (owner.storage.kv.get("e2b_sandbox_state") as { stores?: unknown } | undefined)?.stores }, "E2B Work mounted resource observation");
        await authority.assertCurrent();
        const preparedAcp = await prepareCloudflareEnvironmentRuntime({ runtime: sandbox, setup, agent: authority.agent, installedHarnesses: inventoryRaw, sessionId: delivery.sessionId, assertCurrent: authority.assertCurrent });
        await authority.assertCurrent();
        return { provider: "e2b" as const, preparedAcp, runtimeHandle: () => runtime.runtimeHandle(), startManagedProcess: async (spec, identity) => {
          stage = "native_start";
          const handle = await startE2BWorkProcess({ runtime, work, sql, delivery, assertCurrent: authority.assertCurrent, spec, identity });
          if (owner.workLease) {
            const holderHash = await sandboxTokenSha256(spec.env.OPENMA_SANDBOX_TOKEN);
            if (!holderHash) throw new Error("Work provider renewal requires its issued holder");
            owner.workLease.register({ runtime, handle, identity,
              ttlMs: sandboxIdlePauseMs((env as Env & { SANDBOX_IDLE_PAUSE_MS?: string }).SANDBOX_IDLE_PAUSE_MS) + SANDBOX_LEASE_MARGIN_MS,
              isCurrent: createCfE2BWorkLeaseAuthority({ sql, work, delivery, generation: authority.generation, holderHash }),
            }, { restored: !handle.created });
            // A durable owner drives maintenance separately: dispatch must not
            // re-run cleanup of an old handle already retired by handoff.
            // Legacy standalone owners retain their synchronous first tick.
            if (owner.beforeWorkStart) await owner.beforeWorkStart(delivery);
            else await owner.workLease.maintain();
          }
          return handle;
        } };
      },
    });
    // The factory compares the presented per-claim secret against the encrypted
    // Work row and reads the pinned Session before any token/provider mutation.
    const result = await dispatcher.dispatch({ ...input, signal: request.signal });
    log({ ...diagnostic, op: "work.dispatch.complete" }, "Work dispatch confirmed");
    return Response.json(result);
  } catch (error) {
    // Do not serialize arbitrary SDK errors: they can carry credentials or bodies.
    const known = ["Work lease recovery requires an already running sandbox with auto-resume disabled", "Work resource owner mismatch"];
    const reason = error instanceof Error && known.includes(error.message) ? error.message : "dispatch_failed";
    logError({ ...diagnostic, op: "work.dispatch.error", stage, reason, error_name: error instanceof Error ? error.name : "UnknownError", origin: error instanceof Error ? error.stack?.split("\n").slice(1, 3).join("\n") : undefined }, "Work dispatch unconfirmed");
    // Dispatch may already have happened. No retry/stop or safe-to-retry claim.
    return Response.json({ error: "Work dispatch unconfirmed" }, { status: 409 });
  }
}

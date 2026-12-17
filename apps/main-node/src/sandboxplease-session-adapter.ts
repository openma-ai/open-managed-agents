// SANDBOX_PROVIDER=sandboxplease: Session sandboxes go through the Sandbox SDK
// v2 SandboxPlease adapter (`@open-managed-agents/sandbox-adapter-sandboxplease/v2`)
// under the shared Session sandbox core.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import { assertLeaseCoversIdle, SANDBOX_LEASE_MARGIN_MS } from "@open-managed-agents/sandbox";
import { optionsFromEnvironment } from "@open-managed-agents/sandbox-adapter-sandboxplease";
import {
  createSandboxPleaseV2Adapter,
  SANDBOXPLEASE_BASE_IMAGE,
} from "@open-managed-agents/sandbox-adapter-sandboxplease/v2";

export async function createNodeSandboxPleaseSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
  idlePauseMs: number,
): Promise<NodeSessionSandboxAdapter> {
  const connection = optionsFromEnvironment(env);
  const leaseMs = positiveMs(env, "SANDBOXPLEASE_IDLE_TIMEOUT_MS") ?? idlePauseMs + SANDBOX_LEASE_MARGIN_MS;
  assertLeaseCoversIdle("SANDBOXPLEASE_IDLE_TIMEOUT_MS", leaseMs, idlePauseMs);
  const maxLifetimeMs = positiveMs(env, "SANDBOXPLEASE_MAX_LIFETIME_MS");
  const adapter = createSandboxPleaseV2Adapter({
    connection,
    leaseMs,
    ...(maxLifetimeMs === undefined ? {} : { maxLifetimeMs }),
  });
  const image = env.SANDBOX_IMAGE?.trim() || SANDBOXPLEASE_BASE_IMAGE;
  return {
    adapter,
    image: (catalogImage) => catalogImage?.reference ?? image,
    keepAliveMs: Math.floor(leaseMs / 3),
  };
}

function positiveMs(env: Readonly<Record<string, string | undefined>>, name: string): number | undefined {
  const value = env[name]?.trim();
  if (!value) return undefined;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new TypeError(`${name} must be a positive integer of milliseconds`);
  return ms;
}

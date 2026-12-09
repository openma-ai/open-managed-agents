// SANDBOX_PROVIDER=mabox: Session sandboxes go through the native Sandbox SDK
// v2 Mabox adapter (`@open-managed-agents/sandbox-adapter-mabox/v2`) under the
// shared Session sandbox core. No external vendor SDK is required.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import { assertLeaseCoversIdle, SANDBOX_LEASE_MARGIN_MS } from "@open-managed-agents/sandbox";
import { optionsFromEnvironment } from "@open-managed-agents/sandbox-adapter-mabox";
import { createMaboxV2Adapter } from "@open-managed-agents/sandbox-adapter-mabox/v2";

export function defaultMaboxLeaseMs(idlePauseMs: number): number {
  return idlePauseMs + SANDBOX_LEASE_MARGIN_MS;
}

export async function createNodeMaboxSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
  idlePauseMs: number,
): Promise<NodeSessionSandboxAdapter> {
  const connection = optionsFromEnvironment(env);
  const explicitLeaseMs = env.MABOX_LEASE_TTL_MS?.trim() ? connection.leaseTtlMs : undefined;
  const leaseMs = explicitLeaseMs ?? defaultMaboxLeaseMs(idlePauseMs);
  assertLeaseCoversIdle("MABOX_LEASE_TTL_MS", leaseMs, idlePauseMs);

  const adapter = createMaboxV2Adapter({
    connection,
    leaseMs,
    maxLifetimeMs: connection.hardTtlMs ?? null,
  });

  return {
    adapter,
    image: (catalogImage) => catalogImage?.reference ?? connection.imageRef,
    keepAliveMs: Math.floor(leaseMs / 3),
  };
}

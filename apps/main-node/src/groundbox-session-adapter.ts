// SANDBOX_PROVIDER=groundbox: Session sandboxes go through the native Sandbox
// SDK v2 Groundbox adapter (`@open-managed-agents/sandbox-adapter-groundbox/v2`)
// under the shared Session sandbox core. `@groundbox/sdk` stays an optional
// peer of the adapter and is loaded on first use; startup checks it resolves.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import { assertLeaseCoversIdle, SANDBOX_LEASE_MARGIN_MS } from "@open-managed-agents/sandbox";
import { optionsFromEnvironment } from "@open-managed-agents/sandbox-adapter-groundbox";
import {
  createGroundboxV2Adapter,
  GROUNDBOX_DEFAULT_IMAGE,
} from "@open-managed-agents/sandbox-adapter-groundbox/v2";

export function defaultGroundboxLeaseMs(idlePauseMs: number): number {
  return idlePauseMs + SANDBOX_LEASE_MARGIN_MS;
}

export function createNodeGroundboxSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
  idlePauseMs: number,
): NodeSessionSandboxAdapter {
  const connection = optionsFromEnvironment(env);
  const explicitLeaseMs = env.GROUNDBOX_TIMEOUT_MINUTES?.trim()
    ? connection.timeoutMinutes * 60_000
    : undefined;
  const leaseMs = explicitLeaseMs ?? defaultGroundboxLeaseMs(idlePauseMs);
  assertLeaseCoversIdle("GROUNDBOX_TIMEOUT_MINUTES", leaseMs, idlePauseMs);
  const adapter = createGroundboxV2Adapter({ connection, leaseMs });
  return {
    adapter,
    image: (catalogImage) => catalogImage?.reference ?? connection.image ?? GROUNDBOX_DEFAULT_IMAGE,
    keepAliveMs: Math.floor(leaseMs / 3),
  };
}

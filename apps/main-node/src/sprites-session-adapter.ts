// SANDBOX_PROVIDER=sprites: Session sandboxes go through the native Sandbox
// SDK v2 Sprites adapter (`@open-managed-agents/managed-runtime-sprites/v2`)
// under the shared Session sandbox core. Sprites boot a fixed preinstalled
// runtime; custom catalog images are rejected before remote allocation.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import {
  assertLeaseCoversIdle,
  rejectSandboxImageSelection,
  SANDBOX_LEASE_MARGIN_MS,
} from "@open-managed-agents/sandbox";
import {
  createSpritesV2Adapter,
  SPRITES_DEFAULT_IMAGE,
} from "@open-managed-agents/managed-runtime-sprites/v2";

export function defaultSpritesLeaseMs(idlePauseMs: number): number {
  return idlePauseMs + SANDBOX_LEASE_MARGIN_MS;
}

export function createNodeSpritesSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
  idlePauseMs: number,
): NodeSessionSandboxAdapter {
  const explicitLeaseMs = positiveMs(env, "SPRITES_LEASE_TTL_MS");
  const leaseMs = explicitLeaseMs ?? defaultSpritesLeaseMs(idlePauseMs);
  assertLeaseCoversIdle("SPRITES_LEASE_TTL_MS", leaseMs, idlePauseMs);
  const token = env.SPRITES_TOKEN?.trim();
  const baseURL = env.SPRITES_API_URL?.trim();
  const adapter = createSpritesV2Adapter({
    ...(token ? { token } : {}),
    ...(baseURL ? { baseURL } : {}),
    leaseMs,
  });
  return {
    adapter,
    image: (catalogImage) => {
      rejectSandboxImageSelection("sprites", catalogImage);
      return SPRITES_DEFAULT_IMAGE;
    },
    keepAliveMs: Math.floor(leaseMs / 3),
  };
}

function positiveMs(env: Readonly<Record<string, string | undefined>>, name: string): number | undefined {
  const value = env[name]?.trim();
  if (!value) return undefined;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new TypeError(`${name} must be a positive integer of milliseconds`);
  }
  return ms;
}

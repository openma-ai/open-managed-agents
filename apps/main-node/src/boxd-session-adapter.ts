// SANDBOX_PROVIDER=boxd: Session sandboxes go through the native Sandbox SDK
// v2 boxd adapter (`@open-managed-agents/sandbox-adapter-boxd/v2`) under the
// shared Session sandbox core. `@boxd-sh/sdk` stays an optional peer of the
// adapter and is loaded on first use; startup checks it resolves.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import { optionsFromEnvironment } from "@open-managed-agents/sandbox-adapter-boxd";
import { BOXD_DEFAULT_IMAGE, createBoxdV2Adapter } from "@open-managed-agents/sandbox-adapter-boxd/v2";

/** keepAlive cadence at exec boundaries. A boxd machine has no lease to
 * renew, so keepAlive only checks that the machine still exists. */
export const BOXD_KEEP_ALIVE_MS = 5 * 60_000;

export function createNodeBoxdSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
): NodeSessionSandboxAdapter {
  const connection = optionsFromEnvironment(env);
  return {
    adapter: createBoxdV2Adapter({ connection }),
    // An Environment-selected catalog image is a boxd snapshot name; else
    // BOXD_SNAPSHOT, else boxd's default Ubuntu image.
    image: (catalogImage) => catalogImage?.reference ?? connection.snapshot ?? BOXD_DEFAULT_IMAGE,
    keepAliveMs: BOXD_KEEP_ALIVE_MS,
  };
}

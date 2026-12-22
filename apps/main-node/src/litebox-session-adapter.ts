// SANDBOX_PROVIDER=litebox / boxlite: Session sandboxes go through the native
// Sandbox SDK v2 LiteBox adapter (`@open-managed-agents/sandbox-adapter-litebox/v2`)
// under the shared Session sandbox core. `@boxlite-ai/boxlite` stays an
// optional peer of the adapter and is loaded on first use; startup checks it resolves.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import {
  createLiteBoxV2Adapter,
  LITEBOX_DEFAULT_IMAGE,
} from "@open-managed-agents/sandbox-adapter-litebox/v2";

/** keepAlive cadence at exec boundaries. Embedded BoxLite boxes have no remote
 * lease to renew, so keepAlive only checks that the box is still running. */
export const LITEBOX_KEEP_ALIVE_MS = 5 * 60_000;

export function createNodeLiteBoxSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
  scratchRoot?: string,
): NodeSessionSandboxAdapter {
  const cpus = env.LITEBOX_CPUS?.trim() ? Number(env.LITEBOX_CPUS) : undefined;
  const memoryMib = env.LITEBOX_MEMORY_MIB?.trim() ? Number(env.LITEBOX_MEMORY_MIB) : undefined;
  const homeDir = env.LITEBOX_HOME_DIR?.trim() || undefined;
  const jailerEnv = env.LITEBOX_JAILER?.trim().toLowerCase();
  const jailerEnabled = jailerEnv === "0" || jailerEnv === "false" ? false : undefined;
  const adapter = createLiteBoxV2Adapter({
    ...(homeDir === undefined ? {} : { homeDir }),
    ...(cpus === undefined ? {} : { cpus }),
    ...(memoryMib === undefined ? {} : { memoryMib }),
    ...(jailerEnabled === undefined ? {} : { jailerEnabled }),
    ...(scratchRoot === undefined ? {} : { scratchRoot }),
  });
  const defaultImage = env.SANDBOX_IMAGE?.trim() || LITEBOX_DEFAULT_IMAGE;
  return {
    adapter,
    image: (catalogImage) => catalogImage?.reference ?? defaultImage,
    keepAliveMs: LITEBOX_KEEP_ALIVE_MS,
  };
}

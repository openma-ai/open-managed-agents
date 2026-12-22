// SANDBOX_PROVIDER=boxrun: Session sandboxes go through the native Sandbox SDK
// v2 BoxRun adapter (`@open-managed-agents/sandbox-adapter-boxrun/v2`) under
// the shared Session sandbox core. No external vendor SDK is required.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import { optionsFromEnvironment } from "@open-managed-agents/sandbox-adapter-boxrun";
import {
  BOXRUN_DEFAULT_IMAGE,
  createBoxRunV2Adapter,
} from "@open-managed-agents/sandbox-adapter-boxrun/v2";

/** keepAlive cadence at exec boundaries. BoxRun boxes have no provider lease
 * to renew, so keepAlive checks GET /boxes/:id. */
export const BOXRUN_KEEP_ALIVE_MS = 5 * 60_000;

export function createNodeBoxRunSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
): NodeSessionSandboxAdapter {
  const connection = optionsFromEnvironment(env);
  const adapter = createBoxRunV2Adapter({ connection });
  return {
    adapter,
    image: (catalogImage) => catalogImage?.reference ?? connection.image ?? BOXRUN_DEFAULT_IMAGE,
    keepAliveMs: BOXRUN_KEEP_ALIVE_MS,
  };
}

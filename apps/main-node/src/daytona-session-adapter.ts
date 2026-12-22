// SANDBOX_PROVIDER=daytona: Session sandboxes go through the native Sandbox
// SDK v2 Daytona adapter (`@open-managed-agents/sandbox-adapter-daytona/v2`)
// under the shared Session sandbox core. `@daytonaio/sdk` stays an optional
// peer of the adapter and is loaded on first use; startup checks it resolves.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import {
  DAYTONA_DEFAULT_IMAGE,
  optionsFromEnvironment,
} from "@open-managed-agents/sandbox-adapter-daytona";
import { createDaytonaV2Adapter } from "@open-managed-agents/sandbox-adapter-daytona/v2";

/** keepAlive cadence at exec boundaries. Renews Daytona sandbox activity via
 * `refreshActivity()`. */
export const DAYTONA_KEEP_ALIVE_MS = 5 * 60_000;

export function createNodeDaytonaSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
): NodeSessionSandboxAdapter {
  const connection = optionsFromEnvironment(env);
  const adapter = createDaytonaV2Adapter({ connection });
  return {
    adapter,
    image: (catalogImage) => catalogImage?.reference ?? connection.image ?? DAYTONA_DEFAULT_IMAGE,
    keepAliveMs: DAYTONA_KEEP_ALIVE_MS,
  };
}

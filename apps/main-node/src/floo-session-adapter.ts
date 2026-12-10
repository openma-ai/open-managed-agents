// SANDBOX_PROVIDER=floo: Session sandboxes go through the native Sandbox SDK
// v2 Floo adapter (`@open-managed-agents/sandbox-adapter-floo/v2`) under the
// shared Session sandbox core. No external vendor SDK is required: the
// adapter speaks Floo's sandbox wire over HTTPS with FLOO_KEY.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import { optionsFromEnvironment } from "@open-managed-agents/sandbox-adapter-floo";
import { createFlooV2Adapter } from "@open-managed-agents/sandbox-adapter-floo/v2";

export async function createNodeFlooSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
  idlePauseMs: number,
): Promise<NodeSessionSandboxAdapter> {
  const connection = optionsFromEnvironment(env);
  const adapter = createFlooV2Adapter({ connection });
  return {
    adapter,
    // An Environment-selected catalog image overrides the process default.
    image: (catalogImage) => catalogImage?.reference ?? connection.imageRef ?? "debian:bookworm-slim",
    // Floo has no idle reclaim to renew; keepAlive is a liveness check.
    keepAliveMs: Math.max(30_000, Math.floor(idlePauseMs / 3)),
  };
}

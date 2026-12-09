import { SESSION_OUTPUTS_PATH } from "@open-managed-agents/runtime-resource-contract";
import {
  withSandboxFactoryCapabilities,
  type SandboxFactory,
  type SandboxPort,
} from "@open-managed-agents/sandbox";

import { sandboxIdlePauseMs, type NodeSessionSandboxAdapter } from "./node-session-sandbox.js";

/**
 * Derives a compatibility `SandboxFactory` view from a pure Sandbox SDK v2
 * `NodeSessionSandboxAdapter`.
 *
 * Official `/v1/sessions` sandboxes go directly through `NodeSessionSandboxes`
 * using the v2 adapter; this thin wrapper ensures legacy `/v1/oma/sessions`
 * (`SessionRegistry`) and callers expecting a `SandboxFactory` work without
 * forcing v2 providers to maintain a separate legacy v1 `sandboxFactory` or
 * `sandboxProvider`.
 */
export function createSandboxFactoryFromV2Adapter(
  sessionAdapter: NodeSessionSandboxAdapter,
): SandboxFactory {
  return withSandboxFactoryCapabilities(
    async (context, environment): Promise<SandboxPort> => {
      const workspaceId = context.workspaceId ?? "default";
      const environmentId = context.environmentId ?? "env_v2_factory";
      const sessionId = context.sessionId;
      const scope = {
        workspaceId,
        environmentId,
        sessionId,
        workId: context.allocationId ?? `v2_factory_${sessionId}`,
      };
      const acquired = await sessionAdapter.adapter.lifecycle.acquire({
        scope,
        plan: {
          from: { image: sessionAdapter.image(context.image) },
          egress: null,
          stores: [],
          outputs: {
            bindingId: `outputs_${sessionId}`,
            mountPath: SESSION_OUTPUTS_PATH,
          },
          idleMs: sandboxIdlePauseMs(environment.SANDBOX_IDLE_PAUSE_MS),
          labels: { workspaceId, sessionId },
        },
        signal: new AbortController().signal,
      });
      if (acquired === "gone") {
        throw new Error(`Sandbox SDK v2 adapter "${sessionAdapter.adapter.name}" returned "gone" on acquire`);
      }
      const { runtime, handle } = acquired;
      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        await sessionAdapter.adapter.lifecycle.release({ scope, handle });
      };
      return new Proxy(runtime, {
        get(target, prop) {
          if (prop === "destroy") return release;
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    { allocationIsolation: true },
  );
}

// SANDBOX_PROVIDER=opensandbox: Session sandboxes go through the native Sandbox
// SDK v2 OpenSandbox adapter (`@open-managed-agents/sandbox-adapter-opensandbox/v2`)
// under the shared Session sandbox core. `@alibaba-group/opensandbox` stays an
// optional peer of the adapter and is loaded on first use; startup checks that
// it resolves.
import type { NodeSessionSandboxAdapter } from "@open-managed-agents/control-plane-node";
import { assertLeaseCoversIdle, SANDBOX_LEASE_MARGIN_MS } from "@open-managed-agents/sandbox";
import { optionsFromEnvironment } from "@open-managed-agents/sandbox-adapter-opensandbox";
import {
  createOpenSandboxV2Adapter,
  SandboxAssemblyError,
  type OpenSandboxBackend,
  type OpenSandboxEgressMode,
  type OpenSandboxV2AdapterOptions,
} from "@open-managed-agents/sandbox-adapter-opensandbox/v2";

export function defaultOpenSandboxLeaseMs(idlePauseMs: number): number {
  return idlePauseMs + SANDBOX_LEASE_MARGIN_MS;
}

function parseBooleanFlag(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: boolean,
): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new TypeError(`${name} must be true, false, 1, or 0`);
}

function positiveMs(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): number | undefined {
  const value = env[name]?.trim();
  if (value === undefined || value === "") return undefined;
  const ms = Number(value);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new TypeError(`${name} must be a positive integer of milliseconds`);
  }
  return ms;
}

function egressModeFrom(env: Readonly<Record<string, string | undefined>>): OpenSandboxEgressMode {
  const raw = env.OPENSANDBOX_EGRESS_MODE?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "gateway") return "gateway";
  if (raw === "native") return "native";
  throw new TypeError("OPENSANDBOX_EGRESS_MODE must be gateway or native");
}

function deploymentIdFrom(env: Readonly<Record<string, string | undefined>>): string {
  const explicit = env.OPENSANDBOX_DEPLOYMENT_ID;
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    if (!trimmed) throw new TypeError("OPENSANDBOX_DEPLOYMENT_ID must not be empty");
    return trimmed;
  }
  return "default";
}

export function createNodeOpenSandboxSessionAdapter(
  env: Readonly<Record<string, string | undefined>>,
  idlePauseMs: number,
  options: { load?: OpenSandboxV2AdapterOptions["load"] } = {},
): NodeSessionSandboxAdapter {
  const connection = optionsFromEnvironment(env);
  const backend = connection.runtime as OpenSandboxBackend | undefined;
  if (backend === undefined) {
    throw new TypeError(
      "OPENSANDBOX_RUNTIME is required with SANDBOX_PROVIDER=opensandbox (docker, kubernetes, or fast)",
    );
  }
  if (backend === "fast" && !connection.templateId) {
    throw new TypeError("OPENSANDBOX_RUNTIME=fast requires OPENSANDBOX_TEMPLATE_ID");
  }

  const egressMode = egressModeFrom(env);
  if (egressMode === "native") {
    throw new SandboxAssemblyError(
      "OPENSANDBOX_EGRESS_MODE=native requires a deployment composition supplying SandboxEgressDepsPort.secrets and host-scoped Substitution.hosts; main-node currently composes OpenMA gateway substitution (OPENSANDBOX_EGRESS_MODE=gateway)",
    );
  }

  const explicitLeaseMs = env.OPENSANDBOX_TIMEOUT_SECONDS?.trim()
    ? connection.timeoutSeconds * 1000
    : undefined;
  const leaseMs = explicitLeaseMs ?? Math.max(connection.timeoutSeconds * 1000, defaultOpenSandboxLeaseMs(idlePauseMs));
  assertLeaseCoversIdle("OPENSANDBOX_TIMEOUT_SECONDS", leaseMs, idlePauseMs);

  const maxLifetimeMs = positiveMs(env, "OPENSANDBOX_MAX_LIFETIME_MS") ?? null;
  const networkEnforcement = parseBooleanFlag(env, "OPENSANDBOX_NETWORK_ENFORCEMENT", true);
  const environmentSnapshots = parseBooleanFlag(env, "OPENSANDBOX_ENVIRONMENT_SNAPSHOTS", backend !== "fast");
  if (backend === "fast" && env.OPENSANDBOX_ENVIRONMENT_SNAPSHOTS?.trim().toLowerCase() === "true") {
    throw new SandboxAssemblyError("OpenSandbox Fast backend does not support environment snapshots");
  }

  const adapter = createOpenSandboxV2Adapter({
    connection,
    backend,
    deploymentId: deploymentIdFrom(env),
    leaseMs,
    maxLifetimeMs,
    egressMode,
    networkEnforcement,
    environmentSnapshots,
    ...(options.load === undefined ? {} : { load: options.load }),
  });

  return {
    adapter,
    image: (catalogImage) => {
      if (backend === "fast") {
        if (catalogImage !== undefined) {
          throw new Error("OPENSANDBOX_RUNTIME=fast cannot honour a per-environment sandbox image");
        }
        return connection.templateId!;
      }
      return catalogImage?.reference ?? connection.image;
    },
    keepAliveMs: Math.floor(leaseMs / 3),
  };
}

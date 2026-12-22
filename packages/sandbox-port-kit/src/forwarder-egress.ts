// createForwarderEgress (design §0.2): policy first, Vault second. The
// provider firewall (when the vendor can apply one at runtime) carries the
// policy; the in-sandbox forwarder carries Vault substitutions AND enforces
// `limited` networking on HTTP/HTTPS with 403 naming blocked hosts + audit
// logs. Providers lacking non-bypassable network enforcement never silently
// pass through `limited` networking without explicit signaling or fail-closed
// rejection (#295).

import type { EgressPolicy, SandboxEgressPort, SandboxPort } from "@open-managed-agents/sandbox";
import type { RuntimeResourceFence, RuntimeResourceScope } from "@open-managed-agents/runtime-resource-contract";
import { clearSandboxEgress, prepareSandboxEgress, type RelayNetworkingPolicy } from "@open-managed-agents/sandbox-egress";
import { attemptOfFence } from "@open-managed-agents/session-runtime/session-sandbox-fence";
import { compileFirewall } from "./firewall";
import type { SandboxEgressDepsPort, SandboxVendorPort } from "./ports";
import { v1FileView } from "./sync-storage";

/** Thrown when `limited` environment networking is requested on a sandbox
 * provider lacking non-bypassable sandbox-layer network enforcement. */
export class LimitedNetworkingUnsupportedError extends Error {
  override readonly name = "LimitedNetworkingUnsupportedError";
}

function toRelayNetworkingPolicy(
  policy: EgressPolicy | null,
  channels: readonly string[],
): RelayNetworkingPolicy | undefined {
  if (!policy || policy.networking.type !== "limited") return undefined;
  return {
    type: "limited",
    allowedHosts: [...policy.networking.hosts],
    packageHosts: [...policy.networking.packageSources],
    mcpHosts: [...policy.networking.mcpHosts],
    channelHosts: [...new Set(channels.map((h) => h.trim().toLowerCase()).filter(Boolean))].sort(),
  };
}

/**
 * The token is delivered through a one-use 0600 binding file; the relay
 * reads it into memory and immediately deletes the file. The CA key is not
 * on tmpfs. The loopback port is stable for the sandbox (18080 in isolated
 * networks, allocated per local Session), so inherited proxies survive restart.
 * The relay bundle is embedded in sandbox-egress, so Workers hosts install
 * it too; the sandbox image needs `node`.
 */
export function createForwarderEgress<R extends object>(
  vendor: SandboxVendorPort<R>,
  deps: SandboxEgressDepsPort,
): SandboxEgressPort<R> {
  const views = new WeakMap<R, SandboxPort>();
  const view = (runtime: R) => {
    const own = vendor.asSandboxPort?.(runtime);
    if (own !== undefined) return own;
    let port = views.get(runtime);
    if (port === undefined) {
      port = v1FileView(vendor, runtime);
      views.set(runtime, port);
    }
    return port;
  };
  const configure = async (input: {
    runtime: R;
    scope: RuntimeResourceScope;
    fence: RuntimeResourceFence;
    policy: EgressPolicy | null;
    signal: AbortSignal;
  }) => {
    input.signal.throwIfAborted();
    const isLimited = input.policy?.networking.type === "limited";
    const substitutions = input.policy?.substitutions ?? [];
    const channels = [...(await deps.channels?.(input.scope) ?? [])];
    const gatewayHosts = substitutions.length === 0 ? [] : [new URL(deps.gateway.endpoint.url).hostname];
    const firewallRules = compileFirewall(input.policy, {
      gateway: { hosts: gatewayHosts, ...(deps.gateway.endpoint.fixedIps === undefined ? {} : { fixedIps: deps.gateway.endpoint.fixedIps }) },
      channels,
    });
    const enforced = vendor.networkEnforcement === "enforced" || vendor.applyFirewall !== undefined;
    if (vendor.applyFirewall !== undefined) {
      await vendor.applyFirewall(input.runtime, firewallRules);
    } else if (isLimited && !enforced) {
      const enforcement = vendor.networkEnforcement === "advisory" ? "advisory" : "unsupported";
      const message = "Sandbox provider does not enforce limited networking at the network layer (no applyFirewall or native network isolation); proxy environment variables alone are advisory and can be bypassed by direct sockets";
      if (deps.onUnsupportedLimitedNetworking !== undefined) {
        await deps.onUnsupportedLimitedNetworking({ scope: input.scope, enforcement, message });
      } else if (deps.failOnUnsupportedLimitedNetworking === true) {
        throw new LimitedNetworkingUnsupportedError(message);
      }
    }
    const relayNetworking = toRelayNetworkingPolicy(input.policy, channels);
    if (substitutions.length === 0) {
      if (isLimited && deps.relayForLimitedNetworking === true && relayNetworking !== undefined) {
        try {
          await prepareSandboxEgress({
            sandbox: view(input.runtime),
            scope: {
              workspaceId: input.scope.workspaceId,
              sessionId: input.scope.sessionId,
              vaultIds: [],
            },
            relay: { endpoint: deps.gateway.endpoint.url },
            networking: relayNetworking,
            issueToken: async () => "",
            placeholders: async () => ({}),
          });
        } catch (error) {
          // If an enforced provider firewall is already active (e.g., E2B or
          // OpenSandbox running a minimal Python/Alpine image without Node),
          // keep running under the enforced firewall with an explicit warning.
          // On non-enforced providers, propagate the error fail-closed.
          if (!enforced) throw error;
          await deps.warn?.(
            `sandbox_networking_relay_unavailable: provider firewall remains active, but policy-only HTTP proxy relay could not start (${error instanceof Error ? error.message : String(error)})`,
            input.scope,
          );
        }
        input.signal.throwIfAborted();
        return;
      }
      await clearSandboxEgress(view(input.runtime));
      return;
    }
    const placeholders = Object.fromEntries(substitutions.map((item) => [item.envName, item.placeholder]));
    await prepareSandboxEgress({
      sandbox: view(input.runtime),
      scope: {
        workspaceId: input.scope.workspaceId,
        sessionId: input.scope.sessionId,
        vaultIds: [...new Set(substitutions.map((item) => item.credentialId))],
      },
      relay: { endpoint: deps.gateway.endpoint.url },
      ...(relayNetworking === undefined ? {} : { networking: relayNetworking }),
      issueToken: async () => {
        const target = {
          scope: input.scope,
          attempt: attemptOfFence(input.fence),
          sandbox: await vendor.sandboxIdentity?.(input.runtime) ?? input.runtime,
        };
        if (deps.gateway.issueEgressCredential !== undefined) {
          const issued = await deps.gateway.issueEgressCredential(target);
          if (!issued.egressCaCert) throw new Error("Sandbox credential relay requires a per-attempt egress CA certificate");
          return { token: issued.token, egressCaCert: issued.egressCaCert };
        }
        return deps.gateway.issueToken(target);
      },
      placeholders: async () => placeholders,
    });
    input.signal.throwIfAborted();
  };
  return {
    attach: configure,
    async update(input) {
      await configure({ ...input, signal: new AbortController().signal });
    },
    async revoke(input) {
      await clearSandboxEgress(view(input.runtime));
    },
  };
}

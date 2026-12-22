// OpenSandbox outbound NetworkPolicy translation and opt-in native Credential
// Vault egress (Sandbox SDK v2 `native.egress`).
//
// Security and custody boundaries:
// - Default deployment mode is OpenMA gateway substitution (`egressMode: "gateway"`),
//   where `native.egress` is omitted and `createSandboxPorts` composes
//   `createForwarderEgress` so plaintext credentials never leave the control plane.
// - Opt-in `egressMode: "native"` pushes inline credentials into OpenSandbox's
//   sandbox-scoped Credential Vault (provider custody) for the execution lifetime
//   and revokes them explicitly before snapshot, pause, and teardown.
// - OpenSandbox's inline Credential Vault does not enforce credential TTL or
//   refresh and evaluates bindings independently, so expiring credentials
//   (`expiresAt !== null`) and multiple substitutions per policy are rejected
//   fail-closed rather than silently degraded.
// - OpenSandbox's `patchEgressRules` / `deleteEgressRules` preserve the
//   creation-time `defaultAction`, so runtime attempts to flip `defaultAction`
//   (for example narrowing `allow` -> `deny`) fail closed instead of pretending
//   the allowlist is enforced.

import { createHash } from "node:crypto";
import type {
  Credential,
  CredentialBinding,
  CredentialSubstitutionSurface,
  CredentialVaultPatchRequest,
  CredentialVaultState,
  NetworkPolicy,
  NetworkRule,
} from "@alibaba-group/opensandbox";
import {
  RetryableSandboxError,
  SandboxGoneError,
  type EgressPolicy,
  type SandboxEgressPort,
  type Substitution,
} from "@open-managed-agents/sandbox";
import {
  allowsHost,
  compileFirewall,
  normalizeHostPattern,
  type FirewallRules,
} from "@open-managed-agents/sandbox-port-kit/firewall";
import {
  SandboxAssemblyError,
  type SandboxEgressDepsPort,
} from "@open-managed-agents/sandbox-port-kit/ports";
import { OpenSandbox, statusCode } from "./opensandbox";

type ResourceScope = Parameters<SandboxEgressPort<OpenSandbox>["attach"]>[0]["scope"];

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const IPV4_OR_CIDR = /^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/u;
const IPV6_OR_CIDR = /^[0-9a-fA-F:]+(?:\/\d{1,3})?$/u;

function isLoopbackDenyEntry(entry: string): boolean {
  const lower = entry.toLowerCase();
  return lower.startsWith("127.") || lower === "::1" || lower === "::1/128" || lower === "localhost";
}

function isIpOrCidr(value: string): boolean {
  if (IPV4_OR_CIDR.test(value)) return true;
  return value.includes(":") && IPV6_OR_CIDR.test(value);
}

function normalizeChannelTarget(value: string): string {
  const trimmed = value.trim();
  if (isIpOrCidr(trimmed)) {
    if (trimmed.includes("/")) return trimmed;
    return trimmed.includes(":") ? `${trimmed}/128` : `${trimmed}/32`;
  }
  return normalizeHostPattern(trimmed);
}

/** Translates OpenMA's provider-neutral FirewallRules into an OpenSandbox
 * `NetworkPolicy`. Cloud metadata destinations are placed first as explicit
 * deny rules even under unrestricted (`open`) networking; loopback entries are
 * omitted so in-sandbox loopback services (execd, stdio relay, forwarder) keep
 * working. */
export function openSandboxNetworkPolicy(
  rules: FirewallRules,
  extraChannels: readonly string[] = [],
): NetworkPolicy {
  const denyTargets: string[] = [];
  const denySet = new Set<string>();
  for (const entry of rules.denyAlways) {
    if (isLoopbackDenyEntry(entry)) continue;
    const normalized = entry.toLowerCase();
    if (!denySet.has(normalized)) {
      denySet.add(normalized);
      denyTargets.push(entry);
    }
  }
  const denyRules: NetworkRule[] = denyTargets.map((target) => ({ action: "deny", target }));
  if (rules.mode === "open") {
    return { defaultAction: "allow", egress: denyRules };
  }
  const allowSet = new Set<string>();
  for (const host of rules.allowHosts) {
    const normalized = normalizeHostPattern(host);
    if (!denySet.has(normalized)) allowSet.add(normalized);
  }
  for (const channel of extraChannels) {
    const normalized = normalizeChannelTarget(channel);
    if (!denySet.has(normalized.toLowerCase())) allowSet.add(normalized);
  }
  for (const cidr of rules.allowCidrs) {
    if (!denySet.has(cidr.toLowerCase())) allowSet.add(cidr);
  }
  const allowRules: NetworkRule[] = [...allowSet]
    .sort()
    .map((target) => ({ action: "allow", target }));
  return {
    defaultAction: "deny",
    egress: [...denyRules, ...allowRules],
  };
}

function mapNetworkError(operation: string, error: unknown): Error {
  if (error instanceof RetryableSandboxError || error instanceof SandboxGoneError) return error;
  const code = statusCode(error);
  if (code === 404) return new SandboxGoneError(`OpenSandbox ${operation} failed (HTTP 404)`);
  if (code === 429 || code === 502 || code === 503 || code === 504) {
    return new RetryableSandboxError(`OpenSandbox ${operation} failed (HTTP ${code})`, 1_000);
  }
  return error instanceof Error ? error : new Error(`OpenSandbox ${operation} failed`);
}

/** Reconciles an OpenSandbox runtime's live egress policy against compiled
 * `FirewallRules`. Fails closed if `defaultAction` would have to change
 * (OpenSandbox `patchRules` / `deleteRules` preserve `defaultAction`), deletes
 * removed targets first so narrowing takes effect immediately, and patches
 * required deny + allow rules. */
export async function applyOpenSandboxFirewall(
  runtime: OpenSandbox,
  rules: FirewallRules,
  extraChannels: readonly string[] = [],
): Promise<void> {
  const desired = openSandboxNetworkPolicy(rules, extraChannels);
  const desiredAction = desired.defaultAction ?? "deny";
  let current: NetworkPolicy;
  try {
    current = await runtime.getEgressPolicy();
  } catch (error) {
    throw mapNetworkError("egress policy read", error);
  }
  const currentAction = current.defaultAction ?? "deny";
  if (currentAction !== desiredAction) {
    throw new Error(
      `OpenSandbox cannot change egress defaultAction (${currentAction} -> ${desiredAction}) at runtime; recreate the sandbox with matching networking policy`,
    );
  }
  const desiredRules = desired.egress ?? [];
  const desiredTargets = new Set(
    desiredRules
      .map((rule) => (typeof rule.target === "string" ? rule.target.toLowerCase() : ""))
      .filter((target) => target.length > 0),
  );
  const staleTargets: string[] = [];
  for (const existing of current.egress ?? []) {
    if (typeof existing.target !== "string" || existing.target.length === 0) continue;
    if (!desiredTargets.has(existing.target.toLowerCase())) {
      staleTargets.push(existing.target);
    }
  }
  try {
    if (staleTargets.length > 0) {
      await runtime.deleteEgressRules(staleTargets);
    }
    if (desiredRules.length > 0) {
      await runtime.patchEgressRules(desiredRules);
    }
  } catch (error) {
    throw mapNetworkError("egress policy update", error);
  }
}

interface NativeVaultRuntimeState {
  /** Placeholder env names set by native egress (never plaintext secret values). */
  placeholderEnvNames: string[];
  /** Non-secret policy metadata used to re-provision after a live checkpoint snapshot. */
  active?: {
    scope: ResourceScope;
    policy: EgressPolicy;
    substitution: Substitution;
  };
}

export interface OpenSandboxNativeVaultController {
  /** Returns the `native.egress` factory wired into `SandboxAdapterPort`. */
  egressFactory(): NonNullable<NonNullable<import("@open-managed-agents/sandbox-port-kit/ports").SandboxAdapterPort<OpenSandbox>["native"]>["egress"]>;
  /** Revokes any Credential Vault on `runtime` before taking a snapshot.
   * When `reattachAfter` is true and an active execution binding exists on this
   * runtime, returns a callback that re-reads secrets and restores the vault
   * once the snapshot completes; otherwise revocation is permanent. */
  revokeBeforeSnapshot(
    runtime: OpenSandbox,
    options: { reattachAfter: boolean; signal?: AbortSignal },
  ): Promise<() => Promise<void>>;
  /** Permanently revokes any Credential Vault and clears placeholder env vars
   * before pause or teardown. */
  revokeForTeardown(runtime: OpenSandbox): Promise<void>;
}

function vaultResourceNames(credentialId: string): { credentialName: string; bindingName: string } {
  const digest = createHash("sha256").update(credentialId).digest("hex").slice(0, 16);
  return {
    credentialName: `oma-cred-${digest}`,
    bindingName: `oma-bind-${digest}`,
  };
}

function validateNativeSubstitution(
  substitution: Substitution,
  firewall: FirewallRules,
): { hosts: string[]; surfaces: CredentialSubstitutionSurface[] } {
  if (typeof substitution.credentialId !== "string" || substitution.credentialId.trim() === "") {
    throw new Error("OpenSandbox native Credential Vault requires a non-empty credentialId");
  }
  if (!ENV_NAME_PATTERN.test(substitution.envName)) {
    throw new Error(`OpenSandbox native Credential Vault received invalid envName: ${JSON.stringify(substitution.envName)}`);
  }
  if (typeof substitution.placeholder !== "string" || substitution.placeholder.length === 0) {
    throw new Error(`OpenSandbox native Credential Vault requires a non-empty placeholder for ${substitution.envName}`);
  }
  if (!Array.isArray(substitution.hosts) || substitution.hosts.length === 0) {
    throw new Error(
      `OpenSandbox native Credential Vault requires explicit host-scoped bindings for ${substitution.envName}; empty hosts are rejected`,
    );
  }
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const rawHost of substitution.hosts) {
    if (isIpOrCidr(rawHost.trim())) {
      throw new Error(`OpenSandbox native Credential Vault does not accept IP literal host ${JSON.stringify(rawHost)}`);
    }
    const normalized = normalizeHostPattern(rawHost);
    const probeHost = normalized.startsWith("*.") ? `probe.${normalized.slice(2)}` : normalized;
    if (!allowsHost(firewall, probeHost)) {
      throw new Error(
        `OpenSandbox native Credential Vault refused host ${JSON.stringify(normalized)} outside the active network policy`,
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      hosts.push(normalized);
    }
  }
  const surfaces: CredentialSubstitutionSurface[] = [];
  if (substitution.inject.header) surfaces.push("header");
  if (substitution.inject.body) surfaces.push("body");
  if (surfaces.length === 0) {
    throw new Error(
      `OpenSandbox native Credential Vault requires header and/or body injection surface for ${substitution.envName}`,
    );
  }
  return { hosts, surfaces };
}

function buildVaultEntries(
  substitution: Substitution,
  hosts: string[],
  surfaces: CredentialSubstitutionSurface[],
  secretValue: string,
): { credential: Credential; binding: CredentialBinding } {
  const { credentialName, bindingName } = vaultResourceNames(substitution.credentialId);
  const credential: Credential = {
    name: credentialName,
    source: { type: "inline", value: secretValue },
  };
  const binding: CredentialBinding = {
    name: bindingName,
    match: { schemes: ["https"], hosts },
    auth: {
      type: "passthrough",
      substitutions: [
        {
          credential: credentialName,
          placeholder: substitution.placeholder,
          in: surfaces,
        },
      ],
    },
  };
  return { credential, binding };
}

async function upsertVault(
  runtime: OpenSandbox,
  credential: Credential,
  binding: CredentialBinding,
): Promise<CredentialVaultState> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let existing: CredentialVaultState | null = null;
    try {
      existing = await runtime.getCredentialVault();
    } catch (error) {
      if (statusCode(error) !== 404) throw mapNetworkError("credential vault read", error);
    }
    if (existing === null) {
      try {
        return await runtime.createCredentialVault({
          credentials: [credential],
          bindings: [binding],
        });
      } catch (error) {
        if (statusCode(error) === 409 && attempt === 0) continue;
        throw mapNetworkError("credential vault create", error);
      }
    }
    const existingCreds = new Set(existing.credentials.map((item) => item.name));
    const existingBinds = new Set(existing.bindings.map((item) => item.name));
    const deleteCreds = [...existingCreds].filter((name) => name !== credential.name);
    const deleteBinds = [...existingBinds].filter((name) => name !== binding.name);
    const patch: CredentialVaultPatchRequest = {
      expectedRevision: existing.revision,
      credentials: {
        ...(existingCreds.has(credential.name) ? { replace: [credential] } : { add: [credential] }),
        ...(deleteCreds.length > 0 ? { delete: deleteCreds } : {}),
      },
      bindings: {
        ...(existingBinds.has(binding.name) ? { replace: [binding] } : { add: [binding] }),
        ...(deleteBinds.length > 0 ? { delete: deleteBinds } : {}),
      },
    };
    try {
      return await runtime.patchCredentialVault(patch);
    } catch (error) {
      // OSEP-0022: 412 means another writer advanced the revision; re-read and retry once.
      if (statusCode(error) === 412 && attempt === 0) continue;
      throw mapNetworkError("credential vault patch", error);
    }
  }
  throw new Error("OpenSandbox credential vault update conflicted after retry");
}

async function deleteVaultIdempotent(runtime: OpenSandbox): Promise<void> {
  try {
    await runtime.deleteCredentialVault();
  } catch (error) {
    if (statusCode(error) === 404) return;
    throw mapNetworkError("credential vault delete", error);
  }
}

export function createOpenSandboxNativeVaultController(options: {
  channels: readonly string[];
  networkEnforcement: boolean;
}): OpenSandboxNativeVaultController {
  const states = new WeakMap<OpenSandbox, NativeVaultRuntimeState>();
  let boundDeps: SandboxEgressDepsPort | undefined;

  const clearPlaceholders = async (runtime: OpenSandbox, state: NativeVaultRuntimeState | undefined) => {
    if (!state || state.placeholderEnvNames.length === 0) return;
    await runtime.setEnvVars(Object.fromEntries(state.placeholderEnvNames.map((name) => [name, ""])));
    state.placeholderEnvNames = [];
  };

  const applyNativeVault = async (
    deps: SandboxEgressDepsPort,
    input: {
      runtime: OpenSandbox;
      scope: ResourceScope;
      policy: EgressPolicy | null;
      signal: AbortSignal;
    },
  ): Promise<void> => {
    input.signal.throwIfAborted();
    if (deps.secrets === undefined) {
      throw new SandboxAssemblyError(
        "OpenSandbox native Credential Vault egress requires SandboxEgressDepsPort.secrets.read",
      );
    }
    const channels = [...(await deps.channels?.(input.scope) ?? [])];
    const firewall = compileFirewall(
      input.policy === null ? null : { ...input.policy, substitutions: [] },
      { gateway: { hosts: [] }, channels },
    );
    if (options.networkEnforcement) {
      await applyOpenSandboxFirewall(input.runtime, firewall, options.channels);
    }
    input.signal.throwIfAborted();

    const state = states.get(input.runtime) ?? { placeholderEnvNames: [] };
    states.set(input.runtime, state);
    const substitutions = input.policy?.substitutions ?? [];
    if (substitutions.length > 1) {
      throw new Error(
        `OpenSandbox native Credential Vault currently supports at most one substitution per policy (received ${substitutions.length}); use gateway egress mode for multiple substitutions`,
      );
    }
    if (substitutions.length === 0) {
      state.active = undefined;
      await clearPlaceholders(input.runtime, state);
      await deleteVaultIdempotent(input.runtime);
      return;
    }

    const substitution = substitutions[0]!;
    const { hosts, surfaces } = validateNativeSubstitution(substitution, firewall);
    const secret = await deps.secrets.read(substitution.credentialId);
    input.signal.throwIfAborted();
    if (secret.expiresAt !== null) {
      throw new Error(
        `OpenSandbox native Credential Vault does not support expiring credentials (credentialId=${substitution.credentialId}); use gateway egress mode for expiring or refreshable credentials`,
      );
    }
    if (typeof secret.value !== "string" || secret.value.length === 0) {
      throw new Error(
        `OpenSandbox native Credential Vault received an empty secret for credentialId=${substitution.credentialId}`,
      );
    }
    const { credential, binding } = buildVaultEntries(substitution, hosts, surfaces, secret.value);
    await upsertVault(input.runtime, credential, binding);
    if (input.signal.aborted) {
      await deleteVaultIdempotent(input.runtime).catch(() => undefined);
      input.signal.throwIfAborted();
    }
    const envUpdates: Record<string, string> = {};
    for (const previous of state.placeholderEnvNames) {
      if (previous !== substitution.envName) envUpdates[previous] = "";
    }
    envUpdates[substitution.envName] = substitution.placeholder;
    await input.runtime.setEnvVars(envUpdates);
    state.placeholderEnvNames = [substitution.envName];
    state.active = { scope: input.scope, policy: input.policy!, substitution };
  };

  return {
    egressFactory() {
      return (deps: SandboxEgressDepsPort) => {
        if (deps.secrets === undefined) {
          throw new SandboxAssemblyError(
            "OpenSandbox native Credential Vault egress requires SandboxEgressDepsPort.secrets.read; use gateway mode (default) when plaintext secret lookup is not composed",
          );
        }
        boundDeps = deps;
        const port: SandboxEgressPort<OpenSandbox> = {
          async attach(input) {
            await applyNativeVault(deps, input);
          },
          async update(input) {
            await applyNativeVault(deps, {
              runtime: input.runtime,
              scope: input.scope,
              policy: input.policy,
              signal: new AbortController().signal,
            });
          },
          async revoke(input) {
            const state = states.get(input.runtime);
            if (state !== undefined) {
              state.active = undefined;
              await clearPlaceholders(input.runtime, state);
            }
            await deleteVaultIdempotent(input.runtime);
          },
        };
        return { port };
      };
    },

    async revokeBeforeSnapshot(runtime, opts) {
      opts.signal?.throwIfAborted();
      const state = states.get(runtime);
      const savedActive = opts.reattachAfter ? state?.active : undefined;
      if (!opts.reattachAfter && state !== undefined) {
        state.active = undefined;
        await clearPlaceholders(runtime, state);
      }
      // Always delete the sandbox vault before snapshotting, even if this
      // control-plane process restarted after the vault was created.
      await deleteVaultIdempotent(runtime);
      let restored = false;
      return async () => {
        if (restored || !opts.reattachAfter || savedActive === undefined || boundDeps === undefined) return;
        restored = true;
        await applyNativeVault(boundDeps, {
          runtime,
          scope: savedActive.scope,
          policy: savedActive.policy,
          signal: opts.signal ?? new AbortController().signal,
        });
      };
    },

    async revokeForTeardown(runtime) {
      const state = states.get(runtime);
      if (state !== undefined) {
        state.active = undefined;
        await clearPlaceholders(runtime, state);
      }
      await deleteVaultIdempotent(runtime);
    },
  };
}

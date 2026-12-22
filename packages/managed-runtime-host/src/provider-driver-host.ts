import type {
  ManagedRuntimeProviderDriverPort,
  ManagedRuntimeProviderPlacement,
  RuntimeEnvironmentExtensionPort,
} from "@open-managed-agents/runtime-resource-contract";

import {
  createManagedRuntimeHost,
  type ManagedRuntimeHost,
  type ManagedRuntimeHostDependencies,
} from "./host";
import { createManagedRuntimeProviderRegistry } from "./provider-driver-registry";
import { resolveRuntimeEnvironmentProfile } from "./runtime-environment-extension";

export interface ManagedRuntimeProviderHostOptions
  extends Pick<
    ManagedRuntimeHostDependencies,
    | "ownerId"
    | "heartbeatIntervalMs"
    | "checkpointIntervalMs"
    | "claims"
    | "orphans"
    | "scheduler"
  > {
  driver: ManagedRuntimeProviderDriverPort;
  placement: ManagedRuntimeProviderPlacement;
  /** Environment/operator values interpreted only by the selected driver.
   * SDK clients and installation-level constructor options remain inside the
   * adapter factory that created `driver`. */
  providerConfig: Readonly<Record<string, unknown>>;
  /** Optional OpenMA CMA extension hook for plain `env` + Vault `environment_variable`
   * egress binding without altering Anthropic's public `Environment` schema. */
  environmentExtension?: RuntimeEnvironmentExtensionPort;
}

/** Project one dynamically selected provider driver into the ordinary
 * ManagedRuntimeHost state machine. Capability admission happens before the
 * driver's create hook; provider resources are then claim-checked and published by
 * exactly the same host logic as preinstalled Node/Cloudflare compositions. */
export function createManagedRuntimeProviderHost(
  options: ManagedRuntimeProviderHostOptions,
): ManagedRuntimeHost {
  const registry = createManagedRuntimeProviderRegistry({
    drivers: [options.driver],
  });
  const provider = options.driver.descriptor().provider;

  return {
    async run(input) {
      const resolvedExtension = options.environmentExtension === undefined
        ? undefined
        : await options.environmentExtension.resolve({
            scope: input.scope,
            profile: input.profile,
            ...(input.session === undefined ? {} : { session: input.session }),
          });
      const resolvedEnv = resolveRuntimeEnvironmentProfile(
        input.profile,
        resolvedExtension,
      );
      const effectiveProfile = resolvedEnv.profile;
      const admissionProfile = input.session?.resources.some(
        (resource) => resource.type === "github_repository",
      )
        ? {
            ...effectiveProfile,
            credentialEgress: { requirement: "required" as const },
          }
        : effectiveProfile;
      const selection = await registry.prepare({
        provider,
        placement: options.placement,
        scope: input.scope,
        profile: admissionProfile,
        providerConfig: options.providerConfig,
      });
      const resources = selection.resources;
      const host = createManagedRuntimeHost({
        ownerId: options.ownerId,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        ...(options.checkpointIntervalMs === undefined ? {} : { checkpointIntervalMs: options.checkpointIntervalMs }),
        claims: options.claims,
        orphans: options.orphans,
        sandbox: resources.sandbox,
        workspace: resources.workspace,
        outputs: resources.outputs,
        harnessDriver: resources.harnessDriver,
        ...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
        ...(resources.runtimeCheckpoint === undefined
          ? {}
          : { runtimeCheckpoint: resources.runtimeCheckpoint }),
        ...(resources.credentialEgress === undefined
          ? {}
          : { credentialEgress: resources.credentialEgress }),
        ...(resources.sessionInputs === undefined
          ? {}
          : { sessionInputs: resources.sessionInputs }),
      });
      return host.run({ ...input, profile: effectiveProfile });
    },
  };
}

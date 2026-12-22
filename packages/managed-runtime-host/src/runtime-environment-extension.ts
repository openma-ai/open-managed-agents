import {
  validateEnvironmentVaultEnvConflicts,
  validatePlainEnvironmentVars,
} from "@open-managed-agents/domain/env-vars";
import type {
  CredentialEgressRequirement,
  ManagedRuntimeProfile,
  RuntimeEnvironmentExtensionContext,
  RuntimeEnvironmentExtensionPort,
  RuntimeEnvironmentVariablesExtension,
} from "@open-managed-agents/runtime-resource-contract";

export interface RuntimeEnvironmentExtensionOptions {
  /** Static plain env map or per-run resolver (e.g. from Environment `_oma.env`). */
  plainEnv?:
    | Readonly<Record<string, string>>
    | ((
        context: RuntimeEnvironmentExtensionContext,
      ) =>
        | Readonly<Record<string, string>>
        | undefined
        | Promise<Readonly<Record<string, string>> | undefined>);
  /** Static list or per-run resolver of attached Vault `environment_variable`
   * `secret_name` and `cap_cli` bootstrap env names. */
  vaultEnvNames?:
    | readonly string[]
    | ((
        context: RuntimeEnvironmentExtensionContext,
      ) => readonly string[] | Promise<readonly string[]>);
  /** Explicit Vault egress requirement override. Omitted auto-escalates to
   * `"required"` whenever `vaultEnvNames` is non-empty so secrets fail closed
   * if enforced `CredentialEgressPort` is unavailable. */
  vaultCredentialEgress?:
    | CredentialEgressRequirement
    | ((
        context: RuntimeEnvironmentExtensionContext,
      ) =>
        | CredentialEgressRequirement
        | undefined
        | Promise<CredentialEgressRequirement | undefined>);
}

/**
 * Create a typed `RuntimeEnvironmentExtensionPort` for OpenMA and self-hosted
 * CMA workers to inject plain `env` alongside Vault `environment_variable`
 * egress substitution without modifying Anthropic's public CMA `Environment`
 * JSON schema.
 */
export function createRuntimeEnvironmentExtension(
  options: RuntimeEnvironmentExtensionOptions,
): RuntimeEnvironmentExtensionPort {
  return {
    async resolve(context) {
      const plainEnv =
        typeof options.plainEnv === "function"
          ? await options.plainEnv(context)
          : options.plainEnv;
      const vaultEnvNames =
        typeof options.vaultEnvNames === "function"
          ? await options.vaultEnvNames(context)
          : options.vaultEnvNames;
      const vaultCredentialEgress =
        typeof options.vaultCredentialEgress === "function"
          ? await options.vaultCredentialEgress(context)
          : options.vaultCredentialEgress;
      return {
        ...(plainEnv !== undefined && { plainEnv }),
        ...(vaultEnvNames !== undefined && { vaultEnvNames }),
        ...(vaultCredentialEgress !== undefined && { vaultCredentialEgress }),
      };
    },
  };
}

function mergeCredentialEgressRequirement(
  profileRequirement: CredentialEgressRequirement,
  extension: RuntimeEnvironmentVariablesExtension | undefined,
): CredentialEgressRequirement {
  const hasVaultEnv = (extension?.vaultEnvNames?.length ?? 0) > 0;
  const requested =
    extension?.vaultCredentialEgress ?? (hasVaultEnv ? "required" : "disabled");
  if (profileRequirement === "required" || requested === "required") {
    return "required";
  }
  if (profileRequirement === "best_effort" || requested === "best_effort") {
    return "best_effort";
  }
  return "disabled";
}

/**
 * Validate and apply OpenMA's plain `env` + Vault `environment_variable`
 * extension onto a `ManagedRuntimeProfile` before provider admission or
 * compute allocation.
 *
 * - Rejects invalid/reserved plain env variable names (`PATH`, `CODEX_*`,
 *   `OPENAI_API_KEY`, `OMA_*`, proxy & CA bundle vars).
 * - Rejects any key present in both `plainEnv` and `vaultEnvNames`.
 * - Escalates `credentialEgress.requirement` to `"required"` when Vault
 *   env-var credentials are bound (unless explicitly relaxed to `"best_effort"`),
 *   ensuring fail-closed admission if enforced `CredentialEgressPort` is absent.
 * - Merges `plainEnv` beneath driver-owned process env (`ANTHROPIC_*` etc.) so
 *   official CMA worker credentials can never be overwritten.
 */
export function resolveRuntimeEnvironmentProfile(
  profile: ManagedRuntimeProfile,
  extension?: RuntimeEnvironmentVariablesExtension,
): {
  profile: ManagedRuntimeProfile;
  plainEnv: Record<string, string>;
  credentialEgressRequirement: CredentialEgressRequirement;
} {
  const plainEnv: Record<string, string> = {
    ...profile.plainEnv,
    ...extension?.plainEnv,
  };
  if (Object.keys(plainEnv).length > 0) {
    const invalid = validatePlainEnvironmentVars(plainEnv, "runtime.plainEnv");
    if (invalid !== null) throw new Error(invalid);
  }
  const vaultEnvNames = extension?.vaultEnvNames ?? [];
  if (vaultEnvNames.length > 0 && Object.keys(plainEnv).length > 0) {
    const conflict = validateEnvironmentVaultEnvConflicts(plainEnv, vaultEnvNames);
    if (conflict !== null) throw new Error(conflict);
  }

  const credentialEgressRequirement = mergeCredentialEgressRequirement(
    profile.credentialEgress?.requirement ?? "disabled",
    extension,
  );

  const hasPlainEnv = Object.keys(plainEnv).length > 0;
  const nextDriver = !hasPlainEnv
    ? profile.driver
    : profile.driver.type === "ama_worker"
      ? {
          ...profile.driver,
          process: {
            ...profile.driver.process,
            env: { ...plainEnv, ...profile.driver.process.env },
          },
        }
      : {
          ...profile.driver,
          supervisor: {
            ...profile.driver.supervisor,
            env: { ...plainEnv, ...profile.driver.supervisor.env },
          },
        };

  const nextProfile: ManagedRuntimeProfile = {
    ...profile,
    ...(credentialEgressRequirement !== (profile.credentialEgress?.requirement ?? "disabled")
      ? { credentialEgress: { requirement: credentialEgressRequirement } }
      : {}),
    ...(hasPlainEnv ? { plainEnv } : {}),
    driver: nextDriver,
  };

  return { profile: nextProfile, plainEnv, credentialEgressRequirement };
}

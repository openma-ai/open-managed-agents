import { sanitizePlainEnvironmentVars } from "@open-managed-agents/domain/env-vars";
import type { Environment } from "@open-managed-agents/managed-agents-application";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";

const appliedPlainEnvKeys = new WeakMap<object, string[]>();

/**
 * Inject Environment plain `_oma.env` variables as real string values into a
 * sandbox process environment (OpenAI Agents API `environment.env` semantics).
 *
 * Reserved names (`PATH`, `CODEX_*`, `OPENAI_API_KEY`, `OMA_*`, proxy/CA vars)
 * are stripped defensively so legacy or malformed records can never hijack
 * egress/truststore plumbing. Vault `environment_variable` credentials never
 * flow through this helper — they enter only as `oma_vault_*` placeholders.
 */
export async function applyEnvironmentPlainEnv(
  sandbox: Pick<SandboxExecutor, "setEnvVars">,
  environment: Pick<Environment, "openma">,
): Promise<void> {
  const next = sanitizePlainEnvironmentVars(environment.openma?.env);
  const previous = appliedPlainEnvKeys.get(sandbox) ?? [];
  const removed = previous.filter((key) => !(key in next));
  if (Object.keys(next).length === 0 && removed.length === 0) return;
  if (sandbox.setEnvVars === undefined) {
    throw new Error("Environment plain env requires sandbox environment variable support");
  }
  const patch: Record<string, string> = {
    ...Object.fromEntries(removed.map((key) => [key, ""])),
    ...next,
  };
  await sandbox.setEnvVars(patch);
  const nextKeys = Object.keys(next);
  if (nextKeys.length > 0) appliedPlainEnvKeys.set(sandbox, nextKeys);
  else appliedPlainEnvKeys.delete(sandbox);
}

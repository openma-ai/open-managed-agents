import { sanitizePlainEnvironmentVars } from "@open-managed-agents/domain/env-vars";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";

/**
 * Inject Environment plain `_oma.env` variables as real string values into a
 * Cloudflare / E2B sandbox process environment. Reserved names (`PATH`,
 * `CODEX_*`, `OPENAI_API_KEY`, `OMA_*`, proxy/CA vars) are stripped
 * defensively; Vault `environment_variable` credentials never flow here.
 */
export async function applyCloudflareEnvironmentPlainEnv(
  sandbox: Pick<SandboxExecutor, "setEnvVars">,
  rawEnv: Readonly<Record<string, string>> | undefined,
): Promise<void> {
  const safe = sanitizePlainEnvironmentVars(rawEnv);
  if (Object.keys(safe).length === 0) return;
  if (sandbox.setEnvVars === undefined) {
    throw new Error("Environment plain env requires sandbox environment variable support");
  }
  await sandbox.setEnvVars(safe);
}

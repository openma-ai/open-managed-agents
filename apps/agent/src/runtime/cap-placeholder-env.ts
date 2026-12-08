import type { SandboxExecutor } from "@open-managed-agents/sandbox";

export interface ManagedCapCliEnvironmentSource {
  resolveManagedCapCliEnvironment(input: {
    tenantId: string;
    sessionId: string;
  }): Promise<
    | { type: "found"; env: Record<string, string> }
    | { type: "not_found" }
  >;
}

export const CAP_NPMRC_PATH = "/tmp/.oma-npmrc";
export const CAP_NPMRC_CONTENT = "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n";

export async function attachCapBootstrapFiles(
  env: Record<string, string>,
  sandbox: Partial<Pick<SandboxExecutor, "writeFile">>,
): Promise<Record<string, string>> {
  if ("NPM_TOKEN" in env && !("NPM_CONFIG_GLOBALCONFIG" in env) && sandbox.writeFile) {
    await sandbox.writeFile(CAP_NPMRC_PATH, CAP_NPMRC_CONTENT);
    return { ...env, NPM_CONFIG_GLOBALCONFIG: CAP_NPMRC_PATH };
  }
  return env;
}

/**
 * CLI placeholder environment (cap spec `bootstrap.env`) for the sandbox.
 *
 * A v1 managed Session gets its placeholders from the main worker, which
 * alone reads the managed Vault store; any failure there propagates and
 * fails warmup like every other managed input. Only when the main worker
 * reports the session is not managed does `legacy` run, unchanged.
 */
export async function applyCapCliPlaceholderEnvironment(input: {
  source: ManagedCapCliEnvironmentSource | undefined;
  tenantId: string;
  sessionId: string | undefined;
  sandbox: Pick<SandboxExecutor, "setEnvVars"> & Partial<Pick<SandboxExecutor, "writeFile">>;
  legacy: () => Promise<void>;
}): Promise<"managed" | "legacy"> {
  const managed = input.sessionId && input.source
    ? await input.source.resolveManagedCapCliEnvironment({
        tenantId: input.tenantId,
        sessionId: input.sessionId,
      })
    : { type: "not_found" as const };
  if (managed.type === "not_found") {
    await input.legacy();
    return "legacy";
  }
  if (Object.keys(managed.env).length > 0) {
    if (!input.sandbox.setEnvVars) {
      throw new Error("This sandbox cannot set the CLI placeholder environment for Vault cap_cli credentials");
    }
    const envWithFiles = await attachCapBootstrapFiles(managed.env, input.sandbox);
    await input.sandbox.setEnvVars(envWithFiles);
  }
  return "managed";
}

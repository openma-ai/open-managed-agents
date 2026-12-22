/**
 * Shared Environment plain `env` and Vault `environment_variable` variable-name
 * validation and collision checks.
 *
 * Pure zero-dependency domain logic shared across Node self-hosted, Cloudflare
 * Workers, OpenAI Agents API compatibility, CMA Runtime Host extensions, and
 * sandbox startup defense-in-depth.
 *
 * Aligned with OpenAI Agents API (`environment.env` + Vault `environment_variable`)
 * and OpenMA sandbox proxy / truststore safety invariants.
 */

/** POSIX-portable shell environment variable identifier. */
export const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * Exact environment variable names reserved by OpenAI Agents API or OpenMA
 * sandbox egress / TLS truststore plumbing. Neither plain Environment `env`
 * nor Vault `environment_variable` `secret_name` may claim these names.
 */
export const RESERVED_ENV_VAR_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "OPENAI_API_KEY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
]);

/** Environment variable name prefixes reserved for platform/harness control. */
export const RESERVED_ENV_VAR_PREFIXES: readonly string[] = [
  "CODEX_",
  "OMA_",
];

export function isValidEnvVarName(name: string): boolean {
  return ENV_VAR_NAME_PATTERN.test(name);
}

export function isReservedEnvVarName(name: string): boolean {
  if (RESERVED_ENV_VAR_NAMES.has(name)) return true;
  return RESERVED_ENV_VAR_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Validate a single environment variable name (syntax + reserved-name policy).
 * Returns a human-readable error message, or `null` when valid.
 */
export function validateEnvVarName(
  name: string,
  fieldLabel = "env",
): string | null {
  if (!isValidEnvVarName(name)) {
    return `${fieldLabel} has an invalid variable name: ${name}`;
  }
  if (isReservedEnvVarName(name)) {
    return `${fieldLabel} cannot use reserved variable name: ${name}`;
  }
  return null;
}

/**
 * Validate every key in a plain environment variable map (`_oma.env`,
 * `_oma.runtime.env`, OpenAI `environment.env`, or Runtime Host `plainEnv`).
 */
export function validatePlainEnvironmentVars(
  env: Readonly<Record<string, string>>,
  fieldLabel = "_oma.env",
): string | null {
  for (const name of Object.keys(env)) {
    const error = validateEnvVarName(name, fieldLabel);
    if (error !== null) return error;
  }
  return null;
}

/**
 * Validate a Vault `environment_variable` `secret_name`.
 */
export function validateVaultSecretName(
  secretName: string,
  fieldLabel = "auth.secret_name",
): string | null {
  return validateEnvVarName(secretName, fieldLabel);
}

/**
 * Defense-in-depth runtime filter: drops any invalid or reserved keys (or keys
 * present in `excludeNames`, e.g. Vault placeholder env names) from a stored
 * plain `env` record before exporting into a sandbox process environment.
 */
export function sanitizePlainEnvironmentVars(
  env: Readonly<Record<string, string>> | undefined,
  excludeNames?: ReadonlySet<string>,
): Record<string, string> {
  if (env === undefined) return {};
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if (!isValidEnvVarName(name) || isReservedEnvVarName(name)) continue;
    if (excludeNames?.has(name)) continue;
    safe[name] = value;
  }
  return safe;
}

/**
 * Return the sorted list of env var names present in both Environment plain
 * `env` and the attached Vaults' `environment_variable` / `cap_cli` env names.
 */
export function findEnvironmentVaultEnvConflicts(
  plainEnv: Readonly<Record<string, string>> | undefined,
  vaultEnvNames: Iterable<string>,
): string[] {
  if (plainEnv === undefined) return [];
  const plainKeys = new Set(Object.keys(plainEnv));
  if (plainKeys.size === 0) return [];
  const conflicts = new Set<string>();
  for (const name of vaultEnvNames) {
    if (plainKeys.has(name)) conflicts.add(name);
  }
  return [...conflicts].sort();
}

/**
 * Reject any overlap between Environment plain `env` keys and attached Vault
 * `environment_variable` `secret_name` or `cap_cli` bootstrap env names.
 */
export function validateEnvironmentVaultEnvConflicts(
  plainEnv: Readonly<Record<string, string>> | undefined,
  vaultEnvNames: Iterable<string>,
): string | null {
  const conflicts = findEnvironmentVaultEnvConflicts(plainEnv, vaultEnvNames);
  if (conflicts.length === 0) return null;
  return `Environment plain env conflicts with attached Vault credential environment variable(s): ${conflicts.join(", ")}. Remove the conflicting key from environment plain env or detach the Vault credential.`;
}

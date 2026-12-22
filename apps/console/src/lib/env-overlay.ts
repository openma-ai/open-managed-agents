/**
 * Environment variable map ⇄ dotenv-style text, shared by both cloud
 * Environment plain `env` (`_oma.env`, aligned with OpenAI Agents API
 * `environment.env`) and `self_hosted` Runtime env overlays
 * (`_oma.runtime.env`). One `KEY=value` per line; blank lines and `#`
 * comments are ignored; the value is everything after the first `=` (so
 * values may contain `=`). Names follow the same rule the API enforces.
 */

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const RESERVED_ENV_NAMES = new Set([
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

const RESERVED_ENV_PREFIXES = ["CODEX_", "OMA_"] as const;

export function isReservedEnvName(name: string): boolean {
  return (
    RESERVED_ENV_NAMES.has(name) ||
    RESERVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

export interface ParsedEnvOverlay {
  env: Record<string, string>;
  /** Human-readable, 1-based line errors. Empty when the text is valid. */
  errors: string[];
}

export function parseEnvOverlay(text: string): ParsedEnvOverlay {
  const env: Record<string, string> = {};
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const eq = line.indexOf("=");
    const name = (eq < 0 ? line : line.slice(0, eq)).trim();
    if (eq < 0) {
      errors.push(`Line ${index + 1}: expected KEY=value`);
    } else if (!ENV_NAME.test(name)) {
      errors.push(`Line ${index + 1}: invalid variable name "${name}"`);
    } else if (isReservedEnvName(name)) {
      errors.push(`Line ${index + 1}: reserved variable name "${name}" cannot be set`);
    } else if (name in env) {
      errors.push(`Line ${index + 1}: duplicate variable ${name}`);
    } else {
      env[name] = line.slice(eq + 1).trim();
    }
  });
  return { env, errors };
}

/**
 * `_oma.env` update value for the cloud Environment editor: `undefined` when
 * unchanged (keeps the request plain CMA), `null` to clear, or the full
 * replacement map.
 */
export function plainEnvPatch(
  stored: Record<string, string> | undefined,
  next: Record<string, string>,
): Record<string, string> | null | undefined {
  const prevEntries = Object.entries(stored ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const nextEntries = Object.entries(next).sort(([a], [b]) => a.localeCompare(b));
  const unchanged =
    prevEntries.length === nextEntries.length &&
    prevEntries.every(([k, v], i) => nextEntries[i]![0] === k && nextEntries[i]![1] === v);
  if (unchanged) return undefined;
  return nextEntries.length === 0 ? null : { ...next };
}

/**
 * `_oma.runtime` update value for the Environment editor: `undefined` when
 * nothing changed (keeps the request plain CMA), `null` to detach, or the
 * whole replacement attachment.
 */
export function runtimeAttachmentPatch(
  stored: { runtime_id: string; placement?: "host" | "sandbox"; env: Record<string, string> } | undefined,
  runtimeId: string,
  env: Record<string, string>,
  placement: "host" | "sandbox" = "host",
): { runtime_id: string; placement: "host" | "sandbox"; env: Record<string, string> } | null | undefined {
  if (runtimeId === "") return stored === undefined ? undefined : null;
  const unchanged =
    stored?.runtime_id === runtimeId &&
    (stored.placement ?? "host") === placement &&
    formatEnvOverlay(stored.env) === formatEnvOverlay(env);
  return unchanged ? undefined : { runtime_id: runtimeId, placement, env };
}

export function formatEnvOverlay(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {})
    .map(([name, value]) => `${name}=${value}`)
    .join("\n");
}

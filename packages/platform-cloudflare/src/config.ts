/**
 * Cloudflare session backend configuration & dialect resolution.
 */

export type CfSessionBackendMode = "do" | "stateless";

export const CF_SESSION_BACKEND_MODES: readonly CfSessionBackendMode[] = [
  "do",
  "stateless",
] as const;

/** Parse `OMA_CF_SESSION_BACKEND` (defaults to `"do"` when unset or blank). */
export function parseCfSessionBackendMode(raw: string | undefined): CfSessionBackendMode {
  if (raw === undefined || raw.trim() === "") return "do";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "do" || normalized === "stateless") {
    return normalized;
  }
  throw new TypeError(
    `OMA_CF_SESSION_BACKEND must be one of ${CF_SESSION_BACKEND_MODES.join(", ")}; received ${JSON.stringify(raw)}`,
  );
}

/**
 * Resolve the SQL dialect used by the Cloudflare stateless session runtime backend.
 * Uses `"postgres"` whenever Hyperdrive or `STATELESS_DATABASE_URL` is configured,
 * otherwise falls back to `"sqlite"` (D1).
 */
export function resolveCfStatelessSqlDialect(env: {
  HYPERDRIVE?: { readonly connectionString: string };
  STATELESS_DATABASE_URL?: string;
}): "postgres" | "sqlite" {
  if (env.HYPERDRIVE?.connectionString || env.STATELESS_DATABASE_URL?.trim()) {
    return "postgres";
  }
  return "sqlite";
}

/**
 * Hosted Console + API origin and CLI profile helpers (extracted from legacy
 * `oma bridge` on retirement in ADR 0019).
 */

export const DEFAULT_API_BASE_URL = "https://app.openma.ai";

function normalizeBaseUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/\/+$/, "");
}

/**
 * Resolve the base URL for `oma auth login`: explicit `--base-url` wins,
 * then a non-blank `OMA_BASE_URL`, then the live hosted Console/API default.
 * Login intentionally ignores any previously stored `base_url` so re-running
 * `oma auth login` after a host migration lands on the current hosted default.
 */
export function resolveLoginBaseUrl(options?: {
  baseUrlFlag?: string | null;
  envBaseUrl?: string | null;
}): string {
  return (
    normalizeBaseUrl(options?.baseUrlFlag) ??
    normalizeBaseUrl(options?.envBaseUrl) ??
    DEFAULT_API_BASE_URL
  );
}

/**
 * Resolve the base URL for authenticated CLI requests: explicit `--base-url`,
 * then non-blank `OMA_BASE_URL`, then stored credentials' `base_url`, then
 * the live hosted Console/API default.
 */
export function resolveApiBaseUrl(options?: {
  baseUrlFlag?: string | null;
  envBaseUrl?: string | null;
  storedBaseUrl?: string | null;
}): string {
  return (
    normalizeBaseUrl(options?.baseUrlFlag) ??
    normalizeBaseUrl(options?.envBaseUrl) ??
    normalizeBaseUrl(options?.storedBaseUrl) ??
    DEFAULT_API_BASE_URL
  );
}

/** Build the Console `/cli/login` handoff URL for `oma auth login`. */
export function buildCliLoginUrl(options: {
  baseUrl?: string | null;
  callback: string;
  state: string;
  hostname: string;
  tenant?: string;
}): string {
  const baseUrl = normalizeBaseUrl(options.baseUrl) ?? DEFAULT_API_BASE_URL;
  const params = new URLSearchParams({
    callback: options.callback,
    state: options.state,
    hostname: options.hostname,
  });
  if (options.tenant) params.set("tenant", options.tenant);
  return `${baseUrl}/cli/login?${params.toString()}`;
}

const PROFILE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export function currentProfile(): string {
  const raw = (process.env.OMA_PROFILE ?? "").trim();
  if (raw === "") return "";
  if (!PROFILE_SLUG_RE.test(raw)) {
    throw new Error(
      `OMA_PROFILE="${raw}" is not a valid profile slug. ` +
        `Expected: lowercase letters/digits/dashes, starting with letter or digit, max 32 chars.`,
    );
  }
  return raw;
}

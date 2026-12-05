/**
 * Hosted Console + API origin and CLI profile helpers (extracted from legacy
 * `oma bridge` on retirement in ADR 0019).
 */

export const DEFAULT_API_BASE_URL = "https://app.openma.ai";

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

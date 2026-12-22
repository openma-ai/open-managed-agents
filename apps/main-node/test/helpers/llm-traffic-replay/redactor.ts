export const REDACTED_VALUE = "[REDACTED]" as const;

const EXPLICIT_SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "anthropic-api-key",
  "openai-api-key",
  "cookie",
  "set-cookie",
  "cf-aig-authorization",
  "x-oma-sandbox-token",
  "x-oma-work-token",
  "x-session-token",
  "x-metrics-token",
  "x-auth-token",
]);

/** Headers whose names match broad security keywords yet carry non-secret metadata. */
const SAFE_METADATA_HEADERS = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "accept",
  "accept-encoding",
  "user-agent",
  "anthropic-version",
  "anthropic-beta",
  "openai-beta",
  "openai-organization",
  "openai-project",
  "request-id",
  "x-request-id",
  "x-should-retry",
  "retry-after",
  "retry-after-ms",
  "x-sub-module",
  "cache-control",
  "connection",
  "transfer-encoding",
]);

const SENSITIVE_HEADER_NAME_PATTERN = /(?:auth|token|secret|key|cookie|credential|password|bearer)/iu;

const SENSITIVE_QUERY_PARAM_PATTERN = /(?:api[_-]?key|token|secret|auth|password|signature|credential)/iu;

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp; replacement: string }> = [
  // Bearer headers or tokens embedded in strings
  {
    label: "bearer-token",
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gu,
    replacement: `Bearer ${REDACTED_VALUE}`,
  },
  // Anthropic API keys (sk-ant-...)
  {
    label: "anthropic-api-key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{8,}\b/gu,
    replacement: REDACTED_VALUE,
  },
  // OpenAI / project API keys (sk-proj-..., sk-...)
  {
    label: "openai-api-key",
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/gu,
    replacement: REDACTED_VALUE,
  },
  // OpenMA sandbox / workspace / proxy tokens
  {
    label: "oma-token",
    regex: /\boma_(?:sbx|key|tok|work|proxy)_[A-Za-z0-9._-]{8,}\b/gu,
    replacement: REDACTED_VALUE,
  },
  // GitHub PATs
  {
    label: "github-token",
    regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu,
    replacement: REDACTED_VALUE,
  },
  // JWTs (header.payload.signature)
  {
    label: "jwt-token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/gu,
    replacement: REDACTED_VALUE,
  },
  // AWS access keys
  {
    label: "aws-access-key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu,
    replacement: REDACTED_VALUE,
  },
];

export interface RedactionOptions {
  /** Additional literal secret values to scrub from headers, URLs, and bodies. */
  extraSecrets?: readonly string[];
  /** Drop volatile hop-by-hop headers like `date`, `etag`, `host`, `content-length`. */
  dropVolatileHeaders?: boolean;
}

const VOLATILE_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "content-length",
  "date",
  "server",
  "cf-ray",
  "cf-cache-status",
  "alt-svc",
  "via",
]);

export function isSensitiveHeaderName(name: string): boolean {
  const lower = name.toLowerCase();
  if (EXPLICIT_SENSITIVE_HEADERS.has(lower)) return true;
  if (SAFE_METADATA_HEADERS.has(lower)) return false;
  if (lower.startsWith("x-ratelimit-") || lower.startsWith("anthropic-ratelimit-") || lower.startsWith("x-stainless-")) {
    return false;
  }
  return SENSITIVE_HEADER_NAME_PATTERN.test(lower);
}

export function redactString(value: string, extraSecrets: readonly string[] = []): string {
  let out = value;
  const literals = extraSecrets
    .filter((secret) => typeof secret === "string" && secret.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of literals) {
    out = out.split(secret).join(REDACTED_VALUE);
  }
  for (const { regex, replacement } of SECRET_VALUE_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

export function redactHeaders(
  headers: Headers | Record<string, string | string[] | undefined>,
  options: RedactionOptions = {},
): Record<string, string> {
  const entries: Array<[string, string]> = [];
  if (headers instanceof Headers) {
    headers.forEach((value, key) => entries.push([key, value]));
  } else {
    for (const [key, rawValue] of Object.entries(headers)) {
      if (rawValue === undefined) continue;
      const value = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
      entries.push([key, value]);
    }
  }

  const extraSecrets = options.extraSecrets ?? [];
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.toLowerCase();
    if (options.dropVolatileHeaders && VOLATILE_HEADERS.has(key)) continue;
    if (isSensitiveHeaderName(key)) {
      result[key] = REDACTED_VALUE;
    } else {
      result[key] = redactString(rawValue, extraSecrets);
    }
  }
  return result;
}

export function redactUrl(rawUrl: string, extraSecrets: readonly string[] = []): string {
  try {
    const url = new URL(rawUrl);
    if (url.username) url.username = REDACTED_VALUE;
    if (url.password) url.password = REDACTED_VALUE;
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM_PATTERN.test(key)) {
        url.searchParams.set(key, REDACTED_VALUE);
      } else {
        const current = url.searchParams.get(key) ?? "";
        const scrubbed = redactString(current, extraSecrets);
        if (scrubbed !== current) url.searchParams.set(key, scrubbed);
      }
    }
    return redactString(url.toString(), extraSecrets);
  } catch {
    return redactString(rawUrl, extraSecrets);
  }
}

export function redactValue<T>(value: T, extraSecrets: readonly string[] = []): T {
  if (typeof value === "string") {
    return redactString(value, extraSecrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, extraSecrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveHeaderName(key) && typeof entry === "string" && entry !== REDACTED_VALUE) {
        out[key] = REDACTED_VALUE;
      } else {
        out[key] = redactValue(entry, extraSecrets);
      }
    }
    return out as T;
  }
  return value;
}

export interface SecretLeakFinding {
  path: string;
  reason: string;
}

/**
 * Scan any parsed cassette or JSON value to assert that zero credentials,
 * auth headers, cookies, or token patterns survived redaction.
 */
export function findLeakedSecrets(value: unknown, path = "$"): SecretLeakFinding[] {
  const findings: SecretLeakFinding[] = [];
  walkSecrets(value, path, findings);
  return findings;
}

function walkSecrets(value: unknown, path: string, findings: SecretLeakFinding[]): void {
  if (typeof value === "string") {
    for (const { label, regex } of SECRET_VALUE_PATTERNS) {
      regex.lastIndex = 0;
      const match = regex.exec(value);
      if (match !== null && !match[0].includes(REDACTED_VALUE)) {
        findings.push({ path, reason: `matched ${label} pattern` });
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      walkSecrets(value[index], `${path}[${index}]`, findings);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const childPath = `${path}.${key}`;
      if (
        (path.endsWith(".headers") || path.endsWith(".recordedHeaders") || path.endsWith(".expectHeaders")) &&
        isSensitiveHeaderName(key) &&
        typeof entry === "string" &&
        entry !== REDACTED_VALUE
      ) {
        findings.push({
          path: childPath,
          reason: `sensitive header "${key}" is not redacted`,
        });
        continue;
      }
      walkSecrets(entry, childPath, findings);
    }
  }
}

export class CassetteRedactionError extends Error {
  constructor(
    message: string,
    readonly findings: readonly SecretLeakFinding[],
  ) {
    super(message);
    this.name = "CassetteRedactionError";
  }
}

export function assertNoLeakedSecrets(value: unknown, label = "<cassette>"): void {
  const findings = findLeakedSecrets(value);
  if (findings.length > 0) {
    const details = findings.map((f) => `${f.path}: ${f.reason}`).join("\n  - ");
    throw new CassetteRedactionError(
      `Unredacted secret(s) detected in ${label}:\n  - ${details}`,
      findings,
    );
  }
}

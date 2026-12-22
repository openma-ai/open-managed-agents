/**
 * Shared Environment networking (`allowed_hosts`, `allow_mcp_servers`,
 * `allow_package_managers`) and Agent web-tool (`allowed_domains`,
 * `blocked_domains`) matching, validation, and policy-narrowing helpers.
 *
 * Pure zero-dependency domain logic shared across Node self-hosted,
 * Cloudflare Workers, API/application validation, harness tools, and
 * sandbox egress layers.
 */

import type {
  AgentMcpServer,
  AgentTool,
  AgentToolConfigInput,
  AgentToolInput,
} from "./agents/definition";
import type { Environment, EnvironmentConfig, EnvironmentPackages } from "./environments/environment";
import type { SessionAgent } from "./sessions/session";

export const WEB_DOMAIN_LIST_MAX_ENTRIES = 64;
export const WEB_DOMAIN_ENTRY_MAX_LENGTH = 255;

const PRINTABLE_ASCII_NO_SPACE = /^[\x21-\x7e]+$/u;
const DNS_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const VALID_TLD_REGEX = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/u;
const RESERVED_WEB_DOMAIN_LABELS = new Set([
  "localhost",
  "local",
  "internal",
  "localdomain",
  "invalid",
]);

/**
 * Curated ICANN multi-label public suffixes rejected when specified bare
 * in `web_search` / `web_fetch` `allowed_domains` or `blocked_domains`.
 */
export const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // UK
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk", "ltd.uk", "plc.uk", "sch.uk",
  // Australia
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "asn.au", "id.au",
  // Japan
  "co.jp", "ne.jp", "or.jp", "go.jp", "ac.jp", "ed.jp", "gr.jp", "lg.jp", "ad.jp",
  // China / Hong Kong / Taiwan / Singapore
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn",
  "com.hk", "org.hk", "edu.hk", "gov.hk", "net.hk", "idv.hk",
  "com.tw", "org.tw", "edu.tw", "gov.tw", "net.tw", "idv.tw",
  "com.sg", "org.sg", "edu.sg", "gov.sg", "net.sg",
  // Americas
  "com.br", "net.br", "org.br", "gov.br", "edu.br",
  "com.mx", "org.mx", "gob.mx", "edu.mx",
  "com.ar", "org.ar", "gov.ar", "edu.ar",
  "com.co", "org.co", "gov.co", "edu.co",
  "com.pe", "org.pe", "gob.pe", "edu.pe",
  "com.cl", "gob.cl",
  "com.ve", "org.ve", "gob.ve", "edu.ve",
  // South & Southeast Asia / Korea / Oceania
  "co.in", "net.in", "org.in", "gov.in", "ac.in", "res.in", "edu.in", "nic.in",
  "co.nz", "net.nz", "org.nz", "govt.nz", "ac.nz",
  "co.kr", "or.kr", "go.kr", "ac.kr", "ne.kr", "re.kr",
  "co.id", "or.id", "go.id", "ac.id", "web.id",
  "com.my", "org.my", "gov.my", "edu.my",
  "com.vn", "org.vn", "gov.vn", "edu.vn",
  "co.th", "or.th", "go.th", "ac.th",
  "com.ph", "org.ph", "gov.ph", "edu.ph",
  "com.pk", "org.pk", "gov.pk", "edu.pk",
  "com.bd", "org.bd", "gov.bd", "edu.bd",
  // Europe / Middle East / Africa
  "co.za", "org.za", "gov.za", "ac.za", "net.za",
  "co.il", "org.il", "ac.il", "gov.il",
  "com.tr", "org.tr", "gov.tr", "edu.tr",
  "com.pl", "net.pl", "org.pl", "gov.pl", "edu.pl",
  "com.ru", "net.ru", "org.ru",
  "com.ua", "org.ua", "gov.ua", "edu.ua",
  "com.es", "org.es", "gob.es", "edu.es",
  "com.fr", "asso.fr", "gouv.fr",
  "com.it", "gov.it", "edu.it",
  "co.at", "or.at", "gv.at", "ac.at",
  "com.pt", "org.pt", "gov.pt", "edu.pt",
  "com.gr", "org.gr", "gov.gr", "edu.gr",
  "com.sa", "org.sa", "gov.sa", "edu.sa",
  "com.eg", "org.eg", "gov.eg", "edu.eg",
  "co.ke", "or.ke", "go.ke", "ac.ke",
  "com.ng", "org.ng", "gov.ng", "edu.ng",
]);

export interface ParsedHostPattern {
  wildcard: boolean;
  host: string;
}

export interface ParsedWebDomainEntry {
  host: string;
  /** Normalized leading-slash path prefix without trailing slash (or `"/"`), or null when host-only. */
  pathPrefix: string | null;
}

export interface WebToolDomainPolicy {
  allowedDomains?: readonly string[];
  blockedDomains?: readonly string[];
}

export interface EnvironmentNetworkingLike {
  type?: string;
  allowedHosts?: readonly string[];
  allowed_hosts?: readonly string[];
  allowMcpServers?: boolean;
  allow_mcp_servers?: boolean;
  allowPackageManagers?: boolean;
  allow_package_managers?: boolean;
}

export function isIpLiteral(value: string): boolean {
  const bare = value.trim().replace(/\/\d+$/u, "").replace(/^\[|\]$/gu, "");
  if (bare.length === 0) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(bare)) return true;
  if (bare.includes(":") && /^[0-9a-f:.]+$/iu.test(bare)) return true;
  // Catch integer, hex, octal, or shorthand IPv4 notations normalized by WHATWG URL.
  if (!/[\s/:@?#[\]*\\]/u.test(bare)) {
    try {
      const parsed = new URL(`https://${bare}`).hostname;
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(parsed)) return true;
    } catch {
      // Not a valid host
    }
  }
  return false;
}

/**
 * Normalize a bare hostname (no wildcard, scheme, port, or path):
 * trim, punycode-normalize, strip single trailing dot, lowercase.
 * Returns null if the input is empty or syntactically invalid.
 */
export function normalizeHostname(hostname: string): string | null {
  const raw = hostname.trim();
  if (raw.length === 0 || /[\s/:@?#[\]*\\]/u.test(raw)) return null;
  if (raw.startsWith(".") || raw.includes("..")) return null;
  let ascii: string;
  try {
    ascii = new URL(`https://${raw}`).hostname;
  } catch {
    return null;
  }
  ascii = ascii.replace(/\.$/u, "").toLowerCase();
  if (ascii.length === 0 || ascii.split(".").some((label) => label.length === 0)) {
    return null;
  }
  return ascii;
}

/**
 * Parse a CMA host pattern (`example.com` or `*.example.com`) into its
 * normalized form. Returns null for invalid patterns (including scheme,
 * port, path, or invalid wildcards) without throwing.
 */
export function parseHostPattern(pattern: string): ParsedHostPattern | null {
  const raw = pattern.trim();
  if (raw.length === 0) return null;
  const wildcard = raw.startsWith("*.");
  const base = wildcard ? raw.slice(2) : raw;
  if (base.length === 0 || /[\s/:@?#[\]*\\]/u.test(base)) return null;
  if (base.startsWith(".") || base.includes("..")) return null;
  let ascii: string;
  try {
    ascii = new URL(`https://${base}`).hostname;
  } catch {
    return null;
  }
  ascii = ascii.replace(/\.$/u, "").toLowerCase();
  if (ascii.length === 0 || ascii.split(".").some((label) => label.length === 0)) {
    return null;
  }
  return { wildcard, host: ascii };
}

/**
 * Canonical normalized string form for a CMA host pattern (`example.com` or `*.example.com`).
 * Throws `TypeError` for malformed patterns.
 */
export function normalizeAllowedHostPattern(pattern: string): string {
  const parsed = parseHostPattern(pattern);
  if (parsed === null) {
    throw new TypeError(`Invalid host pattern: ${JSON.stringify(pattern)}`);
  }
  return parsed.wildcard ? `*.${parsed.host}` : parsed.host;
}

/**
 * CMA `allowed_hosts` matching semantics:
 * - Bare hostname `example.com` matches ONLY `example.com` (case-insensitive,
 *   trailing dot normalized) — does NOT match `www.example.com`.
 * - Wildcard `*.example.com` matches any subdomain (`www.example.com`,
 *   `a.b.example.com`) — does NOT match apex `example.com`.
 * - Invalid/legacy stored patterns fail closed (`false`) without throwing.
 */
export function matchesAllowedHost(hostname: string, pattern: string): boolean {
  const target = normalizeHostname(hostname);
  if (target === null) return false;
  const parsed = parseHostPattern(pattern);
  if (parsed === null) return false;
  if (!parsed.wildcard) return target === parsed.host;
  const suffix = `.${parsed.host}`;
  return target.endsWith(suffix) && target.length > suffix.length;
}

export function isHostAllowedByAllowedHosts(
  hostname: string,
  allowedHosts: readonly string[],
): boolean {
  return allowedHosts.some((pattern) => matchesAllowedHost(hostname, pattern));
}

function readAllowedHosts(networking: EnvironmentNetworkingLike): readonly string[] {
  return networking.allowedHosts ?? networking.allowed_hosts ?? [];
}

function readAllowMcpServers(networking: EnvironmentNetworkingLike): boolean {
  return networking.allowMcpServers === true || networking.allow_mcp_servers === true;
}

/**
 * Strict validation for one `Environment.config.networking.allowed_hosts` entry
 * on create/update.
 *
 * Accepts bare hostnames (`example.com`, `api.example.com`) and leading-wildcard
 * subdomains (`*.example.com`). Rejects schemes, ports, paths, query/fragment,
 * invalid wildcards, IP literals, single-label names, non-ASCII, and whitespace.
 */
export function validateAllowedHostEntry(
  entry: string,
  fieldLabel: string,
): string | null {
  if (entry.length === 0) {
    return `${fieldLabel} must not be empty`;
  }
  if (entry.length > WEB_DOMAIN_ENTRY_MAX_LENGTH) {
    return `${fieldLabel} must be at most ${WEB_DOMAIN_ENTRY_MAX_LENGTH} characters`;
  }
  if (!PRINTABLE_ASCII_NO_SPACE.test(entry)) {
    return `${fieldLabel} ("${entry}") must contain only printable ASCII characters with no whitespace`;
  }
  if (entry.includes("://")) {
    return `${fieldLabel} ("${entry}") must not include a URL scheme (use a bare hostname like "example.com" or "*.example.com")`;
  }
  if (entry.includes(":")) {
    return `${fieldLabel} ("${entry}") must not include a port or IPv6 literal`;
  }
  if (/[/?#@\\[\]]/u.test(entry)) {
    return `${fieldLabel} ("${entry}") must be a bare hostname without path, query, fragment, userinfo, or brackets`;
  }

  let wildcard = false;
  let base = entry;
  if (entry.includes("*")) {
    if (!entry.startsWith("*.")) {
      return `${fieldLabel} ("${entry}") has an invalid wildcard; only a leading "*." prefix (e.g. "*.example.com") is allowed`;
    }
    wildcard = true;
    base = entry.slice(2);
    if (base.length === 0 || base.includes("*")) {
      return `${fieldLabel} ("${entry}") has an invalid wildcard; only a single leading "*." prefix (e.g. "*.example.com") is allowed`;
    }
  }

  if (base.startsWith(".") || base.includes("..")) {
    return `${fieldLabel} ("${entry}") contains an empty hostname label`;
  }
  const withoutTrailingDot = base.endsWith(".") ? base.slice(0, -1) : base;
  if (withoutTrailingDot.length === 0 || withoutTrailingDot.length > 253) {
    return `${fieldLabel} ("${entry}") is not a valid hostname`;
  }
  if (isIpLiteral(withoutTrailingDot)) {
    return `${fieldLabel} ("${entry}") must be a hostname, not an IP address`;
  }

  const lower = withoutTrailingDot.toLowerCase();
  const labels = lower.split(".");
  if (labels.length < 2) {
    return wildcard
      ? `${fieldLabel} ("${entry}") wildcard must target at least a two-label domain (e.g. "*.example.com")`
      : `${fieldLabel} ("${entry}") must be a valid domain hostname (e.g. "example.com")`;
  }
  for (const label of labels) {
    if (!DNS_LABEL_REGEX.test(label)) {
      return `${fieldLabel} ("${entry}") contains an invalid hostname label "${label}"`;
    }
  }
  const tld = labels[labels.length - 1]!;
  if (!VALID_TLD_REGEX.test(tld)) {
    return `${fieldLabel} ("${entry}") has an invalid top-level domain "${tld}"`;
  }

  return null;
}

export function hasEnvironmentPackages(packages: EnvironmentPackages): boolean {
  return (
    packages.apt.length > 0 ||
    packages.cargo.length > 0 ||
    packages.gem.length > 0 ||
    packages.go.length > 0 ||
    packages.npm.length > 0 ||
    packages.pip.length > 0
  );
}

/**
 * Validate `Environment.config` networking constraints on create/update (#294):
 * 1. Every `allowed_hosts` entry must be a bare hostname or `*.example.com`.
 * 2. When `packages` is non-empty under `limited` networking,
 *    `allow_package_managers` MUST be `true` (even if registry hosts are in `allowed_hosts`).
 */
export function validateEnvironmentNetworking(
  config: EnvironmentConfig,
): string | null {
  if (config.type !== "cloud" || config.networking.type !== "limited") {
    return null;
  }
  for (const [index, entry] of config.networking.allowedHosts.entries()) {
    const error = validateAllowedHostEntry(
      entry,
      `config.networking.allowed_hosts[${index}]`,
    );
    if (error !== null) return error;
  }
  if (
    hasEnvironmentPackages(config.packages) &&
    config.networking.allowPackageManagers !== true
  ) {
    return 'Environment with packages under "limited" networking requires config.networking.allow_package_managers to be true';
  }
  return null;
}

/**
 * Check whether an MCP server URL is permitted under an Environment's networking config.
 * When `networking.type === "limited"` and `allow_mcp_servers !== true`,
 * only URLs whose host matches `allowed_hosts` are allowed.
 */
export function isMcpServerHostAllowed(
  serverUrl: string,
  networking: EnvironmentNetworkingLike | null | undefined,
): { allowed: boolean; host: string | null; reason?: "invalid_url" | "host_not_allowed" } {
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    return { allowed: false, host: null, reason: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { allowed: false, host: null, reason: "invalid_url" };
  }
  const host = normalizeHostname(parsed.hostname);
  if (host === null) {
    return { allowed: false, host: null, reason: "invalid_url" };
  }
  if (!networking || networking.type !== "limited" || readAllowMcpServers(networking)) {
    return { allowed: true, host };
  }
  const allowedHosts = readAllowedHosts(networking);
  if (!isHostAllowedByAllowedHosts(host, allowedHosts)) {
    return { allowed: false, host, reason: "host_not_allowed" };
  }
  return { allowed: true, host };
}

function normalizePathPrefix(rawPath: string): string | null {
  if (!rawPath.startsWith("/")) return null;
  if (rawPath.includes("//") || /[?#\\]/u.test(rawPath)) return null;
  const segments = rawPath.split("/");
  // Leading "/" produces segments[0] === ""
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg === "." || seg === "..") return null;
  }
  if (rawPath === "/") return "/";
  return rawPath.replace(/\/+$/u, "") || "/";
}

/**
 * Parse a web tool `allowed_domains` / `blocked_domains` entry into its
 * normalized host + optional path prefix. Returns null without throwing if
 * the entry is invalid (e.g. a legacy stored config).
 */
export function parseWebDomainEntry(
  entry: string,
  options: { allowPathSuffix: boolean },
): ParsedWebDomainEntry | null {
  if (typeof entry !== "string" || entry.length === 0 || entry.length > WEB_DOMAIN_ENTRY_MAX_LENGTH) {
    return null;
  }
  if (!PRINTABLE_ASCII_NO_SPACE.test(entry)) return null;
  if (entry.includes("://") || entry.includes("*")) return null;
  if (/[?#\\@[\]]/u.test(entry)) return null;

  const slashIndex = entry.indexOf("/");
  let hostPart = entry;
  let pathPrefix: string | null = null;
  if (slashIndex !== -1) {
    if (!options.allowPathSuffix) return null;
    hostPart = entry.slice(0, slashIndex);
    pathPrefix = normalizePathPrefix(entry.slice(slashIndex));
    if (pathPrefix === null) return null;
  }
  if (hostPart.includes(":")) return null;
  if (hostPart.startsWith(".") || hostPart.endsWith(".") || hostPart.includes("..")) {
    return null;
  }
  if (hostPart.length === 0 || hostPart.length > 253) return null;
  if (isIpLiteral(hostPart)) return null;

  const host = hostPart.toLowerCase();
  const labels = host.split(".");
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!DNS_LABEL_REGEX.test(label)) return null;
  }
  const tld = labels[labels.length - 1]!;
  if (!VALID_TLD_REGEX.test(tld)) return null;

  return { host, pathPrefix };
}

function isReservedWebDomainHost(host: string): boolean {
  const labels = host.split(".");
  const last = labels[labels.length - 1]!;
  return RESERVED_WEB_DOMAIN_LABELS.has(host) || RESERVED_WEB_DOMAIN_LABELS.has(last);
}

/**
 * Validate a single `allowed_domains` / `blocked_domains` entry for `web_fetch` or `web_search` (#296).
 * Every error explicitly names `fieldName` and `[index]`.
 */
export function validateWebDomainEntry(
  entry: string,
  options: {
    toolName: "web_fetch" | "web_search";
    fieldName: "allowed_domains" | "blocked_domains";
    index: number;
    allowPathSuffix: boolean;
  },
): { ok: true; parsed: ParsedWebDomainEntry; dedupeKey: string } | { ok: false; message: string } {
  const ref = `${options.toolName}.${options.fieldName}[${options.index}]`;
  if (entry.length === 0 || entry.length > WEB_DOMAIN_ENTRY_MAX_LENGTH) {
    return {
      ok: false,
      message: `${ref} must be between 1 and ${WEB_DOMAIN_ENTRY_MAX_LENGTH} characters`,
    };
  }
  if (/[^\x00-\x7f]/u.test(entry)) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must contain only ASCII characters`,
    };
  }
  if (!PRINTABLE_ASCII_NO_SPACE.test(entry)) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must not contain whitespace or control characters`,
    };
  }
  if (entry.includes("://")) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must not include a URL scheme`,
    };
  }
  if (entry.includes("*")) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must not contain wildcards (subdomains are matched automatically)`,
    };
  }
  if (/[?#\\@[\]]/u.test(entry)) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must not contain query, fragment, userinfo, brackets, or backslashes`,
    };
  }

  const slashIndex = entry.indexOf("/");
  let hostPart = entry;
  let pathPrefix: string | null = null;
  if (slashIndex !== -1) {
    if (!options.allowPathSuffix) {
      return {
        ok: false,
        message: `${ref} ("${entry}") must not include a path suffix for ${options.toolName}`,
      };
    }
    hostPart = entry.slice(0, slashIndex);
    pathPrefix = normalizePathPrefix(entry.slice(slashIndex));
    if (pathPrefix === null) {
      return {
        ok: false,
        message: `${ref} ("${entry}") has an invalid path suffix`,
      };
    }
  }

  if (hostPart.includes(":")) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must not include a port or IPv6 address`,
    };
  }
  if (hostPart.startsWith(".") || hostPart.endsWith(".") || hostPart.includes("..")) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must be a plain domain without leading, trailing, or consecutive dots`,
    };
  }
  if (hostPart.length === 0 || hostPart.length > 253) {
    return {
      ok: false,
      message: `${ref} ("${entry}") is not a valid domain hostname`,
    };
  }
  if (isIpLiteral(hostPart)) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must be a domain name, not an IP address`,
    };
  }

  const host = hostPart.toLowerCase();
  if (isReservedWebDomainHost(host)) {
    return {
      ok: false,
      message: `${ref} ("${entry}") cannot target localhost or reserved local/internal domains`,
    };
  }

  const labels = host.split(".");
  if (labels.length < 2) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must not be a single-label hostname or bare TLD`,
    };
  }
  for (const label of labels) {
    if (!DNS_LABEL_REGEX.test(label)) {
      return {
        ok: false,
        message: `${ref} ("${entry}") contains an invalid domain label "${label}"`,
      };
    }
  }
  const tld = labels[labels.length - 1]!;
  if (!VALID_TLD_REGEX.test(tld)) {
    return {
      ok: false,
      message: `${ref} ("${entry}") has an invalid top-level domain "${tld}"`,
    };
  }
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(host)) {
    return {
      ok: false,
      message: `${ref} ("${entry}") must not be a bare public suffix`,
    };
  }

  const dedupeKey =
    pathPrefix === null || pathPrefix === "/" ? host : `${host}${pathPrefix.toLowerCase()}`;
  return { ok: true, parsed: { host, pathPrefix }, dedupeKey };
}

export function validateWebDomainList(
  domains: readonly string[],
  options: {
    toolName: "web_fetch" | "web_search";
    fieldName: "allowed_domains" | "blocked_domains";
    allowPathSuffix: boolean;
  },
): string | null {
  if (domains.length === 0) {
    return `${options.toolName}.${options.fieldName} must not be empty (omit or pass null for unrestricted)`;
  }
  if (domains.length > WEB_DOMAIN_LIST_MAX_ENTRIES) {
    return `${options.toolName}.${options.fieldName} may contain at most ${WEB_DOMAIN_LIST_MAX_ENTRIES} entries`;
  }
  const seen = new Map<string, number>();
  for (const [index, entry] of domains.entries()) {
    const check = validateWebDomainEntry(entry, {
      toolName: options.toolName,
      fieldName: options.fieldName,
      index,
      allowPathSuffix: options.allowPathSuffix,
    });
    if (!check.ok) return check.message;
    const prev = seen.get(check.dedupeKey);
    if (prev !== undefined) {
      return `${options.toolName}.${options.fieldName}[${index}] ("${entry}") duplicates ${options.fieldName}[${prev}]`;
    }
    seen.set(check.dedupeKey, index);
  }
  return null;
}

/**
 * Validate `allowed_domains` and `blocked_domains` across all `web_fetch` and
 * `web_search` tool configs in an agent's tool list (#296).
 */
export function validateAgentWebToolDomainConfigs(
  tools: readonly (AgentToolInput | AgentTool)[],
): string | null {
  for (const tool of tools) {
    if (tool.type !== "agent_toolset_20260401") continue;
    for (const config of tool.configs ?? []) {
      if (config.name !== "web_fetch" && config.name !== "web_search") continue;
      const webConfig = config as Extract<
        AgentToolConfigInput,
        { name: "web_fetch" | "web_search" }
      >;
      const allowed = webConfig.allowedDomains;
      const blocked = webConfig.blockedDomains;
      if (allowed != null && blocked != null) {
        return `${config.name} cannot specify both allowed_domains and blocked_domains`;
      }
      if (config.name === "web_fetch") {
        const maxTokens = (
          config as Extract<AgentToolConfigInput, { name: "web_fetch" }>
        ).maxContentTokens;
        if (
          maxTokens !== undefined &&
          maxTokens !== null &&
          (!Number.isInteger(maxTokens) || maxTokens < 1)
        ) {
          return "web_fetch.max_content_tokens must be a positive integer";
        }
      }
      const allowPathSuffix = config.name === "web_search";
      if (allowed != null) {
        const err = validateWebDomainList(allowed, {
          toolName: config.name,
          fieldName: "allowed_domains",
          allowPathSuffix,
        });
        if (err !== null) return err;
      }
      if (blocked != null) {
        const err = validateWebDomainList(blocked, {
          toolName: config.name,
          fieldName: "blocked_domains",
          allowPathSuffix,
        });
        if (err !== null) return err;
      }
    }
  }
  return null;
}

/**
 * Check whether a target URL matches a single `allowed_domains` / `blocked_domains`
 * entry. Domain entries cover the host AND all its subdomains; `web_search`
 * entries may also specify a boundary-safe path prefix (e.g. `example.com/docs`).
 */
export function matchesWebDomainEntry(
  url: URL,
  entry: string,
  options: { allowPathSuffix: boolean },
): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const targetHost = normalizeHostname(url.hostname);
  if (targetHost === null) return false;
  const parsed = parseWebDomainEntry(entry, options);
  if (parsed === null) return false;
  const hostMatch =
    targetHost === parsed.host || targetHost.endsWith(`.${parsed.host}`);
  if (!hostMatch) return false;
  if (!options.allowPathSuffix || parsed.pathPrefix === null || parsed.pathPrefix === "/") {
    return true;
  }
  const pathname = url.pathname || "/";
  return pathname === parsed.pathPrefix || pathname.startsWith(`${parsed.pathPrefix}/`);
}

export type WebToolUrlPolicyDecision =
  | { allowed: true; url: URL }
  | { allowed: false; code: "invalid_url" | "url_not_allowed"; reason: string };

/**
 * Evaluate combined Environment networking (`limited` `allowed_hosts`) and
 * tool-level (`allowed_domains` / `blocked_domains`) policy for one target URL.
 */
export function evaluateWebToolUrlPolicy(
  urlInput: string | URL,
  options: {
    toolName: "web_fetch" | "web_search";
    networking?: EnvironmentNetworkingLike | null;
    allowedDomains?: readonly string[];
    blockedDomains?: readonly string[];
    allowPathSuffix: boolean;
  },
): WebToolUrlPolicyDecision {
  let url: URL;
  try {
    url = typeof urlInput === "string" ? new URL(urlInput) : new URL(urlInput.toString());
  } catch {
    return { allowed: false, code: "invalid_url", reason: "Invalid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      allowed: false,
      code: "invalid_url",
      reason: `URL protocol "${url.protocol}" is not allowed (only http/https)`,
    };
  }

  const hostname = url.hostname;
  if (options.networking?.type === "limited") {
    const allowedHosts = readAllowedHosts(options.networking);
    if (!isHostAllowedByAllowedHosts(hostname, allowedHosts)) {
      return {
        allowed: false,
        code: "url_not_allowed",
        reason: `url_not_allowed: Host "${hostname}" is not allowed. Allowed hosts: ${allowedHosts.join(", ") || "(none)"}`,
      };
    }
  }

  if (options.allowedDomains !== undefined) {
    const matched = options.allowedDomains.some((entry) =>
      matchesWebDomainEntry(url, entry, { allowPathSuffix: options.allowPathSuffix }),
    );
    if (!matched) {
      return {
        allowed: false,
        code: "url_not_allowed",
        reason: `url_not_allowed: Host "${hostname}" is not allowed by ${options.toolName} allowed_domains`,
      };
    }
  }

  if (options.blockedDomains !== undefined) {
    const blocked = options.blockedDomains.some((entry) =>
      matchesWebDomainEntry(url, entry, { allowPathSuffix: options.allowPathSuffix }),
    );
    if (blocked) {
      return {
        allowed: false,
        code: "url_not_allowed",
        reason: `url_not_allowed: Host "${hostname}" is blocked by ${options.toolName} blocked_domains`,
      };
    }
  }

  return { allowed: true, url };
}

/**
 * Determine whether EVERY host matched by a tool `allowed_domains` entry
 * (the domain itself AND all of its subdomains) is covered by the environment's
 * `allowed_hosts` patterns (where bare `example.com` is exact-only and
 * `*.example.com` is subdomains-only).
 *
 * Necessary & sufficient conditions:
 * 1. Apex `d` is matched by some pattern in `allowed_hosts`.
 * 2. All subdomains `*.d` are covered by some wildcard `*.w` in `allowed_hosts`
 *    where `d === w` or `d.endsWith("." + w)`.
 */
export function isWebDomainCoveredByAllowedHosts(
  entry: string,
  allowedHosts: readonly string[],
  options: { allowPathSuffix: boolean },
): {
  covered: boolean;
  host: string | null;
  missing?: "invalid" | "apex_and_subdomains" | "apex" | "subdomains";
} {
  const parsed = parseWebDomainEntry(entry, options);
  if (parsed === null) {
    return { covered: false, host: null, missing: "invalid" };
  }
  const { host } = parsed;
  const apexCovered = isHostAllowedByAllowedHosts(host, allowedHosts);
  const subdomainsCovered = allowedHosts.some((pattern) => {
    const p = parseHostPattern(pattern);
    if (p === null || !p.wildcard) return false;
    return host === p.host || host.endsWith(`.${p.host}`);
  });
  if (apexCovered && subdomainsCovered) {
    return { covered: true, host };
  }
  if (!apexCovered && !subdomainsCovered) {
    return { covered: false, host, missing: "apex_and_subdomains" };
  }
  return {
    covered: false,
    host,
    missing: apexCovered ? "subdomains" : "apex",
  };
}

function validateAgentConfigAgainstLimitedEnvironment(
  agentLabel: string,
  mcpServers: readonly AgentMcpServer[],
  tools: readonly AgentTool[],
  networking: Extract<
    Extract<EnvironmentConfig, { type: "cloud" }>["networking"],
    { type: "limited" }
  >,
): string | null {
  // #294: allow_mcp_servers check (default false)
  if (networking.allowMcpServers !== true) {
    for (const server of mcpServers) {
      if (server.type !== "url") continue;
      const check = isMcpServerHostAllowed(server.url, networking);
      if (!check.allowed) {
        if (check.reason === "invalid_url") {
          return `${agentLabel} MCP server "${server.name}" has an invalid URL "${server.url}"`;
        }
        return `${agentLabel} MCP server "${server.name}" host "${check.host}" is not allowed by environment limited networking (add "${check.host}" to allowed_hosts or set allow_mcp_servers to true)`;
      }
    }
  }

  // #296: tool allowed_domains must stay within environment allowed_hosts
  for (const tool of tools) {
    if (tool.type !== "agent_toolset_20260401") continue;
    for (const config of tool.configs) {
      if (config.name !== "web_fetch" && config.name !== "web_search") continue;
      if (config.allowedDomains === undefined) continue;
      const allowPathSuffix = config.name === "web_search";
      for (const [index, entry] of config.allowedDomains.entries()) {
        const coverage = isWebDomainCoveredByAllowedHosts(
          entry,
          networking.allowedHosts,
          { allowPathSuffix },
        );
        if (!coverage.covered) {
          if (coverage.missing === "subdomains" && coverage.host !== null) {
            return `${agentLabel} ${config.name}.allowed_domains[${index}] ("${entry}") matches subdomains of "${coverage.host}" that are not permitted by environment allowed_hosts (add "*.${coverage.host}" to allowed_hosts)`;
          }
          if (coverage.missing === "apex" && coverage.host !== null) {
            return `${agentLabel} ${config.name}.allowed_domains[${index}] ("${entry}") matches apex host "${coverage.host}" which is not permitted by environment allowed_hosts (add "${coverage.host}" to allowed_hosts)`;
          }
          return `${agentLabel} ${config.name}.allowed_domains[${index}] ("${entry}") exceeds environment allowed_hosts`;
        }
      }
    }
  }

  return null;
}

/**
 * Validate a session's effective agent (plus any resolved predefined subagents)
 * against the target Environment on Session create / update (#294 & #296).
 */
export function validateSessionAgentNetworking(
  sessionAgent: SessionAgent,
  environment: Environment,
): string | null {
  if (
    environment.config.type !== "cloud" ||
    environment.config.networking.type !== "limited"
  ) {
    return null;
  }
  const networking = environment.config.networking;

  const primaryError = validateAgentConfigAgainstLimitedEnvironment(
    "Agent",
    sessionAgent.mcpServers,
    sessionAgent.tools,
    networking,
  );
  if (primaryError !== null) return primaryError;

  const subagents = sessionAgent.multiagent?.subagents;
  if (subagents?.type === "enabled") {
    for (const member of subagents.predefinedAgents) {
      if (member.type !== "agent") continue;
      const memberError = validateAgentConfigAgainstLimitedEnvironment(
        `Subagent "${member.id}"`,
        member.mcpServers,
        member.tools,
        networking,
      );
      if (memberError !== null) return memberError;
    }
  }

  return null;
}

function formatParsedWebDomainEntry(entry: ParsedWebDomainEntry): string {
  return entry.pathPrefix === null || entry.pathPrefix === "/"
    ? entry.host
    : `${entry.host}${entry.pathPrefix}`;
}

function parsedEntryCovers(
  broader: ParsedWebDomainEntry,
  narrower: ParsedWebDomainEntry,
  allowPathSuffix: boolean,
): boolean {
  const hostCovered =
    narrower.host === broader.host || narrower.host.endsWith(`.${broader.host}`);
  if (!hostCovered) return false;
  if (!allowPathSuffix || broader.pathPrefix === null || broader.pathPrefix === "/") {
    return true;
  }
  if (narrower.pathPrefix === null || narrower.pathPrefix === "/") return false;
  return (
    narrower.pathPrefix === broader.pathPrefix ||
    narrower.pathPrefix.startsWith(`${broader.pathPrefix}/`)
  );
}

function intersectParsedEntries(
  a: ParsedWebDomainEntry,
  b: ParsedWebDomainEntry,
  allowPathSuffix: boolean,
): ParsedWebDomainEntry | null {
  let host: string;
  if (a.host === b.host || a.host.endsWith(`.${b.host}`)) {
    host = a.host;
  } else if (b.host.endsWith(`.${a.host}`)) {
    host = b.host;
  } else {
    return null;
  }

  if (!allowPathSuffix) {
    return { host, pathPrefix: null };
  }

  const pa = a.pathPrefix === "/" ? null : a.pathPrefix;
  const pb = b.pathPrefix === "/" ? null : b.pathPrefix;
  if (pa === null) return { host, pathPrefix: pb };
  if (pb === null) return { host, pathPrefix: pa };
  if (pa === pb || pa.startsWith(`${pb}/`)) return { host, pathPrefix: pa };
  if (pb.startsWith(`${pa}/`)) return { host, pathPrefix: pb };
  return null;
}

/**
 * Exact set intersection of two `allowed_domains` lists (handling host/subdomain
 * hierarchy and optional `web_search` path prefixes).
 */
export function intersectWebDomainLists(
  first: readonly string[],
  second: readonly string[],
  options: { allowPathSuffix: boolean },
): string[] {
  const parsedFirst = first
    .map((entry) => parseWebDomainEntry(entry, options))
    .filter((entry): entry is ParsedWebDomainEntry => entry !== null);
  const parsedSecond = second
    .map((entry) => parseWebDomainEntry(entry, options))
    .filter((entry): entry is ParsedWebDomainEntry => entry !== null);

  const candidates: ParsedWebDomainEntry[] = [];
  for (const a of parsedFirst) {
    for (const b of parsedSecond) {
      const hit = intersectParsedEntries(a, b, options.allowPathSuffix);
      if (hit !== null) candidates.push(hit);
    }
  }

  // Deduplicate and prune entries already covered by a broader entry in the intersection.
  const deduped: ParsedWebDomainEntry[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = formatParsedWebDomainEntry(candidate).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidate);
  }

  return deduped
    .filter(
      (candidate, idx) =>
        !deduped.some(
          (other, otherIdx) =>
            otherIdx !== idx &&
            parsedEntryCovers(other, candidate, options.allowPathSuffix),
        ),
    )
    .map(formatParsedWebDomainEntry);
}

/**
 * Union of two `blocked_domains` lists (case-insensitive deduplication).
 */
export function unionWebDomainLists(
  first: readonly string[],
  second: readonly string[],
  options: { allowPathSuffix: boolean },
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of [...first, ...second]) {
    const parsed = parseWebDomainEntry(entry, options);
    const key = parsed
      ? formatParsedWebDomainEntry(parsed).toLowerCase()
      : entry.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed ? formatParsedWebDomainEntry(parsed) : entry);
  }
  return out;
}

/**
 * Combine parent and child web-tool domain policies for multi-agent delegation:
 * - `allowedDomains` is intersected (narrowed) when both exist, or inherited when only one exists.
 * - `blockedDomains` is unioned.
 */
export function combineWebToolDomainPolicies(
  parent: WebToolDomainPolicy | undefined,
  child: WebToolDomainPolicy | undefined,
  options: { allowPathSuffix: boolean },
): WebToolDomainPolicy | undefined {
  const parentAllowed = parent?.allowedDomains;
  const childAllowed = child?.allowedDomains;
  const parentBlocked = parent?.blockedDomains;
  const childBlocked = child?.blockedDomains;

  let allowedDomains: string[] | undefined;
  if (parentAllowed !== undefined && childAllowed !== undefined) {
    allowedDomains = intersectWebDomainLists(parentAllowed, childAllowed, options);
  } else if (parentAllowed !== undefined) {
    allowedDomains = [...parentAllowed];
  } else if (childAllowed !== undefined) {
    allowedDomains = [...childAllowed];
  }

  let blockedDomains: string[] | undefined;
  if (parentBlocked !== undefined && childBlocked !== undefined) {
    blockedDomains = unionWebDomainLists(parentBlocked, childBlocked, options);
  } else if (parentBlocked !== undefined) {
    blockedDomains = [...parentBlocked];
  } else if (childBlocked !== undefined) {
    blockedDomains = [...childBlocked];
  }

  if (allowedDomains === undefined && blockedDomains === undefined) {
    return undefined;
  }
  return {
    ...(allowedDomains !== undefined && { allowedDomains }),
    ...(blockedDomains !== undefined && { blockedDomains }),
  };
}

function extractDomainWebToolPolicy(
  tools: readonly AgentTool[],
  toolName: "web_fetch" | "web_search",
): WebToolDomainPolicy | undefined {
  for (const tool of tools) {
    if (tool.type !== "agent_toolset_20260401") continue;
    for (const config of tool.configs) {
      if (config.name !== toolName) continue;
      if (config.allowedDomains === undefined && config.blockedDomains === undefined) {
        return undefined;
      }
      return {
        ...(config.allowedDomains !== undefined && { allowedDomains: config.allowedDomains }),
        ...(config.blockedDomains !== undefined && { blockedDomains: config.blockedDomains }),
      };
    }
  }
  return undefined;
}

/**
 * Narrow a subagent's domain `AgentTool[]` with the parent agent's `web_fetch`
 * and `web_search` domain policies (`allowedDomains` intersect, `blockedDomains` union).
 */
export function narrowSubagentDomainTools(
  parentTools: readonly AgentTool[],
  childTools: readonly AgentTool[],
): AgentTool[] {
  const parentFetch = extractDomainWebToolPolicy(parentTools, "web_fetch");
  const parentSearch = extractDomainWebToolPolicy(parentTools, "web_search");
  if (parentFetch === undefined && parentSearch === undefined) {
    return childTools.map((tool) => structuredClone(tool));
  }
  const parentPolicies: Record<"web_fetch" | "web_search", WebToolDomainPolicy | undefined> = {
    web_fetch: parentFetch,
    web_search: parentSearch,
  };

  return childTools.map((tool) => {
    if (tool.type !== "agent_toolset_20260401") return structuredClone(tool);
    const nextConfigs = tool.configs.map((config) => structuredClone(config));
    for (const toolName of ["web_fetch", "web_search"] as const) {
      const parentPolicy = parentPolicies[toolName];
      if (parentPolicy === undefined) continue;
      const allowPathSuffix = toolName === "web_search";
      const idx = nextConfigs.findIndex((c) => c.name === toolName);
      if (idx >= 0) {
        const existing = nextConfigs[idx] as Extract<
          AgentTool["type"] extends never ? never : typeof nextConfigs[number],
          { name: typeof toolName }
        >;
        const childPolicy: WebToolDomainPolicy | undefined =
          existing.allowedDomains !== undefined || existing.blockedDomains !== undefined
            ? {
                ...(existing.allowedDomains !== undefined && {
                  allowedDomains: existing.allowedDomains,
                }),
                ...(existing.blockedDomains !== undefined && {
                  blockedDomains: existing.blockedDomains,
                }),
              }
            : undefined;
        const combined = combineWebToolDomainPolicies(parentPolicy, childPolicy, {
          allowPathSuffix,
        });
        const updated = { ...existing };
        delete updated.allowedDomains;
        delete updated.blockedDomains;
        if (combined?.allowedDomains !== undefined) {
          updated.allowedDomains = [...combined.allowedDomains];
        }
        if (combined?.blockedDomains !== undefined) {
          updated.blockedDomains = [...combined.blockedDomains];
        }
        nextConfigs[idx] = updated;
      } else {
        const combined = combineWebToolDomainPolicies(parentPolicy, undefined, {
          allowPathSuffix,
        });
        if (combined !== undefined) {
          const base = {
            enabled: tool.defaultConfig.enabled,
            permissionPolicy: structuredClone(tool.defaultConfig.permissionPolicy),
            ...(combined.allowedDomains !== undefined && {
              allowedDomains: [...combined.allowedDomains],
            }),
            ...(combined.blockedDomains !== undefined && {
              blockedDomains: [...combined.blockedDomains],
            }),
          };
          nextConfigs.push(
            toolName === "web_fetch"
              ? { name: "web_fetch", type: "web_fetch", ...base }
              : { name: "web_search", type: "web_search", ...base },
          );
        }
      }
    }
    return {
      ...tool,
      defaultConfig: structuredClone(tool.defaultConfig),
      configs: nextConfigs,
    };
  });
}

function extractRuntimeWebToolPolicy(
  tools: readonly Record<string, unknown>[],
  toolName: "web_fetch" | "web_search",
): WebToolDomainPolicy | undefined {
  for (const tool of tools) {
    if (tool.type !== "agent_toolset_20260401") continue;
    const configs = Array.isArray(tool.configs)
      ? (tool.configs as Array<Record<string, unknown>>)
      : [];
    for (const config of configs) {
      if (config.name !== toolName) continue;
      const allowed = Array.isArray(config.allowed_domains)
        ? (config.allowed_domains as string[])
        : undefined;
      const blocked = Array.isArray(config.blocked_domains)
        ? (config.blocked_domains as string[])
        : undefined;
      if (allowed === undefined && blocked === undefined) return undefined;
      return {
        ...(allowed !== undefined && { allowedDomains: allowed }),
        ...(blocked !== undefined && { blockedDomains: blocked }),
      };
    }
  }
  return undefined;
}

/**
 * Narrow a subagent's snake_case runtime `tools` array with the parent agent's
 * `web_fetch` and `web_search` domain policies (`allowed_domains` intersect,
 * `blocked_domains` union).
 */
export function narrowSubagentRuntimeTools<T extends Record<string, unknown>>(
  parentTools: readonly T[],
  childTools: readonly T[],
): T[] {
  const parentFetch = extractRuntimeWebToolPolicy(parentTools, "web_fetch");
  const parentSearch = extractRuntimeWebToolPolicy(parentTools, "web_search");
  if (parentFetch === undefined && parentSearch === undefined) {
    return childTools.map((tool) => structuredClone(tool));
  }
  const parentPolicies: Record<"web_fetch" | "web_search", WebToolDomainPolicy | undefined> = {
    web_fetch: parentFetch,
    web_search: parentSearch,
  };

  return childTools.map((tool) => {
    const copy = structuredClone(tool) as Record<string, unknown>;
    if (copy.type !== "agent_toolset_20260401") return copy as T;
    const nextConfigs = Array.isArray(copy.configs)
      ? (copy.configs as Array<Record<string, unknown>>)
      : [];
    const defaultCfg = (copy.default_config ?? {}) as Record<string, unknown>;
    for (const toolName of ["web_fetch", "web_search"] as const) {
      const parentPolicy = parentPolicies[toolName];
      if (parentPolicy === undefined) continue;
      const allowPathSuffix = toolName === "web_search";
      const idx = nextConfigs.findIndex((c) => c.name === toolName);
      if (idx >= 0) {
        const existing = nextConfigs[idx]!;
        const childAllowed = Array.isArray(existing.allowed_domains)
          ? (existing.allowed_domains as string[])
          : undefined;
        const childBlocked = Array.isArray(existing.blocked_domains)
          ? (existing.blocked_domains as string[])
          : undefined;
        const childPolicy: WebToolDomainPolicy | undefined =
          childAllowed !== undefined || childBlocked !== undefined
            ? {
                ...(childAllowed !== undefined && { allowedDomains: childAllowed }),
                ...(childBlocked !== undefined && { blockedDomains: childBlocked }),
              }
            : undefined;
        const combined = combineWebToolDomainPolicies(parentPolicy, childPolicy, {
          allowPathSuffix,
        });
        delete existing.allowed_domains;
        delete existing.blocked_domains;
        if (combined?.allowedDomains !== undefined) {
          existing.allowed_domains = [...combined.allowedDomains];
        }
        if (combined?.blockedDomains !== undefined) {
          existing.blocked_domains = [...combined.blockedDomains];
        }
      } else {
        const combined = combineWebToolDomainPolicies(parentPolicy, undefined, {
          allowPathSuffix,
        });
        if (combined !== undefined) {
          nextConfigs.push({
            name: toolName,
            type: toolName,
            enabled: typeof defaultCfg.enabled === "boolean" ? defaultCfg.enabled : true,
            ...(defaultCfg.permission_policy !== undefined && {
              permission_policy: structuredClone(defaultCfg.permission_policy),
            }),
            ...(combined.allowedDomains !== undefined && {
              allowed_domains: [...combined.allowedDomains],
            }),
            ...(combined.blockedDomains !== undefined && {
              blocked_domains: [...combined.blockedDomains],
            }),
          });
        }
      }
    }
    copy.configs = nextConfigs;
    return copy as T;
  });
}

// ─── Sandbox-layer networking enforcement (#295) ───────────────────────

/**
 * Curated public package registries opened by `allow_package_managers: true`
 * (and used by isolated environment-snapshot build sandboxes).
 * Every entry is a valid CMA host pattern (bare hostname or leading `*.`).
 */
export const PACKAGE_REGISTRY_HOSTS: readonly string[] = Object.freeze([
  // Python (PyPI / pip / uv)
  "pypi.org",
  "files.pythonhosted.org",
  "pypi.python.org",
  "bootstrap.pypa.io",
  // Node.js (npm / yarn / pnpm)
  "registry.npmjs.org",
  "*.npmjs.org",
  "registry.yarnpkg.com",
  // Rust (crates.io / rustup)
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "static.rust-lang.org",
  "sh.rustup.rs",
  // Go
  "proxy.golang.org",
  "sum.golang.org",
  "storage.googleapis.com",
  "go.dev",
  "dl.google.com",
  // Ruby (RubyGems)
  "rubygems.org",
  "index.rubygems.org",
  // Java / JVM (Maven / Gradle)
  "repo.maven.apache.org",
  "repo1.maven.org",
  "plugins.gradle.org",
  "services.gradle.org",
  // PHP (Packagist / Composer)
  "packagist.org",
  "repo.packagist.org",
  "getcomposer.org",
  // OS packages (Debian / Ubuntu / Alpine)
  "deb.debian.org",
  "security.debian.org",
  "ftp.debian.org",
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "ports.ubuntu.com",
  "dl-cdn.alpinelinux.org",
  // Container / OCI registries (Docker Hub / GHCR / GCR / Quay)
  "registry-1.docker.io",
  "auth.docker.io",
  "production.cloudflare.docker.com",
  "index.docker.io",
  "ghcr.io",
  "gcr.io",
  "quay.io",
]);

/**
 * Public code-hosting and runtime-distribution hosts opened alongside
 * `PACKAGE_REGISTRY_HOSTS` when `allow_package_managers: true`, aligned with
 * Claude Managed Agents' documented `allow_package_managers` host set.
 */
export const PACKAGE_CODE_HOSTS: readonly string[] = Object.freeze([
  "github.com",
  "api.github.com",
  "raw.githubusercontent.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "*.githubusercontent.com",
  "gitlab.com",
  "registry.gitlab.com",
  "bitbucket.org",
  "nodejs.org",
]);

/**
 * Complete curated CMA host list opened when
 * `Environment.config.networking.allow_package_managers === true`.
 */
export const CMA_PACKAGE_MANAGER_HOSTS: readonly string[] = Object.freeze([
  ...PACKAGE_REGISTRY_HOSTS,
  ...PACKAGE_CODE_HOSTS,
]);

export interface McpServerHostSource {
  readonly type?: string;
  readonly url?: string;
}

export interface AgentMcpHostSource {
  readonly mcpServers?: readonly McpServerHostSource[];
  readonly mcp_servers?: readonly McpServerHostSource[];
  readonly multiagent?: {
    readonly subagents?: {
      readonly type?: string;
      readonly predefinedAgents?: readonly (AgentMcpHostSource | { readonly type: string })[];
      readonly predefined_agents?: readonly (AgentMcpHostSource | { readonly type: string })[];
    } | null;
  } | null;
}

/**
 * Extract unique, normalized, non-IP HTTP(S) hostnames from an Agent's MCP
 * servers (including predefined subagents). Supports both camelCase domain
 * snapshots and snake_case runtime snapshots.
 */
export function extractMcpServerHosts(
  agent: AgentMcpHostSource | null | undefined,
): string[] {
  if (!agent) return [];
  const hosts = new Set<string>();
  const collect = (source: AgentMcpHostSource | { readonly type: string } | null | undefined) => {
    if (!source || typeof source !== "object") return;
    const candidate = source as AgentMcpHostSource;
    const servers = candidate.mcpServers ?? candidate.mcp_servers ?? [];
    for (const server of servers) {
      if (server.type !== undefined && server.type !== "url") continue;
      if (typeof server.url !== "string" || server.url.length === 0) continue;
      let parsed: URL;
      try {
        parsed = new URL(server.url);
      } catch {
        continue;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      const host = normalizeHostname(parsed.hostname);
      if (host !== null && !isIpLiteral(host)) {
        hosts.add(host);
      }
    }
    const subagents = candidate.multiagent?.subagents;
    if (subagents?.type === "enabled") {
      const members = subagents.predefinedAgents ?? subagents.predefined_agents ?? [];
      for (const member of members) {
        collect(member);
      }
    }
  };
  collect(agent);
  return [...hosts].sort();
}

/**
 * Extract unique, normalized HTTP(S) hostnames from attached
 * `github_repository` / `github_repo` Session resources so they remain
 * reachable as platform channels under `limited` networking.
 */
export function extractRepositoryChannelHosts(
  resources: readonly { type: string; url?: unknown; repo_url?: unknown }[],
): string[] {
  const hosts = new Set<string>();
  for (const resource of resources) {
    if (resource.type !== "github_repository" && resource.type !== "github_repo") continue;
    const raw = typeof resource.url === "string"
      ? resource.url
      : typeof resource.repo_url === "string"
        ? resource.repo_url
        : null;
    if (raw === null) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        const host = normalizeHostname(parsed.hostname);
        if (host !== null) hosts.add(host);
      }
    } catch {
      // Ignore malformed repository URLs
    }
  }
  return [...hosts].sort();
}

export interface SandboxEgressNetworkingPolicy {
  readonly type: "unrestricted" | "limited";
  readonly allowedHosts: readonly string[];
  readonly packageHosts: readonly string[];
  readonly mcpHosts: readonly string[];
  readonly channelHosts: readonly string[];
  readonly gatewayHosts?: readonly string[];
}

export type SandboxEgressDecisionRule =
  | "unrestricted"
  | "allowed_host"
  | "package_manager"
  | "mcp_server"
  | "platform_channel"
  | "egress_gateway"
  | "networking_limited";

export interface SandboxEgressDecision {
  readonly decision: "allow" | "deny";
  readonly host: string;
  readonly rule: SandboxEgressDecisionRule;
}

export interface SandboxEgressAuditEvent {
  readonly op: "sandbox.egress.decision";
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly host: string;
  readonly decision: "allow" | "deny";
  readonly rule: SandboxEgressDecisionRule;
  readonly protocol?: string;
  readonly method?: string;
}

/**
 * CMA-aligned 403 response body for a blocked outbound request, explicitly
 * naming the blocked host.
 */
export function formatBlockedEgressMessage(host: string): string {
  return `Outbound request to host "${host}" blocked by environment networking policy`;
}

function normalizeEgressTargetHost(hostname: string): string {
  const bare = hostname.trim().replace(/^\[|\]$/gu, "").replace(/\.+$/u, "");
  return normalizeHostname(bare) ?? bare.toLowerCase();
}

function normalizeHostList(hosts: readonly string[] | undefined): string[] {
  if (!hosts || hosts.length === 0) return [];
  const out = new Set<string>();
  for (const entry of hosts) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const parsed = parseHostPattern(trimmed);
    if (parsed !== null) {
      out.add(parsed.wildcard ? `*.${parsed.host}` : parsed.host);
    } else {
      out.add(trimmed.toLowerCase());
    }
  }
  return [...out].sort();
}

/**
 * Compile an Environment's `networking` configuration plus Session MCP hosts,
 * attached platform channels (e.g. `github_repository`), and optional gateway
 * hosts into a deterministic sandbox egress policy.
 */
export function compileSandboxEgressNetworkingPolicy(input: {
  networking?: EnvironmentNetworkingLike | null;
  mcpHosts?: readonly string[];
  channelHosts?: readonly string[];
  gatewayHosts?: readonly string[];
}): SandboxEgressNetworkingPolicy {
  const gatewayHosts = normalizeHostList(input.gatewayHosts);
  const net = input.networking;
  if (!net || net.type !== "limited") {
    return {
      type: "unrestricted",
      allowedHosts: [],
      packageHosts: [],
      mcpHosts: [],
      channelHosts: [],
      ...(gatewayHosts.length > 0 ? { gatewayHosts } : {}),
    };
  }
  const allowPackageManagers =
    net.allowPackageManagers === true || net.allow_package_managers === true;
  const allowMcpServers =
    net.allowMcpServers === true || net.allow_mcp_servers === true;
  return {
    type: "limited",
    allowedHosts: [...readAllowedHosts(net)],
    packageHosts: allowPackageManagers ? [...CMA_PACKAGE_MANAGER_HOSTS] : [],
    mcpHosts: allowMcpServers ? normalizeHostList(input.mcpHosts) : [],
    channelHosts: normalizeHostList(input.channelHosts),
    ...(gatewayHosts.length > 0 ? { gatewayHosts } : {}),
  };
}

/**
 * Evaluate a single outbound request hostname against a compiled sandbox
 * networking policy. Deterministic across Cloudflare, Node, and in-sandbox
 * relays. Invalid/malformed stored patterns fail closed (`deny`).
 */
export function evaluateSandboxEgressHost(
  policy: SandboxEgressNetworkingPolicy | null | undefined,
  hostname: string,
): SandboxEgressDecision {
  const host = normalizeEgressTargetHost(hostname);
  if (!policy || policy.type !== "limited") {
    return { decision: "allow", host, rule: "unrestricted" };
  }
  if (policy.allowedHosts.some((pattern) => matchesAllowedHost(host, pattern))) {
    return { decision: "allow", host, rule: "allowed_host" };
  }
  if (policy.packageHosts.some((pattern) => matchesAllowedHost(host, pattern))) {
    return { decision: "allow", host, rule: "package_manager" };
  }
  if (policy.mcpHosts.some((pattern) => matchesAllowedHost(host, pattern))) {
    return { decision: "allow", host, rule: "mcp_server" };
  }
  if (policy.channelHosts.some((pattern) => matchesAllowedHost(host, pattern))) {
    return { decision: "allow", host, rule: "platform_channel" };
  }
  if (policy.gatewayHosts?.some((pattern) => matchesAllowedHost(host, pattern))) {
    return { decision: "allow", host, rule: "egress_gateway" };
  }
  return { decision: "deny", host, rule: "networking_limited" };
}

/** True when `limited` allows zero external hosts (air-gapped / no-net). */
export function isAirGappedLimitedPolicy(
  policy: SandboxEgressNetworkingPolicy | null | undefined,
): boolean {
  if (!policy || policy.type !== "limited") return false;
  return (
    policy.allowedHosts.length === 0 &&
    policy.packageHosts.length === 0 &&
    policy.mcpHosts.length === 0 &&
    policy.channelHosts.length === 0 &&
    (policy.gatewayHosts?.length ?? 0) === 0
  );
}

export function createSandboxEgressAuditEvent(
  decision: SandboxEgressDecision,
  meta: {
    sessionId: string;
    workspaceId?: string;
    protocol?: string;
    method?: string;
  },
): SandboxEgressAuditEvent {
  return {
    op: "sandbox.egress.decision",
    sessionId: meta.sessionId,
    ...(meta.workspaceId !== undefined ? { workspaceId: meta.workspaceId } : {}),
    host: decision.host,
    decision: decision.decision,
    rule: decision.rule,
    ...(meta.protocol !== undefined ? { protocol: meta.protocol } : {}),
    ...(meta.method !== undefined ? { method: meta.method } : {}),
  };
}

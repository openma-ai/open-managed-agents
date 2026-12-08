/**
 * web_fetch HTTP: manual redirects with per-hop environment allowed_hosts
 * and tool allowed_domains / blocked_domains checks.
 */

import {
  evaluateWebToolUrlPolicy,
  type EnvironmentNetworkingLike,
} from "@open-managed-agents/domain/networking";
import { httpFetchErrorMessage, mergeAbortSignals } from "./tool-http-fetch";

export const WEB_FETCH_TIMEOUT_MS = 20_000;
export const WEB_FETCH_RAW_TIMEOUT_MS = 30_000;

/** Environment networking fields applied to web_fetch outbound requests. */
export interface WebFetchNetworking extends EnvironmentNetworkingLike {
  type?: "unrestricted" | "limited" | string;
  allowed_hosts?: string[];
  allow_mcp_servers?: boolean;
  allow_package_managers?: boolean;
}

export interface WebFetchDomainPolicy {
  allowed_domains?: readonly string[];
  blocked_domains?: readonly string[];
}

export type WebFetchHttpErrorCode =
  | "invalid_url"
  | "url_not_allowed"
  | "too_many_redirects";

export class WebFetchHttpError extends Error {
  readonly code: WebFetchHttpErrorCode;
  constructor(message: string, code: WebFetchHttpErrorCode = "invalid_url") {
    super(message);
    this.name = "WebFetchHttpError";
    this.code = code;
  }
}

export function assertWebFetchUrlAllowed(
  urlInput: string | URL,
  networking?: WebFetchNetworking | null,
  domainPolicy?: WebFetchDomainPolicy | null,
): URL {
  const decision = evaluateWebToolUrlPolicy(urlInput, {
    toolName: "web_fetch",
    networking,
    allowedDomains: domainPolicy?.allowed_domains,
    blockedDomains: domainPolicy?.blocked_domains,
    allowPathSuffix: false,
  });
  if (!decision.allowed) {
    throw new WebFetchHttpError(decision.reason, decision.code);
  }
  return decision.url;
}

export function webFetchGuardError(
  url: string,
  networking?: WebFetchNetworking,
  domainPolicy?: WebFetchDomainPolicy | null,
): string | null {
  try {
    assertWebFetchUrlAllowed(url, networking, domainPolicy);
    return null;
  } catch (err) {
    return `Error: ${(err as WebFetchHttpError).message}`;
  }
}

export function webFetchHttpErrorMessage(err: unknown, timeoutMs = WEB_FETCH_TIMEOUT_MS): string {
  if (err instanceof WebFetchHttpError) return err.message;
  return httpFetchErrorMessage(err, timeoutMs);
}

export interface WebFetchHttpOptions {
  networking?: WebFetchNetworking | null;
  domainPolicy?: WebFetchDomainPolicy | null;
  timeoutMs?: number;
  abortSignal?: AbortSignal | null;
  maxRedirects?: number;
}

const DEFAULT_MAX_REDIRECTS = 10;

export async function fetchWebFetchUrl(
  input: string | URL,
  init: RequestInit = {},
  options: WebFetchHttpOptions = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? WEB_FETCH_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = mergeAbortSignals([init.signal, options.abortSignal, timeoutSignal]);

  let currentUrl = typeof input === "string" ? input : input.toString();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = assertWebFetchUrlAllowed(
      currentUrl,
      options.networking,
      options.domainPolicy,
    );

    const response = await fetch(url.toString(), {
      ...init,
      redirect: "manual",
      signal,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        return response;
      }
      currentUrl = new URL(location, url).toString();
      continue;
    }

    return response;
  }

  throw new WebFetchHttpError(
    `Too many redirects (max ${maxRedirects})`,
    "too_many_redirects",
  );
}

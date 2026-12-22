// The forwarder's binding (gateway endpoint + this execution's sandbox token
// and the Session id it is sent with) lives in the relay's memory only.
//
// Delivery: the installer writes binding.<deliveryId>.next.json (0600) and
// mv's it to binding.json (atomic rename: a reader sees a whole file or none). The relay claims it by an atomic rename to a private name —
// never read-then-unlink, which could delete a newer delivery landing in
// between — parses and validates it, swaps it in as one object, and deletes
// the claimed file. A malformed delivery is deleted too (it may hold a token)
// and recorded as `error`; the working binding stays. Only the non-secret
// `deliveryId` is published (ready.json) so the installer can confirm it.
import { existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { validateRelayNetworkingPolicy, type RelayNetworkingPolicy } from "./networking-policy.js";

export type { RelayNetworkingPolicy };

export interface RelayBinding {
  /** Fixed for this sandbox; isolated networks use the default 18080. */
  port?: number;
  /** Control-plane HTTPS relay origin; optional only when `policyOnly` is true. */
  endpoint: string;
  /** Sent as the Basic username (the token carries no Session data). */
  sessionId: string;
  /** Sandbox attempt token; optional only when `policyOnly` is true. */
  token: string;
  /** Per-attempt public CA certificate PEM issued by the gateway (#590).
   * Never contains a private key; written to ca.crt and ca-bundle.crt in place.
   * Empty/omitted only when `policyOnly` is true (no TLS MITM occurs). */
  egressCaCert: string;
  ca?: string;
  directory: string;
  inspect?: boolean;
  /** Trust for direct upstreams instead of the public roots (fixtures only). */
  upstreamCa?: string;
  /** Optional guest-local HTTP CONNECT proxy for air-gapped sandboxes without a NIC. */
  upstreamProxy?: string;
  /** Compiled Environment networking policy enforced on HTTP and HTTPS (#295). */
  networking?: RelayNetworkingPolicy;
  /** Policy-only mode (no Vault substitutions, no TLS MITM, no gateway calls):
   * enforces `networking.type === "limited"` on HTTP and HTTPS CONNECT locally. */
  policyOnly?: boolean;
}

export interface RelayBindingDelivery extends Omit<RelayBinding, "directory" | "endpoint" | "token" | "egressCaCert"> {
  endpoint?: string;
  token?: string;
  egressCaCert?: string;
  /** Random, non-secret: echoed in ready.json once consumed. */
  deliveryId: string;
}

export function parseRelayBindingDelivery(text: string, directory: string): { binding: RelayBinding; deliveryId: string } {
  const parsed = JSON.parse(text) as Partial<RelayBindingDelivery>;
  const nonEmpty = (value: unknown): value is string => typeof value === "string" && value !== "";
  if (!nonEmpty(parsed.sessionId) || parsed.sessionId.includes(":")) throw new Error("sessionId is invalid");
  if (!nonEmpty(parsed.deliveryId)) throw new Error("deliveryId is missing");
  const networking = parsed.networking === undefined ? undefined : validateRelayNetworkingPolicy(parsed.networking);
  const policyOnly = parsed.policyOnly === true;
  if (policyOnly) {
    if (networking?.type !== "limited") throw new Error("policyOnly relay requires limited networking policy");
  } else {
    if (!nonEmpty(parsed.endpoint) || new URL(parsed.endpoint).protocol !== "https:") throw new Error("endpoint must be an https URL");
    if (!nonEmpty(parsed.token)) throw new Error("token is missing");
    if (
      !nonEmpty(parsed.egressCaCert)
      || !parsed.egressCaCert.includes("-----BEGIN CERTIFICATE-----")
      || !parsed.egressCaCert.includes("-----END CERTIFICATE-----")
      || parsed.egressCaCert.includes("PRIVATE KEY")
    ) {
      throw new Error("egressCaCert must be a valid CA certificate PEM");
    }
  }
  if (parsed.port !== undefined && (!Number.isSafeInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535)) throw new Error("relay port is invalid");
  if (parsed.upstreamProxy !== undefined) {
    if (!nonEmpty(parsed.upstreamProxy) || new URL(parsed.upstreamProxy).protocol !== "http:") throw new Error("upstreamProxy must be an http URL");
  }
  const { deliveryId, ...rest } = parsed as RelayBindingDelivery;
  const binding: RelayBinding = {
    ...rest,
    endpoint: rest.endpoint ?? "",
    token: rest.token ?? "",
    egressCaCert: rest.egressCaCert ?? "",
    ...(networking === undefined ? {} : { networking }),
    ...(policyOnly ? { policyOnly: true } : {}),
    directory,
  };
  return { binding, deliveryId };
}

export interface RelayBindingState { deliveryId: string | null; error: string | null }

export interface RelayBindingHolder {
  /** Picks up a delivered binding.json, if any. Cheap when there is none. */
  consume(): void;
  /** The in-memory binding (after a consume); throws when there is none. */
  current(): RelayBinding;
  peek(): RelayBinding | null;
  state(): RelayBindingState;
  /** Stop consuming (the relay is exiting): a delivery stays on disk for the next relay. */
  freeze(): void;
}

export function createRelayBindingHolder(directory: string, onChange: (state: RelayBindingState) => void = () => undefined): RelayBindingHolder {
  const file = join(directory, "binding.json");
  const claimed = join(directory, `binding.consuming.${process.pid}`);
  let binding: RelayBinding | null = null;
  let state: RelayBindingState = { deliveryId: null, error: null };
  let frozen = false;
  const consume = () => {
    if (frozen || !existsSync(file)) return;
    try { renameSync(file, claimed); } catch { return; } // gone again: another consume won
    try {
      const next = parseRelayBindingDelivery(readFileSync(claimed, "utf8"), directory);
      binding = next.binding;
      state = { deliveryId: next.deliveryId, error: null };
    } catch (error) {
      state = { deliveryId: state.deliveryId, error: `binding rejected: ${error instanceof Error ? error.message : "unreadable"}` };
      process.stderr.write(`Sandbox credential relay: ${state.error}\n`);
    } finally {
      try { unlinkSync(claimed); } catch {}
    }
    onChange(state);
  };
  return {
    consume,
    current() { consume(); if (binding === null) throw new Error("Sandbox relay has no binding"); return binding; },
    peek: () => binding,
    state: () => state,
    freeze() { frozen = true; },
  };
}

/** HTTP Basic, the same pair a SOCKS5 user/password carries (sandbox-gateway
 * sandboxBasicCredential; duplicated: the relay bundle has no workspace deps). */
export const relayAuthorization = (binding: Pick<RelayBinding, "sessionId" | "token">) =>
  `Basic ${Buffer.from(`${binding.sessionId}:${binding.token}`).toString("base64")}`;

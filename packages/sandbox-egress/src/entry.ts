import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { createRelayBindingHolder, relayAuthorization } from "./relay-binding.js";
import { checkRelayCredential, probeRelayToken } from "./relay-credential-watch.js";
import { RELAY_PROTOCOL } from "./relay-protocol.js";
import { startLocalRelay } from "./local-relay.js";
import { sendDirectHttps } from "./direct-https.js";

const directory = process.argv[2];
if (!directory) throw new Error("Sandbox relay directory required");
const readyFile = join(directory, "ready.json");
const caFile = join(directory, "ca.crt");
const caBundleFile = join(directory, "ca-bundle.crt");

// Defense-in-depth: remove any stale legacy `ca.key` if an older image or relay left one behind.
try { unlinkSync(join(directory, "ca.key")); } catch {}

let exiting = false;
let published: Record<string, unknown> | null = null;
let writtenCaCert: string | null = null;
let activeRelay: { resetCa(): void } | null = null;

/** Atomically update `ca.crt` and `ca-bundle.crt` in place whenever a new attempt
 * rotates its gateway-held CA certificate (#590). Runs before `ready.json` echoes
 * `bindingId`, so commands started after installation always see the new CA. */
const syncCaTrustFiles = (egressCaCert: string) => {
  if (!egressCaCert || writtenCaCert === egressCaCert) return;
  writeFileSync(`${caFile}.next`, egressCaCert);
  renameSync(`${caFile}.next`, caFile);
  writeFileSync(`${caBundleFile}.next`, [...rootCertificates, egressCaCert].join("\n"));
  renameSync(`${caBundleFile}.next`, caBundleFile);
  writtenCaCert = egressCaCert;
  activeRelay?.resetCa();
};

/** ready.json is non-secret: pid, port, protocol, CA paths, consumed deliveryId, last binding error. */
const publish = (fields: Record<string, unknown>) => {
  published = { ...published, ...fields };
  writeFileSync(`${readyFile}.next`, JSON.stringify(published)); renameSync(`${readyFile}.next`, readyFile);
};

const holder = createRelayBindingHolder(directory, (state) => {
  const current = holder.peek();
  if (current !== null && current.egressCaCert) syncCaTrustFiles(current.egressCaCert);
  if (published !== null) publish({ bindingId: state.deliveryId, bindingError: state.error });
});
holder.consume();
// No binding delivered and none in memory: never run (a relay without a token
// would only fail requests, and must not become a direct-egress path).
if (holder.peek() === null) {
  process.stderr.write(`Sandbox credential relay has no binding${holder.state().error ? ` (${holder.state().error})` : ""}\n`);
  process.exit(1);
}
void (async () => {
  if (holder.peek()!.egressCaCert) syncCaTrustFiles(holder.peek()!.egressCaCert);
  const relay = await startLocalRelay(() => holder.current(), { exiting: () => exiting });
  activeRelay = relay;
  // Re-sync in case a newer binding landed while the listener was starting.
  const latest = holder.current();
  if (latest.egressCaCert) syncCaTrustFiles(latest.egressCaCert);
  const hasCa = Boolean(latest.egressCaCert);
  publish({ pid: process.pid, port: relay.port, protocol: RELAY_PROTOCOL, caFile: hasCa ? caFile : null, caBundleFile: hasCa ? caBundleFile : null, bindingId: holder.state().deliveryId, bindingError: holder.state().error });
  const close = async () => {
    exiting = true; holder.freeze(); // /health answers 503; a pending delivery stays for the next relay
    try { if (JSON.parse(readFileSync(readyFile, "utf8")).pid === process.pid) unlinkSync(readyFile); } catch {}
    await relay.close(); process.exit(0);
  };
  process.on("SIGTERM", () => { void close(); }); process.on("SIGINT", () => { void close(); });
  // A token or CA cert replaced without a restart: poll (works on every
  // filesystem; the relay also consumes before every gateway call).
  setInterval(() => holder.consume(), 200).unref();
  // An orphan whose controller disappeared exits once its execution ends:
  // the gateway then answers 401 for its token. Skip in policy-only mode.
  setInterval(() => {
    if (holder.peek()?.policyOnly === true) return;
    void checkRelayCredential({
      read: () => holder.current(),
      probe: (binding) => probeRelayToken(binding, (request) => sendDirectHttps(request, binding.ca, binding.upstreamProxy), relayAuthorization(binding)),
      exit: close,
    });
  }, 30000).unref();
})().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Sandbox credential relay failed";
  publish({ pid: process.pid, bindingId: holder.state().deliveryId, bindingError: message });
  process.stderr.write(`${message}\n`); process.exit(1);
});

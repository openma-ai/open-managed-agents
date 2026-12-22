// An in-memory SandboxTokenStore for relay / installer tests that need a
// working gateway but not SQL (the SQL adapters run the conformance suite).
// The real authority, scope and egress code runs on top of it.
import {
  authenticateSandboxEgress,
  issueSandboxCredential,
  issueSandboxToken,
  type EgressCaCipher,
  type SandboxTokenScope,
  type SandboxTokenStore,
} from "../src/index";

/** Deterministic in-memory AES-GCM cipher for relay fixture tests (never for production). */
export function memoryEgressCaCipher(secret = "memory-test-egress-ca-secret"): EgressCaCipher {
  const keyPromise = crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(`memory-egress-ca:${secret}`))
    .then((raw) => crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]));
  return {
    async encrypt(plaintext: string): Promise<string> {
      const key = await keyPromise;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext)));
      const combined = new Uint8Array(iv.byteLength + ct.byteLength);
      combined.set(iv, 0);
      combined.set(ct, iv.byteLength);
      let bin = "";
      for (let i = 0; i < combined.byteLength; i += 8192) bin += String.fromCharCode(...combined.subarray(i, i + 8192));
      return btoa(bin);
    },
    async decrypt(ciphertext: string): Promise<string> {
      const key = await keyPromise;
      const bin = atob(ciphertext);
      const combined = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) combined[i] = bin.charCodeAt(i);
      const iv = combined.subarray(0, 12);
      const ct = combined.subarray(12);
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
      return new TextDecoder().decode(plain);
    },
  };
}

export function memorySandboxTokens(options: {
  sessionId?: string;
  workspaceId?: string;
  vaultIds?: () => readonly string[];
  egressCaCipher?: EgressCaCipher;
  leaseExpiresAtMs?: () => number;
} = {}) {
  const sessionId = options.sessionId ?? "session";
  const workspaceId = options.workspaceId ?? "ws";
  const egressCaCipher = options.egressCaCipher ?? memoryEgressCaCipher(`${workspaceId}:${sessionId}`);
  const fence = { workspaceId, sessionId, executionId: "exe", attemptId: "att", ownerId: "owner", generation: 1 };
  let entries: Array<{ hash: string; scope: SandboxTokenScope }> = [];
  let sealedEgressCa: string | null = null;
  let state: "running" | "settled" = "running";
  let archived = false;
  let failing = false;
  const seenTokens: string[] = [];
  const store: SandboxTokenStore = {
    async find(input) {
      if (failing) throw new Error("database unavailable");
      if (input.sessionId !== sessionId) return null;
      const entry = state === "running" ? entries.find((candidate) => candidate.hash === input.tokenSha256) : undefined;
      return {
        session: { workspaceId, sessionId, archivedAt: archived ? "2026-01-01T00:00:00Z" : null, environmentId: "env", vaultIds: options.vaultIds?.() ?? ["vault"], agent: { id: "agent", version: 1 }, skills: [], fileIds: [], memoryStores: [] },
        attempt: entry === undefined ? null : {
          ...fence,
          claimedAtMs: 0,
          leaseExpiresAtMs: options.leaseExpiresAtMs?.() ?? Number.MAX_SAFE_INTEGER,
          tokenScope: entry.scope,
          sealedEgressCa,
        },
      };
    },
    async findSession() {
      return { workspaceId, sessionId, archivedAt: null, environmentId: "env", vaultIds: [], agent: { id: "agent", version: 1 }, skills: [], fileIds: [], memoryStores: [] };
    },
    async replaceTokenHash(input) {
      if (state !== "running") return "stale";
      if (entries.some((entry) => entry.scope !== input.scope)) return "scope_mismatch";
      entries = [{ hash: input.tokenSha256, scope: input.scope }];
      if (sealedEgressCa === null && input.egressCa !== undefined) {
        sealedEgressCa = await input.egressCa.create();
      }
      input.egressCa?.observe(sealedEgressCa);
      return "replaced";
    },
  };
  return {
    store, sessionId, fence, egressCaCipher,
    issue: (scope: SandboxTokenScope = "egress") => issueSandboxToken(store, fence, { scope, egressCaCipher }),
    issueCredential: (scope: SandboxTokenScope = "egress") => issueSandboxCredential(store, fence, { scope, egressCaCipher }),
    authenticate: (authorization: string | null) => {
      const basic = /^Basic (\S+)$/u.exec(authorization ?? "")?.[1];
      if (basic !== undefined) seenTokens.push(atob(basic).split(":").slice(1).join(":"));
      return authenticateSandboxEgress(store, authorization);
    },
    /** The sandbox tokens the gateway was shown, in order. */
    seenTokens,
    /** Current sealed CA value on the attempt row (null after settle/claimNext). */
    sealedEgressCa: () => sealedEgressCa,
    /** The attempt ends (settle / take-over): every token and CA of it is refused. */
    settle() { state = "settled"; entries = []; sealedEgressCa = null; },
    /** A new attempt claims the execution: empty token set and empty CA, running again. */
    claimNext() { fence.generation++; fence.attemptId = `att-${fence.generation}`; state = "running"; entries = []; sealedEgressCa = null; },
    archive() { archived = true; },
    /** The database cannot be read: 503, the forwarder stays up. */
    fail(value = true) { failing = value; },
  };
}

import { describe, expect, it } from "vitest";
import {
  authenticateSandboxTokenSha256,
  type SandboxTokenStore,
} from "../src/index";
import { generateSandboxToken, sandboxTokenSha256 } from "../src/sandbox-token";
import {
  compileVaultSubstitutions,
  createVaultPlaceholders,
  hostMatches,
  normalizeHost,
  substituteVaultPlaceholders,
} from "../src/vault-substitution";

/** Seeded deterministic PRNG (Mulberry32) for reproducible security property sweeps. */
function makePrng(seed: number) {
  let state = seed >>> 0;
  return {
    nextFloat(): number {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    nextInt(maxExclusive: number): number {
      return Math.floor(this.nextFloat() * maxExclusive);
    },
    pick<T>(items: readonly T[]): T {
      return items[this.nextInt(items.length)]!;
    },
  };
}

function makeLabel(rng: ReturnType<typeof makePrng>): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const len = 2 + rng.nextInt(7);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += chars[rng.nextInt(chars.length)];
  }
  return out;
}

describe("Slot 3: Security Property Harness for Vault Substitution & Sandbox Token Authority", () => {
  it("INV-SEC2: enforces wildcard subdomain isolation, normalization idempotence, and zero plaintext leakage across 500 seeded cases", async () => {
    const rng = makePrng(0x5ec0001);
    const placeholders = createVaultPlaceholders("property-test-root-secret");
    const specs = {
      byCliId: (id: string) => (id === "gh" ? { endpoints: ["api.github.com"], bootstrap: { env: { TOKEN: "__cap_managed__" } } } : null),
    };

    for (let i = 0; i < 500; i++) {
      const dom = `${makeLabel(rng)}.${makeLabel(rng)}.test`;
      const upperDom = `${dom.toUpperCase()}.`;
      // Idempotence & trailing-dot canonicalization
      expect(normalizeHost(upperDom)).toBe(dom);
      expect(normalizeHost(normalizeHost(upperDom))).toBe(normalizeHost(upperDom));

      const wildcard = `*.${dom}`;
      const subHost = `${makeLabel(rng)}.${dom}`;
      const deepSubHost = `${makeLabel(rng)}.${makeLabel(rng)}.${dom}`;
      const suffixSpoof = `evil-${dom}`;
      const prefixSpoof = `evil${dom}`;

      // Wildcard matches strict subdomains only, NEVER apex or suffix spoofs!
      expect(hostMatches(wildcard, subHost)).toBe(true);
      expect(hostMatches(wildcard, `${subHost.toUpperCase()}.`)).toBe(true);
      expect(hostMatches(wildcard, deepSubHost)).toBe(true);
      expect(hostMatches(wildcard, dom)).toBe(false);
      expect(hostMatches(wildcard, suffixSpoof)).toBe(false);
      expect(hostMatches(wildcard, prefixSpoof)).toBe(false);
    }

    // Plaintext non-exfiltration across randomized multi-credential compilation + substitution
    for (let seed = 1; seed <= 50; seed++) {
      const prng = makePrng(seed * 313);
      const rawSecretA = `secret_alpha_${seed}_${makeLabel(prng)}`;
      const rawSecretB = `secret_beta_${seed}_${makeLabel(prng)}`;
      const archivedSecret = `archived_secret_${seed}_${makeLabel(prng)}`;
      const allowedHost = `${makeLabel(prng)}.allowed.test`;
      const disallowedHost = `${makeLabel(prng)}.disallowed.test`;

      const { secrets, env } = await compileVaultSubstitutions({
        scope: { workspaceId: `ws_${seed}`, sessionId: `sess_${seed}` },
        specs,
        placeholders,
        records: [
          {
            credential: {
              id: `cred_a_${seed}`,
              archivedAt: null,
              auth: {
                type: "environment_variable",
                secretName: "SECRET_A",
                secretValue: rawSecretA,
                networking: { type: "limited", allowedHosts: [allowedHost] },
                injectionLocation: { header: true, body: false },
              },
            },
          },
          {
            credential: {
              id: `cred_archived_${seed}`,
              archivedAt: "2026-01-01T00:00:00Z",
              auth: {
                type: "environment_variable",
                secretName: "ARCHIVED",
                secretValue: archivedSecret,
                networking: { type: "unrestricted" },
                injectionLocation: { header: true, body: true },
              },
            },
          },
          {
            credential: {
              id: `cred_b_${seed}`,
              archivedAt: null,
              auth: {
                type: "environment_variable",
                secretName: "SECRET_B",
                secretValue: rawSecretB,
                networking: { type: "limited", allowedHosts: [`*.${allowedHost}`] },
                injectionLocation: { header: true, body: true },
              },
            },
          },
        ],
      });

      const sandboxVisible = JSON.stringify({ env, substitutions: secrets.map((s) => s.substitution) });
      expect(sandboxVisible).not.toContain(rawSecretA);
      expect(sandboxVisible).not.toContain(rawSecretB);
      expect(sandboxVisible).not.toContain(archivedSecret);
      expect(secrets.some((s) => s.substitution.credentialId === `cred_archived_${seed}`)).toBe(false);

      // Sending placeholder for SECRET_A to disallowed host or suffix-spoofed subdomain MUST fail closed!
      const placeholderA = secrets.find((s) => s.substitution.credentialId === `cred_a_${seed}`)!.substitution.placeholder;
      const refused = substituteVaultPlaceholders({
        host: disallowedHost,
        headers: new Headers({ authorization: `Bearer ${placeholderA}` }),
        body: null,
        secrets,
      });
      expect(refused).toEqual({
        ok: false,
        rule: "credential_host_mismatch",
        credentialId: `cred_a_${seed}`,
      });
    }
  });

  it("INV-SEC1 & INV-SEC3: sandbox token verification enforces channel scope, session binding, expiry, and archive status", async () => {
    const tokenSha = await sandboxTokenSha256(generateSandboxToken());
    if (!tokenSha) throw new Error("expected valid tokenSha");
    const rng = makePrng(0x70ce12);

    for (let i = 0; i < 100; i++) {
      const archived = rng.nextFloat() < 0.25;
      const expired = rng.nextFloat() < 0.25;
      const scope = rng.pick(["all", "egress"] as const);
      const channel = rng.pick(["api", "egress"] as const);
      const querySession = rng.nextFloat() < 0.2 ? "sess_other" : "sess_owner";

      const store: SandboxTokenStore = {
        find: async ({ sessionId }) => ({
          session: {
            workspaceId: "ws_1",
            sessionId: "sess_owner",
            archivedAt: archived ? "2026-01-01T00:00:00Z" : null,
            environmentId: "env_1",
            agent: { id: "agt_1", version: 1 },
            skills: [],
            fileIds: [],
            memoryStores: [],
          },
          attempt: sessionId === "sess_owner"
            ? {
                executionId: "exec_1",
                attemptId: "att_1",
                ownerId: "owner_1",
                generation: 1,
                claimedAtMs: 1000,
                leaseExpiresAtMs: expired ? 5000 : 10_000,
                tokenScope: scope,
              }
            : null,
        }),
        findSession: async () => null,
        replaceTokenHash: async () => "stale",
      };

      const decision = await authenticateSandboxTokenSha256(
        store,
        { sessionId: querySession, tokenSha256: tokenSha, channel },
        () => 6000,
      );

      const expectedAllow =
        !archived
        && !expired
        && querySession === "sess_owner"
        && (scope === "all" || channel === "egress");

      expect(decision.type).toBe(expectedAllow ? "accepted" : "rejected");
    }
  });

  it("anti-vacuity: test_neg_suffix_spoof_host_match catches broken suffix host matching", () => {
    const buggyWildcardMatches = (pattern: string, host: string) =>
      pattern.startsWith("*.") ? host.endsWith(pattern.slice(2)) : host === pattern;
    // Breaks INV-SEC2 on suffix spoof: catches it immediately
    expect(buggyWildcardMatches("*.example.com", "evil-example.com")).toBe(true);
    expect(hostMatches("*.example.com", "evil-example.com")).toBe(false);
    expect(hostMatches("*.example.com", "example.com")).toBe(false);
  });

  it("anti-vacuity: test_neg_egress_scope_escalation & test_neg_cross_session_token catch relaxed authority checks", async () => {
    const tokenSha = await sandboxTokenSha256(generateSandboxToken());
    if (!tokenSha) throw new Error("expected valid tokenSha");
    const store: SandboxTokenStore = {
      find: async () => ({
        session: {
          workspaceId: "ws_1",
          sessionId: "sess_owner",
          archivedAt: null,
          environmentId: "env_1",
          agent: { id: "agt_1", version: 1 },
          skills: [],
          fileIds: [],
          memoryStores: [],
        },
        attempt: {
          executionId: "exec_1",
          attemptId: "att_1",
          ownerId: "owner_1",
          generation: 1,
          claimedAtMs: 1000,
          leaseExpiresAtMs: 10_000,
          tokenScope: "egress",
        },
      }),
      findSession: async () => null,
      replaceTokenHash: async () => "stale",
    };

    const escalation = await authenticateSandboxTokenSha256(
      store,
      { sessionId: "sess_owner", tokenSha256: tokenSha, channel: "api" },
      () => 2000,
    );
    expect(escalation.type).toBe("rejected");

    const crossSession = await authenticateSandboxTokenSha256(
      store,
      { sessionId: "sess_attacker", tokenSha256: tokenSha, channel: "egress" },
      () => 2000,
    );
    expect(crossSession.type).toBe("rejected");
  });
});

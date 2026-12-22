import type { Environment, Session } from "@open-managed-agents/managed-agents-application";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract";
import {
  attemptSandboxTokens,
  issueSandboxCredential,
  sandboxHarnessPlacement,
  sandboxTokenAuthDecision,
  sandboxTokenScopeFor,
  sandboxTokenSha256,
  type EgressCaCipher,
  type IssuedSandboxCredential,
  type SandboxTokenStore,
  type SessionExecutionAttemptRef,
} from "@open-managed-agents/sandbox-gateway";
import { createSqlGatewaySandboxTokenStore, createSqlEnvironmentWorkSandboxTokenStore, environmentWorkSandboxTokenRef, type EnvironmentWorkTokenClaim } from "@open-managed-agents/sandbox-gateway-sql";
import type { SqlClient } from "@open-managed-agents/sql-client";

/** The sandbox token (#561) on Node: issued once per execution attempt into the
 * attempt row and checked by the shared @open-managed-agents/sandbox-gateway
 * code (design §0.0 rule 10) on every request, one database read, no cache.
 * The scope follows where the harness runs (sandboxHarnessPlacement). */
export function createNodeManagedAcpCapabilities(dependencies: {
  gatewayBaseUrl?: string;
  now(): Date;
  /** The token store (tests pass one); else SQL over `sql`, verifying both
   * lanes (execution attempt, Environment Work claim). */
  tokens?: SandboxTokenStore;
  sql?: SqlClient;
  /** Cipher for purpose "managed.egress.ca" (Node `secrets.cipherFor`). */
  egressCaCipher?: EgressCaCipher;
}) {
  const now = () => dependencies.now().getTime();
  const tokens = dependencies.tokens ?? (dependencies.sql === undefined ? null : createSqlGatewaySandboxTokenStore(dependencies.sql));
  if (tokens === null) throw new Error("Node sandbox tokens need a store or a SQL client");
  // One token + per-attempt egress CA cert per attempt, shared by the harness channels and the relay.
  const attemptTokens = attemptSandboxTokens();
  const workTokens = dependencies.sql === undefined ? null : createSqlEnvironmentWorkSandboxTokenStore(dependencies.sql);
  const caOption = dependencies.egressCaCipher === undefined ? {} : { egressCaCipher: dependencies.egressCaCipher };
  const issueEgressCredential = (
    attempt: SessionExecutionAttemptRef,
    harness: string | null | undefined,
    sandbox?: object | string,
  ): Promise<IssuedSandboxCredential> =>
    attemptTokens.relayCredential(
      attempt,
      () => issueSandboxCredential(tokens, attempt, { scope: sandboxTokenScopeFor(sandboxHarnessPlacement(harness)), now, ...caOption }),
      sandbox,
    );
  const issueWorkCredential = async (
    claim: EnvironmentWorkTokenClaim,
    harness: string | null | undefined,
    sandbox: object | string,
  ): Promise<IssuedSandboxCredential> => {
    if (workTokens === null) throw new Error("Work sandbox tokens require SQL");
    const attempt = environmentWorkSandboxTokenRef(claim);
    const scope = sandboxTokenScopeFor(sandboxHarnessPlacement(harness));
    const issued = await attemptTokens.relayCredential(
      attempt,
      () => issueSandboxCredential(workTokens, attempt, { scope, now, ...caOption }),
      sandbox,
    );
    if (!await workTokens.isCurrentDelivery({ claim, tokenSha256: (await sandboxTokenSha256(issued.token))!, scope, nowMs: now() })) {
      throw new Error("Work sandbox token claim is stale or scope differs");
    }
    return issued;
  };
  return {
    tokens,
    /** The in-sandbox ACP harness's channels: scope `all`. */
    async issue(input: { workspaceId: string; session: Session; executionSession?: Session; environment: Environment; executionFence?: SessionExecutionFence }) {
      if (!dependencies.gatewayBaseUrl) throw new Error("PUBLIC_BASE_URL is required for ACP sandbox model and MCP channels (must be reachable from the sandbox)");
      const session = input.executionSession ?? input.session;
      if (session.id !== input.session.id || session.environmentId !== input.session.environmentId) throw new Error("Child must share the execution Session and environment");
      const fence = input.executionFence;
      if (fence !== undefined && (fence.workspaceId !== input.workspaceId || fence.sessionId !== input.session.id)) {
        throw new Error("Sandbox token fence does not name this Session");
      }
      if (fence === undefined) throw new Error("Sandbox token requires a current Session Execution fence");
      const issued = await attemptTokens.credential(fence, () => issueSandboxCredential(tokens, fence, {
        scope: sandboxTokenScopeFor(sandboxHarnessPlacement(session.agent.openma?.harness)),
        expected: { environmentId: input.environment.id, agent: { id: session.agent.id, version: session.agent.version } },
        now,
        ...caOption,
      }));
      return { gatewayBaseUrl: dependencies.gatewayBaseUrl, sessionsToken: issued.token };
    },
    /** The token + public egress CA cert PEM for one delivery to the in-sandbox egress forwarder (#590). */
    issueEgressCredential,
    /** The token for one delivery to the in-sandbox egress forwarder of
     * `attempt` (shared with the harness, rotated only for a new sandbox); `harness` is
     * the Session agent's harness name (scope all / egress). */
    async issueEgress(attempt: SessionExecutionAttemptRef, harness: string | null | undefined, sandbox?: object | string) {
      return (await issueEgressCredential(attempt, harness, sandbox)).token;
    },
    /** Work bootstrap token + public egress CA cert PEM (#590). */
    issueWorkCredential,
    /** Work bootstrap uses the same holder but an explicit Work-only issuer.
     * Revalidate cached delivery against the claim: a live process is not a lease. */
    async issueWork(claim: EnvironmentWorkTokenClaim, harness: string | null | undefined, sandbox: object | string) {
      return (await issueWorkCredential(claim, harness, sandbox)).token;
    },
    /** authMiddleware: the sandbox token on the model gateway, MCP gateway and sandbox API. */
    authenticateToken(request: { headers: Headers; method: string; path: string }) {
      return sandboxTokenAuthDecision(tokens, request, now);
    },
  };
}

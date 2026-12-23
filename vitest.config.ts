import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { cloudflarePool, cloudflareTest } from "@cloudflare/vitest-plugin";
import type { Plugin } from "vite";

const requireFromConfig = createRequire(import.meta.url);
const requireFromBashParser = createRequire(requireFromConfig.resolve("bash-parser"));
const bashParserLegacyAliases = [
  {
    find: "fs",
    replacement: fileURLToPath(new URL("./test/stubs/bash-parser-fs.ts", import.meta.url)),
  },
  {
    find: "path",
    replacement: fileURLToPath(new URL("./test/stubs/bash-parser-path.ts", import.meta.url)),
  },
  {
    find: "iterable-transform-replace",
    replacement: requireFromBashParser.resolve("iterable-transform-replace"),
  },
  {
    find: "transform-spread-iterable",
    replacement: requireFromBashParser.resolve("transform-spread-iterable"),
  },
];

const packagesWithUnpublishedSourcemapSources = [
  "/node_modules/.pnpm/@workflow+serde@",
  "/node_modules/.pnpm/cron-schedule@",
  "/node_modules/.pnpm/standardwebhooks@",
  "/node_modules/.pnpm/@cloudflare+containers@",
  "/node_modules/.pnpm/@openma+common@",
  "/node_modules/.pnpm/@agentclientprotocol+sdk@",
];

/**
 * These published packages reference source files that are absent from their
 * npm tarballs. Strip only their unusable sourceMappingURL comments so Vite
 * keeps validating first-party and all other dependency sourcemaps normally.
 */
function stripUnpublishedDependencySourcemaps(): Plugin {
  return {
    name: "strip-unpublished-dependency-sourcemaps",
    enforce: "pre",
    async load(id) {
      const filePath = id.split("?", 1)[0];
      const normalizedPath = filePath.replaceAll("\\", "/");
      if (
        !normalizedPath.endsWith(".js") ||
        !packagesWithUnpublishedSourcemapSources.some((packagePath) => normalizedPath.includes(packagePath))
      ) {
        return null;
      }

      const code = await readFile(filePath, "utf8");
      return code.replace(/^\/\/# sourceMappingURL=.*(?:\r?\n|$)/gm, "");
    },
  };
}

const WORKERD_CONSOLE_LOG_TEARDOWN_MESSAGE =
  '[vitest-worker]: Closing rpc while "onUserConsoleLog" was pending';

function isWorkerdConsoleLogTeardownError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { name?: unknown; message?: unknown; type?: unknown };
  return (
    candidate.name === "EnvironmentTeardownError" &&
    candidate.message === WORKERD_CONSOLE_LOG_TEARDOWN_MESSAGE &&
    (candidate.type === undefined || candidate.type === "Unhandled Rejection")
  );
}

const cfWorkerOptions = {
  wrangler: { configPath: "./wrangler.test.jsonc" },
  miniflare: {
    bindings: {
      API_KEY: "test-key",
      // The local Sandbox stub models a configured managed mount. These are
      // inert fixture values, never credentials for an external object store.
      CLOUDFLARE_ACCOUNT_ID: "test-account",
      MEMORY_BUCKET_NAME: "test-memory",
      FILES_BUCKET_NAME: "test-files",
      R2_ENDPOINT: "https://r2.test.invalid",
      R2_ACCESS_KEY_ID: "test-r2-access",
      R2_SECRET_ACCESS_KEY: "test-r2-secret",
      DREAM_CURATOR_MODE: "dedup",
      BETTER_AUTH_SECRET: "test-auth-secret-for-vitest",
      // Required by buildServices for at-rest encryption of credentials.auth
      // and model_cards.api_key_cipher. Tests don't care about the value as
      // long as it's stable across encrypt/decrypt within a single process.
      PLATFORM_ROOT_SECRET: "test-platform-root-secret-padded-to-thirtytwo",
      INTEGRATIONS_INTERNAL_SECRET: "test-internal-secret",
      RATE_LIMIT_WRITE: 10000,
      RATE_LIMIT_READ: 10000,
    },
  },
};

const oauthMcpTestPort = Number(process.env.OMA_OAUTH_MCP_TEST_PORT ?? 47651);
if (!Number.isInteger(oauthMcpTestPort) || oauthMcpTestPort < 1 || oauthMcpTestPort > 65534) {
  throw new Error("OMA_OAUTH_MCP_TEST_PORT must be a TCP port number below 65535 (the Pi peer uses the next port)");
}
process.env.OMA_OAUTH_MCP_TEST_PORT = String(oauthMcpTestPort);

export default defineConfig({
  // cloudflareTest registers the `cloudflare:test` virtual module
  // (runInDurableObject, listDurableObjectIds, etc.) — the pool runner
  // alone doesn't expose it, only the plugin does.
  plugins: [stripUnpublishedDependencySourcemaps(), cloudflareTest(cfWorkerOptions)],
  // test/fixtures/oauth-mcp-local-endpoint.ts reads this; see OAUTH_MCP_TEST_PORT.
  define: { __OMA_OAUTH_MCP_TEST_PORT__: String(oauthMcpTestPort) },
  resolve: {
    // vitest-plugin bridges these into the miniflare/workerd runtime
    // by string match — RegExp entries only work for the vitest module graph
    // (Vite resolver), not for workerd's package resolution. So every
    // workspace package + subpath that workerd-side test code imports
    // needs an explicit string alias here.
    alias: [
      // bash-parser's 2017-era transitive packages publish stale
      // `jsnext:main` fields. Point Vite at the files Node actually loads.
      ...bashParserLegacyAliases,
      // Stub out @cloudflare/sandbox in tests — the real module depends on
      // @cloudflare/containers which has workerd-native code that miniflare
      // can't load. Production builds use wrangler bundling which handles this.
      { find: "@cloudflare/sandbox", replacement: "./test/sandbox-stub.ts" },

      // ─── Stores: package + test-fakes subpath ─────────────────────────
      { find: "@open-managed-agents/api-types", replacement: "./packages/api-types/src/index.ts" },
      { find: "@open-managed-agents/cost-attribution", replacement: "./packages/cost-attribution/src/index.ts" },
      { find: "@open-managed-agents/cost-attribution-blaxel", replacement: "./packages/cost-attribution-blaxel/src/index.ts" },
      { find: "@open-managed-agents/cost-attribution-cloudflare", replacement: "./packages/cost-attribution-cloudflare/src/index.ts" },
      { find: "@open-managed-agents/cost-attribution-runtime", replacement: "./packages/cost-attribution-runtime/src/index.ts" },
      { find: "@open-managed-agents/cost-attribution-vercel", replacement: "./packages/cost-attribution-vercel/src/index.ts" },
      { find: "@open-managed-agents/cf-billing", replacement: "./packages/cf-billing/src/index.ts" },
      { find: "@open-managed-agents/eval-core", replacement: "./packages/eval-core/src/index.ts" },
      { find: "@open-managed-agents/shared/log", replacement: "./packages/shared/src/log.ts" },
      { find: "@open-managed-agents/shared", replacement: "./packages/shared/src/index.ts" },
      { find: "@open-managed-agents/memory-store/test-fakes", replacement: "./packages/memory-store/src/test-fakes.ts" },
      { find: "@open-managed-agents/memory-store/adapters/local-fs-blob", replacement: "./packages/memory-store/src/adapters/local-fs-blob.ts" },
      { find: "@open-managed-agents/memory-store/adapters/s3-blob", replacement: "./packages/memory-store/src/adapters/s3-blob.ts" },
      { find: "@open-managed-agents/memory-store", replacement: "./packages/memory-store/src/index.ts" },
      { find: "@open-managed-agents/mcp", replacement: "./packages/mcp/src/index.ts" },
      { find: "@open-managed-agents/credentials-store/test-fakes", replacement: "./packages/credentials-store/src/test-fakes.ts" },
      { find: "@open-managed-agents/credentials-store", replacement: "./packages/credentials-store/src/index.ts" },
      { find: "@open-managed-agents/vaults-store/test-fakes", replacement: "./packages/vaults-store/src/test-fakes.ts" },
      { find: "@open-managed-agents/vaults-store", replacement: "./packages/vaults-store/src/index.ts" },
      { find: "@open-managed-agents/sessions-store/test-fakes", replacement: "./packages/sessions-store/src/test-fakes.ts" },
      { find: "@open-managed-agents/sessions-store", replacement: "./packages/sessions-store/src/index.ts" },
      { find: "@open-managed-agents/files-store/test-fakes", replacement: "./packages/files-store/src/test-fakes.ts" },
      { find: "@open-managed-agents/files-store", replacement: "./packages/files-store/src/index.ts" },
      { find: "@open-managed-agents/evals-store/test-fakes", replacement: "./packages/evals-store/src/test-fakes.ts" },
      { find: "@open-managed-agents/evals-store", replacement: "./packages/evals-store/src/index.ts" },
      { find: "@open-managed-agents/model-cards-store/test-fakes", replacement: "./packages/model-cards-store/src/test-fakes.ts" },
      { find: "@open-managed-agents/model-cards-store", replacement: "./packages/model-cards-store/src/index.ts" },
      { find: "@open-managed-agents/environments-store/test-fakes", replacement: "./packages/environments-store/src/test-fakes.ts" },
      { find: "@open-managed-agents/environments-store", replacement: "./packages/environments-store/src/index.ts" },
      { find: "@open-managed-agents/services", replacement: "./packages/services/src/index.ts" },

      // ─── sql-client ───────────────────────────────────────────────────
      { find: "@open-managed-agents/sql-client/db-errors", replacement: "./packages/sql-client/src/db-errors.ts" },
      { find: "@open-managed-agents/sql-client/adapters/cf-do", replacement: "./packages/sql-client/src/adapters/cf-do.ts" },
      { find: "@open-managed-agents/sql-client/adapters/cf-d1", replacement: "./packages/sql-client/src/adapters/cf-d1.ts" },
      { find: "@open-managed-agents/sql-client/adapters/postgres", replacement: "./packages/sql-client/src/adapters/postgres.ts" },
      { find: "@open-managed-agents/sql-client", replacement: "./packages/sql-client/src/index.ts" },

      // ─── v1 domain interfaces and OMA extension lane ────────────────
      { find: "@open-managed-agents/domain/agents", replacement: "./packages/managed-agents-domain/src/agents/index.ts" },
      { find: "@open-managed-agents/domain/credentials", replacement: "./packages/managed-agents-domain/src/credentials/index.ts" },
      { find: "@open-managed-agents/domain/deployments", replacement: "./packages/managed-agents-domain/src/deployments/index.ts" },
      { find: "@open-managed-agents/domain/dreams", replacement: "./packages/managed-agents-domain/src/dreams/index.ts" },
      { find: "@open-managed-agents/domain/environments", replacement: "./packages/managed-agents-domain/src/environments/index.ts" },
      { find: "@open-managed-agents/domain/env-vars", replacement: "./packages/managed-agents-domain/src/env-vars.ts" },
      { find: "@open-managed-agents/domain/environment-work", replacement: "./packages/managed-agents-domain/src/environment-work/index.ts" },
      { find: "@open-managed-agents/domain/files", replacement: "./packages/managed-agents-domain/src/files/index.ts" },
      { find: "@open-managed-agents/domain/mcp", replacement: "./packages/managed-agents-domain/src/mcp.ts" },
      { find: "@open-managed-agents/domain/memory-stores", replacement: "./packages/managed-agents-domain/src/memory-stores/index.ts" },
      { find: "@open-managed-agents/domain/memories", replacement: "./packages/managed-agents-domain/src/memories/index.ts" },
      { find: "@open-managed-agents/domain/networking", replacement: "./packages/managed-agents-domain/src/networking.ts" },
      { find: "@open-managed-agents/domain/sessions", replacement: "./packages/managed-agents-domain/src/sessions/index.ts" },
      { find: "@open-managed-agents/domain/skills", replacement: "./packages/managed-agents-domain/src/skills/index.ts" },
      { find: "@open-managed-agents/domain/tunnels", replacement: "./packages/managed-agents-domain/src/tunnels/index.ts" },
      { find: "@open-managed-agents/domain/usage-pricing", replacement: "./packages/managed-agents-domain/src/usage-pricing.ts" },
      { find: "@open-managed-agents/domain/user-profiles", replacement: "./packages/managed-agents-domain/src/user-profiles/index.ts" },
      { find: "@open-managed-agents/domain/vaults", replacement: "./packages/managed-agents-domain/src/vaults/index.ts" },
      { find: "@open-managed-agents/domain", replacement: "./packages/managed-agents-domain/src/index.ts" },
      { find: "@open-managed-agents/managed-agents-ports/sessions/admission", replacement: "./packages/managed-agents-ports/src/sessions/admission.ts" },
      { find: "@open-managed-agents/managed-agents-ports/sessions/work-admission", replacement: "./packages/managed-agents-ports/src/sessions/work-admission.ts" },
      { find: "@open-managed-agents/managed-agents-ports/sessions/workspace-quota", replacement: "./packages/managed-agents-ports/src/sessions/workspace-quota.ts" },
      { find: "@open-managed-agents/managed-agents-ports/custom-tool-invocations", replacement: "./packages/managed-agents-ports/src/custom-tool-invocations.ts" },
      { find: "@open-managed-agents/managed-agents-ports/session-execution/projection-persistence", replacement: "./packages/managed-agents-ports/src/session-execution/projection-persistence.ts" },
      { find: "@open-managed-agents/managed-agents-ports/ports", replacement: "./packages/managed-agents-ports/src/ports.ts" },
      { find: "@open-managed-agents/managed-agents-ports", replacement: "./packages/managed-agents-ports/src/index.ts" },
      { find: "@open-managed-agents/agent-store-sql/legacy-agents-migration", replacement: "./packages/agent-store-sql/src/legacy-agents-migration.ts" },
      { find: "@open-managed-agents/agent-store-sql", replacement: "./packages/agent-store-sql/src/index.ts" },
      { find: "@open-managed-agents/agent-store-memory", replacement: "./packages/agent-store-memory/src/index.ts" },
      { find: "@open-managed-agents/agent-store", replacement: "./packages/agent-store/src/index.ts" },
      { find: "@open-managed-agents/credential-store-sql", replacement: "./packages/credential-store-sql/src/index.ts" },
      { find: "@open-managed-agents/credential-store-memory", replacement: "./packages/credential-store-memory/src/index.ts" },
      { find: "@open-managed-agents/credential-store", replacement: "./packages/credential-store/src/index.ts" },
      { find: "@open-managed-agents/deployment-store-sql", replacement: "./packages/deployment-store-sql/src/index.ts" },
      { find: "@open-managed-agents/deployment-store-memory", replacement: "./packages/deployment-store-memory/src/index.ts" },
      { find: "@open-managed-agents/deployment-store", replacement: "./packages/deployment-store/src/index.ts" },
      { find: "@open-managed-agents/deployment-run-store-sql", replacement: "./packages/deployment-run-store-sql/src/index.ts" },
      { find: "@open-managed-agents/deployment-run-store-memory", replacement: "./packages/deployment-run-store-memory/src/index.ts" },
      { find: "@open-managed-agents/deployment-run-store", replacement: "./packages/deployment-run-store/src/index.ts" },
      { find: "@open-managed-agents/dream-store-sql", replacement: "./packages/dream-store-sql/src/index.ts" },
      { find: "@open-managed-agents/dream-store-memory", replacement: "./packages/dream-store-memory/src/index.ts" },
      { find: "@open-managed-agents/dream-store", replacement: "./packages/dream-store/src/index.ts" },
      { find: "@open-managed-agents/environment-store-sql", replacement: "./packages/environment-store-sql/src/index.ts" },
      { find: "@open-managed-agents/environment-store-memory", replacement: "./packages/environment-store-memory/src/index.ts" },
      { find: "@open-managed-agents/environment-store", replacement: "./packages/environment-store/src/index.ts" },
      { find: "@open-managed-agents/environment-work-store-memory", replacement: "./packages/environment-work-store-memory/src/index.ts" },
      { find: "@open-managed-agents/environment-work-store-sql", replacement: "./packages/environment-work-store-sql/src/index.ts" },
      { find: "@open-managed-agents/environment-work-store", replacement: "./packages/environment-work-store/src/index.ts" },
      { find: "@open-managed-agents/file-content-store", replacement: "./packages/file-content-store/src/index.ts" },
      { find: "@open-managed-agents/file-store-sql", replacement: "./packages/file-store-sql/src/index.ts" },
      { find: "@open-managed-agents/file-store-memory", replacement: "./packages/file-store-memory/src/index.ts" },
      { find: "@open-managed-agents/file-store", replacement: "./packages/file-store/src/index.ts" },
      { find: "@open-managed-agents/memory-store-store-sql", replacement: "./packages/memory-store-store-sql/src/index.ts" },
      { find: "@open-managed-agents/memory-store-store-memory", replacement: "./packages/memory-store-store-memory/src/index.ts" },
      { find: "@open-managed-agents/memory-store-store", replacement: "./packages/memory-store-store/src/index.ts" },
      { find: "@open-managed-agents/memory-document-store-sql", replacement: "./packages/memory-document-store-sql/src/index.ts" },
      { find: "@open-managed-agents/memory-document-store-memory", replacement: "./packages/memory-document-store-memory/src/index.ts" },
      { find: "@open-managed-agents/memory-document-store", replacement: "./packages/memory-document-store/src/index.ts" },
      { find: "@open-managed-agents/session-store-sql", replacement: "./packages/session-store-sql/src/index.ts" },
      { find: "@open-managed-agents/session-store-memory", replacement: "./packages/session-store-memory/src/index.ts" },
      { find: "@open-managed-agents/session-store", replacement: "./packages/session-store/src/index.ts" },
      { find: "@open-managed-agents/session-thread-store-sql", replacement: "./packages/session-thread-store-sql/src/index.ts" },
      { find: "@open-managed-agents/session-thread-store-memory", replacement: "./packages/session-thread-store-memory/src/index.ts" },
      { find: "@open-managed-agents/session-thread-store", replacement: "./packages/session-thread-store/src/index.ts" },
      { find: "@open-managed-agents/session-resource-store-sql", replacement: "./packages/session-resource-store-sql/src/index.ts" },
      { find: "@open-managed-agents/session-resource-store-memory", replacement: "./packages/session-resource-store-memory/src/index.ts" },
      { find: "@open-managed-agents/session-resource-store", replacement: "./packages/session-resource-store/src/index.ts" },
      { find: "@open-managed-agents/skill-store-sql", replacement: "./packages/skill-store-sql/src/index.ts" },
      { find: "@open-managed-agents/skill-store-memory", replacement: "./packages/skill-store-memory/src/index.ts" },
      { find: "@open-managed-agents/skill-store", replacement: "./packages/skill-store/src/index.ts" },
      { find: "@open-managed-agents/tunnel-store-memory", replacement: "./packages/tunnel-store-memory/src/index.ts" },
      { find: "@open-managed-agents/tunnel-store-sql", replacement: "./packages/tunnel-store-sql/src/index.ts" },
      { find: "@open-managed-agents/tunnel-store", replacement: "./packages/tunnel-store/src/index.ts" },
      { find: "@open-managed-agents/user-profile-store-memory", replacement: "./packages/user-profile-store-memory/src/index.ts" },
      { find: "@open-managed-agents/user-profile-store-sql", replacement: "./packages/user-profile-store-sql/src/index.ts" },
      { find: "@open-managed-agents/user-profile-store", replacement: "./packages/user-profile-store/src/index.ts" },
      { find: "@open-managed-agents/session-event-store", replacement: "./packages/session-event-store/src/index.ts" },
      { find: "@open-managed-agents/session-event-store-sql", replacement: "./packages/session-event-store-sql/src/index.ts" },
      { find: "@open-managed-agents/session-event-store-memory", replacement: "./packages/session-event-store-memory/src/index.ts" },
      { find: "@open-managed-agents/vault-store-sql", replacement: "./packages/vault-store-sql/src/index.ts" },
      { find: "@open-managed-agents/vault-store-memory", replacement: "./packages/vault-store-memory/src/index.ts" },
      { find: "@open-managed-agents/vault-store", replacement: "./packages/vault-store/src/index.ts" },
      { find: "@open-managed-agents/session-fsm/session-projection", replacement: "./packages/session-fsm/src/session-projection/index.ts" },
      { find: "@open-managed-agents/session-fsm/session-turn", replacement: "./packages/session-fsm/src/session-turn/index.ts" },
      { find: "@open-managed-agents/session-fsm/tool-request", replacement: "./packages/session-fsm/src/tool-request/index.ts" },
      { find: "@open-managed-agents/session-fsm/environment-work", replacement: "./packages/session-fsm/src/environment-work/index.ts" },
      { find: "@open-managed-agents/session-fsm/session-sandbox", replacement: "./packages/session-fsm/src/session-sandbox/index.ts" },
      { find: "@open-managed-agents/session-fsm/subagent", replacement: "./packages/session-fsm/src/subagent/index.ts" },
      { find: "@open-managed-agents/session-fsm/eval-trial", replacement: "./packages/session-fsm/src/eval-trial/index.ts" },
      { find: "@open-managed-agents/session-fsm/types", replacement: "./packages/session-fsm/src/types.ts" },
      { find: "@open-managed-agents/session-fsm", replacement: "./packages/session-fsm/src/index.ts" },
      { find: "@open-managed-agents/session-runtime-contract/context", replacement: "./packages/session-runtime-contract/src/context.ts" },
      { find: "@open-managed-agents/session-runtime-contract/coordination", replacement: "./packages/session-runtime-contract/src/coordination.ts" },
      { find: "@open-managed-agents/session-runtime-contract/dispatch", replacement: "./packages/session-runtime-contract/src/dispatch.ts" },
      { find: "@open-managed-agents/session-runtime-contract/tool-dispatch", replacement: "./packages/session-runtime-contract/src/tool-dispatch.ts" },
      { find: "@open-managed-agents/session-runtime-contract/tool-result", replacement: "./packages/session-runtime-contract/src/tool-result.ts" },
      { find: "@open-managed-agents/session-runtime-contract/history", replacement: "./packages/session-runtime-contract/src/history.ts" },
      { find: "@open-managed-agents/session-runtime-contract/lifecycle", replacement: "./packages/session-runtime-contract/src/lifecycle.ts" },
      { find: "@open-managed-agents/session-runtime-contract/stream", replacement: "./packages/session-runtime-contract/src/stream.ts" },
      { find: "@open-managed-agents/session-runtime-contract/settle-events", replacement: "./packages/session-runtime-contract/src/settle-events.ts" },
      { find: "@open-managed-agents/session-runtime-contract/requires-action", replacement: "./packages/session-runtime-contract/src/requires-action.ts" },
      { find: "@open-managed-agents/session-runtime-contract/worker-continuation", replacement: "./packages/session-runtime-contract/src/worker-continuation.ts" },
      { find: "@open-managed-agents/session-runtime-contract/projection", replacement: "./packages/session-runtime-contract/src/projection.ts" },
      { find: "@open-managed-agents/session-runtime-contract/session-turn", replacement: "./packages/session-runtime-contract/src/session-turn.ts" },
      { find: "@open-managed-agents/session-runtime-contract/slot-runner", replacement: "./packages/session-runtime-contract/src/slot-runner.ts" },
      { find: "@open-managed-agents/session-runtime-contract/runtime-kernel", replacement: "./packages/session-runtime-contract/src/runtime-kernel.ts" },
      { find: "@open-managed-agents/session-runtime-contract/ephemeral-delta", replacement: "./packages/session-runtime-contract/src/ephemeral-delta.ts" },
      { find: "@open-managed-agents/session-runtime-contract/serverless-runtime-host", replacement: "./packages/session-runtime-contract/src/serverless-runtime-host.ts" },
      { find: "@open-managed-agents/session-runtime-contract/stateless-session-runtime", replacement: "./packages/session-runtime-contract/src/stateless-session-runtime.ts" },
      { find: "@open-managed-agents/session-runtime-contract/ilvm/node-turn-lifecycle", replacement: "./packages/session-runtime-contract/src/ilvm/node_turn_lifecycle_v1.ts" },
      { find: "@open-managed-agents/session-runtime-contract/ilvm/cf-turn-settlement", replacement: "./packages/session-runtime-contract/src/ilvm/cf_turn_settlement_v1.ts" },
      { find: "@open-managed-agents/session-runtime-contract", replacement: "./packages/session-runtime-contract/src/index.ts" },
      { find: "@open-managed-agents/session-runtime-sql/context", replacement: "./packages/session-runtime-sql/src/context.ts" },
      { find: "@open-managed-agents/session-runtime-sql/coordination", replacement: "./packages/session-runtime-sql/src/coordination.ts" },
      { find: "@open-managed-agents/session-runtime-sql/history", replacement: "./packages/session-runtime-sql/src/history.ts" },
      { find: "@open-managed-agents/session-runtime-sql/execution-lease", replacement: "./packages/session-runtime-sql/src/execution-lease.ts" },
      { find: "@open-managed-agents/session-runtime-sql", replacement: "./packages/session-runtime-sql/src/index.ts" },
      { find: "@open-managed-agents/sandbox-gateway-sql", replacement: "./packages/sandbox-gateway-sql/src/index.ts" },
      { find: "@open-managed-agents/sandbox-gateway/vault-substitution", replacement: "./packages/sandbox-gateway/src/vault-substitution.ts" },
      { find: "@open-managed-agents/sandbox-gateway", replacement: "./packages/sandbox-gateway/src/index.ts" },
      { find: "@open-managed-agents/session-realtime", replacement: "./packages/session-realtime/src/index.ts" },
      { find: "@open-managed-agents/session-realtime-memory", replacement: "./packages/session-realtime-memory/src/index.ts" },
      // The Node code-mode adapter lives behind its own subpath export. It is
      // listed before the barrel alias so the string alias cannot rewrite the
      // subpath onto the barrel path.
      { find: "@open-managed-agents/agent-harness/codemode-node", replacement: "./packages/agent-harness/src/codemode-node.ts" },
      { find: "@open-managed-agents/agent-harness/harness-session", replacement: "./packages/agent-harness/src/harness-session.ts" },
      { find: "@open-managed-agents/agent-harness/brain-step", replacement: "./packages/agent-harness/src/brain-step.ts" },
      { find: "@open-managed-agents/agent-harness", replacement: "./packages/agent-harness/src/index.ts" },
      { find: "@open-managed-agents/session-outcomes", replacement: "./packages/session-outcomes/src/index.ts" },
      { find: "@open-managed-agents/session-subagents", replacement: "./packages/session-subagents/src/index.ts" },
      { find: "@open-managed-agents/session-wakeup/store-scheduler", replacement: "./packages/session-wakeup/src/store-scheduler.ts" },
      { find: "@open-managed-agents/session-wakeup/sql", replacement: "./packages/session-wakeup/src/sql.ts" },
      { find: "@open-managed-agents/session-wakeup", replacement: "./packages/session-wakeup/src/index.ts" },
      { find: "@open-managed-agents/session-wakeup-memory", replacement: "./packages/session-wakeup-memory/src/index.ts" },
      { find: "@open-managed-agents/session-wakeup-cloudflare", replacement: "./packages/session-wakeup-cloudflare/src/index.ts" },
      { find: "@open-managed-agents/runtime", replacement: "./packages/managed-agents-runtime/src/index.ts" },
      { find: "@open-managed-agents/oma-models", replacement: "./packages/oma-models/src/index.ts" },
      { find: "@open-managed-agents/oma-api", replacement: "./packages/oma-api/src/index.ts" },

      // ─── scheduler (subpaths matter) ──────────────────────────────────
      { find: "@open-managed-agents/scheduler/cf", replacement: "./packages/scheduler/src/adapters/cf.ts" },
      { find: "@open-managed-agents/scheduler/node", replacement: "./packages/scheduler/src/adapters/node.ts" },
      { find: "@open-managed-agents/scheduler/jobs/memory-retention", replacement: "./packages/scheduler/src/jobs/memory-retention.ts" },
      { find: "@open-managed-agents/scheduler/jobs/webhook-events-retention", replacement: "./packages/scheduler/src/jobs/webhook-events-retention.ts" },
      { find: "@open-managed-agents/scheduler/jobs/linear-dispatch", replacement: "./packages/scheduler/src/jobs/linear-dispatch.ts" },
      { find: "@open-managed-agents/scheduler", replacement: "./packages/scheduler/src/index.ts" },

      // ─── queue ────────────────────────────────────────────────────────
      { find: "@open-managed-agents/queue/cf", replacement: "./packages/queue/src/adapters/cf.ts" },
      { find: "@open-managed-agents/queue/pg", replacement: "./packages/queue/src/adapters/pg.ts" },
      { find: "@open-managed-agents/queue/in-memory", replacement: "./packages/queue/src/adapters/in-memory.ts" },
      { find: "@open-managed-agents/queue/handlers/memory-events", replacement: "./packages/queue/src/handlers/memory-events.ts" },
      { find: "@open-managed-agents/queue", replacement: "./packages/queue/src/index.ts" },

      // ─── evals-runner / tenant-db / event-log / cap ───────────────────
      { find: "@open-managed-agents/evals-runner", replacement: "./packages/evals-runner/src/index.ts" },
      { find: "@open-managed-agents/tenant-db/test-fakes", replacement: "./packages/tenant-db/src/test-fakes.ts" },
      { find: "@open-managed-agents/tenant-db", replacement: "./packages/tenant-db/src/index.ts" },
      { find: "@open-managed-agents/tenant-dbs-store/test-fakes", replacement: "./packages/tenant-dbs-store/src/test-fakes.ts" },
      { find: "@open-managed-agents/tenant-dbs-store", replacement: "./packages/tenant-dbs-store/src/index.ts" },
      { find: "@open-managed-agents/event-log/memory", replacement: "./packages/event-log/src/memory/index.ts" },
      { find: "@open-managed-agents/event-log/cf-do", replacement: "./packages/event-log/src/cf-do/index.ts" },
      { find: "@open-managed-agents/event-log/sql", replacement: "./packages/event-log/src/sql/index.ts" },
      { find: "@open-managed-agents/event-log", replacement: "./packages/event-log/src/index.ts" },
      { find: "@open-managed-agents/cap/test-fakes", replacement: "./packages/cap/src/test-fakes.ts" },
      { find: "@open-managed-agents/cap", replacement: "./packages/cap/src/index.ts" },
      { find: "@open-managed-agents/oma-cap-adapter", replacement: "./packages/oma-cap-adapter/src/index.ts" },
      { find: "@open-managed-agents/managed-credential-resolver", replacement: "./packages/managed-credential-resolver/src/index.ts" },

      // ─── environment-images (irregular subpath layout) ────────────────
      { find: "@open-managed-agents/environment-images/memory", replacement: "./packages/environment-images/src/adapters/memory/index.ts" },
      { find: "@open-managed-agents/environment-images/cf-base-snapshot", replacement: "./packages/environment-images/src/adapters/cf-base-snapshot/index.ts" },
      { find: "@open-managed-agents/environment-images/cf-dockerfile", replacement: "./packages/environment-images/src/adapters/cf-dockerfile/index.ts" },
      { find: "@open-managed-agents/environment-images", replacement: "./packages/environment-images/src/index.ts" },

      // ─── observability + browser-harness (P6 / P7) ────────────────────
      { find: "@open-managed-agents/observability/logger/node", replacement: "./packages/observability/src/logger/node.ts" },
      { find: "@open-managed-agents/observability/logger/cf", replacement: "./packages/observability/src/logger/cf.ts" },
      { find: "@open-managed-agents/observability/metrics/node", replacement: "./packages/observability/src/metrics/node.ts" },
      { find: "@open-managed-agents/observability/metrics/cf", replacement: "./packages/observability/src/metrics/cf.ts" },
      { find: "@open-managed-agents/observability/tracer/node", replacement: "./packages/observability/src/tracer/node.ts" },
      { find: "@open-managed-agents/observability/tracer/cf", replacement: "./packages/observability/src/tracer/cf.ts" },
      { find: "@open-managed-agents/observability", replacement: "./packages/observability/src/index.ts" },
      { find: "@open-managed-agents/browser-harness/cf", replacement: "./packages/browser-harness/src/cf.ts" },
      { find: "@open-managed-agents/browser-harness/node", replacement: "./packages/browser-harness/src/node.ts" },
      { find: "@open-managed-agents/browser-harness/cdp", replacement: "./packages/browser-harness/src/cdp.ts" },
      { find: "@open-managed-agents/browser-harness/disabled", replacement: "./packages/browser-harness/src/disabled.ts" },
      { find: "@open-managed-agents/browser-harness/select", replacement: "./packages/browser-harness/src/select.ts" },
      { find: "@open-managed-agents/browser-harness", replacement: "./packages/browser-harness/src/index.ts" },

      // ─── sandbox (subpaths) + blob-store ──────────────────────────────
      { find: "@open-managed-agents/sandbox/orchestrator", replacement: "./packages/sandbox/src/orchestrator.ts" },
      { find: "@open-managed-agents/sandbox/workspace-root-conformance", replacement: "./packages/sandbox/src/workspace-root-conformance.ts" },
      { find: "@open-managed-agents/sandbox/adapters/local-subprocess", replacement: "./packages/sandbox/src/adapters/local-subprocess.ts" },
      { find: "@open-managed-agents/sandbox-adapter-litebox", replacement: "./packages/sandbox-adapter-litebox/src/index.ts" },
      { find: "@open-managed-agents/sandbox-adapter-daytona", replacement: "./packages/sandbox-adapter-daytona/src/index.ts" },
      { find: "@open-managed-agents/sandbox-adapter-groundbox", replacement: "./packages/sandbox-adapter-groundbox/src/index.ts" },
      { find: "@open-managed-agents/sandbox-adapter-sandboxplease/v2", replacement: "./packages/sandbox-adapter-sandboxplease/src/v2.ts" },
      { find: "@open-managed-agents/sandbox-adapter-sandboxplease", replacement: "./packages/sandbox-adapter-sandboxplease/src/index.ts" },
      { find: "@open-managed-agents/sandbox-adapter-opensandbox", replacement: "./packages/sandbox-adapter-opensandbox/src/index.ts" },
      { find: "@open-managed-agents/sandbox-adapter-e2b/v2", replacement: "./packages/sandbox-adapter-e2b/src/v2.ts" },
      { find: "@open-managed-agents/sandbox-adapter-e2b", replacement: "./packages/sandbox-adapter-e2b/src/index.ts" },
      { find: "@open-managed-agents/sandbox-adapter-mabox/v2", replacement: "./packages/sandbox-adapter-mabox/src/v2.ts" },
      { find: "@open-managed-agents/sandbox-adapter-mabox", replacement: "./packages/sandbox-adapter-mabox/src/index.ts" },
      { find: "@open-managed-agents/sandbox-egress", replacement: "./packages/sandbox-egress/src/install.ts" },
      { find: "@open-managed-agents/sandbox-port-kit/firewall", replacement: "./packages/sandbox-port-kit/src/firewall.ts" },
      { find: "@open-managed-agents/sandbox-port-kit/object-storage", replacement: "./packages/sandbox-port-kit/src/object-storage.ts" },
      { find: "@open-managed-agents/sandbox-port-kit/ports", replacement: "./packages/sandbox-port-kit/src/ports.ts" },
      { find: "@open-managed-agents/sandbox-port-kit/workspace-root-conformance", replacement: "./packages/sandbox-port-kit/src/workspace-root-conformance.ts" },
      { find: "@open-managed-agents/sandbox-port-kit", replacement: "./packages/sandbox-port-kit/src/index.ts" },
      { find: "@open-managed-agents/sandbox-adapter-boxrun", replacement: "./packages/sandbox-adapter-boxrun/src/index.ts" },
      { find: "@open-managed-agents/sandbox-adapter-boxd/v2", replacement: "./packages/sandbox-adapter-boxd/src/v2.ts" },
      { find: "@open-managed-agents/sandbox-adapter-boxd", replacement: "./packages/sandbox-adapter-boxd/src/index.ts" },
      { find: "@open-managed-agents/sandbox", replacement: "./packages/sandbox/src/index.ts" },
      { find: "@open-managed-agents/runtime-resource-contract", replacement: "./packages/runtime-resource-contract/src/index.ts" },
      { find: "@open-managed-agents/sandbox-orphan-store-sql", replacement: "./packages/sandbox-orphan-store-sql/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-host", replacement: "./packages/managed-runtime-host/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-cloudflare-bridge", replacement: "./packages/managed-runtime-cloudflare-bridge/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-cloudflare", replacement: "./packages/managed-runtime-cloudflare/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-blaxel", replacement: "./packages/managed-runtime-blaxel/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-boxlite", replacement: "./packages/managed-runtime-boxlite/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-sprites", replacement: "./packages/managed-runtime-sprites/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-vercel", replacement: "./packages/managed-runtime-vercel/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-modal", replacement: "./packages/managed-runtime-modal/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-superserve", replacement: "./packages/managed-runtime-superserve/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-daytona", replacement: "./packages/managed-runtime-daytona/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-e2b", replacement: "./packages/managed-runtime-e2b/src/index.ts" },
      { find: "@open-managed-agents/managed-runtime-sandbox", replacement: "./packages/managed-runtime-sandbox/src/index.ts" },
      { find: "@open-managed-agents/blob-store/adapters/local-fs", replacement: "./packages/blob-store/src/adapters/local-fs.ts" },
      { find: "@open-managed-agents/blob-store/adapters/s3", replacement: "./packages/blob-store/src/adapters/s3.ts" },
      { find: "@open-managed-agents/blob-store/adapters/in-memory", replacement: "./packages/blob-store/src/adapters/in-memory.ts" },
      { find: "@open-managed-agents/blob-store/adapters/cf-r2", replacement: "./packages/blob-store/src/adapters/cf-r2.ts" },
      { find: "@open-managed-agents/blob-store/ports", replacement: "./packages/blob-store/src/ports.ts" },
      { find: "@open-managed-agents/blob-store", replacement: "./packages/blob-store/src/index.ts" },

      // ─── auth / auth-config / email / kv-store / quotas / rate-limit / vault-forward / schema / http-routes / install-bridge ─
      { find: "@open-managed-agents/auth", replacement: "./packages/auth/src/index.ts" },
      { find: "@open-managed-agents/auth-config", replacement: "./packages/auth-config/src/index.ts" },
      { find: "@open-managed-agents/email/adapters/nodemailer", replacement: "./packages/email/src/adapters/nodemailer.ts" },
      { find: "@open-managed-agents/email/adapters/cf-send-email", replacement: "./packages/email/src/adapters/cf-send-email.ts" },
      { find: "@open-managed-agents/email", replacement: "./packages/email/src/index.ts" },
      { find: "@open-managed-agents/kv-store/adapters/sql", replacement: "./packages/kv-store/src/adapters/sql.ts" },
      { find: "@open-managed-agents/kv-store/adapters/in-memory", replacement: "./packages/kv-store/src/adapters/in-memory.ts" },
      { find: "@open-managed-agents/kv-store/adapters/cf", replacement: "./packages/kv-store/src/adapters/cf.ts" },
      { find: "@open-managed-agents/kv-store", replacement: "./packages/kv-store/src/index.ts" },
      { find: "@open-managed-agents/quotas", replacement: "./packages/quotas/src/index.ts" },
      { find: "@open-managed-agents/rate-limit", replacement: "./packages/rate-limit/src/index.ts" },
      { find: "@open-managed-agents/vault-forward", replacement: "./packages/vault-forward/src/index.ts" },
      { find: "@open-managed-agents/mcp-access-loss", replacement: "./packages/mcp-access-loss/src/index.ts" },
      { find: "@open-managed-agents/slack", replacement: "./packages/slack/src/index.ts" },
      { find: "@open-managed-agents/linear", replacement: "./packages/linear/src/index.ts" },
      { find: "@open-managed-agents/github", replacement: "./packages/github/src/index.ts" },
      { find: "@open-managed-agents/schema", replacement: "./packages/schema/src/index.ts" },
      { find: "@open-managed-agents/http-routes/proxy", replacement: "./packages/http-routes/src/proxy/index.ts" },
      { find: "@open-managed-agents/http-routes", replacement: "./packages/http-routes/src/index.ts" },
      { find: "@open-managed-agents/integrations-core", replacement: "./packages/integrations-core/src/index.ts" },
      { find: "@open-managed-agents/integrations-adapters-cf", replacement: "./packages/integrations-adapters-cf/src/index.ts" },
      { find: "@open-managed-agents/integrations-adapters-node", replacement: "./packages/integrations-adapters-node/src/index.ts" },

      // ─── markdown / session-runtime / acp-runtime / agent (internal) ──
      { find: "@open-managed-agents/markdown/adapters/node", replacement: "./packages/markdown/src/adapters/node.ts" },
      { find: "@open-managed-agents/markdown/adapters/cf-workers-ai", replacement: "./packages/markdown/src/adapters/cf-workers-ai.ts" },
      { find: "@open-managed-agents/markdown", replacement: "./packages/markdown/src/index.ts" },
      { find: "@open-managed-agents/session-runtime/settle-batch", replacement: "./packages/session-runtime/src/settle-batch.ts" },
      { find: "@open-managed-agents/session-runtime/recovery", replacement: "./packages/session-runtime/src/recovery.ts" },
      { find: "@open-managed-agents/session-runtime/execution-lease", replacement: "./packages/session-runtime/src/execution-lease.ts" },
      { find: "@open-managed-agents/session-runtime/session-sandbox-fence", replacement: "./packages/session-runtime/src/session-sandbox-fence.ts" },
      { find: "@open-managed-agents/session-runtime", replacement: "./packages/session-runtime/src/index.ts" },
      { find: "@open-managed-agents/acp-runtime/cf-sandbox", replacement: "./packages/acp-runtime/src/cf-sandbox.ts" },
      { find: "@open-managed-agents/acp-runtime/known-agents", replacement: "./packages/acp-runtime/src/known-agents.ts" },
      { find: "@open-managed-agents/acp-runtime/native-state", replacement: "./packages/acp-runtime/src/native-state.ts" },
      { find: "@open-managed-agents/acp-runtime/placement", replacement: "./packages/acp-runtime/src/placement.ts" },
      { find: "@open-managed-agents/acp-runtime/installed-harnesses", replacement: "./packages/acp-runtime/src/installed-harnesses.ts" },
      { find: "@open-managed-agents/acp-runtime/environment-setup", replacement: "./packages/acp-runtime/src/environment-setup.ts" },
      { find: "@open-managed-agents/acp-runtime/sandbox-agent", replacement: "./packages/acp-runtime/src/sandbox-agent.ts" },
      { find: "@open-managed-agents/acp-runtime/skill-registration", replacement: "./packages/acp-runtime/src/skill-registration.ts" },
      { find: "@open-managed-agents/acp-runtime/registry-pins", replacement: "./packages/acp-runtime/src/acp-registry-pins.ts" },
      { find: "@open-managed-agents/acp-runtime/sandbox-spawner", replacement: "./packages/acp-runtime/src/spawners/sandbox.ts" },
      { find: "@open-managed-agents/acp-runtime/node-spawner", replacement: "./packages/acp-runtime/src/node-spawner.ts" },
      { find: "@open-managed-agents/acp-runtime/registry", replacement: "./packages/acp-runtime/src/registry.ts" },
      {
        find: "@open-managed-agents/acp-runtime/inference-config",
        replacement: "./packages/acp-runtime/src/inference/index.ts",
      },
      { find: "@open-managed-agents/acp-runtime", replacement: "./packages/acp-runtime/src/index.ts" },

      // ─── v2 composition SDK (package name intentionally shorter than folder) ───
      { find: "@open-managed-agents/app/capabilities", replacement: "./packages/managed-agents-app/src/capabilities.ts" },
      { find: "@open-managed-agents/app/features", replacement: "./packages/managed-agents-app/src/features.ts" },
      { find: "@open-managed-agents/app/managed-agents", replacement: "./packages/managed-agents-app/src/managed-agents.ts" },
      { find: "@open-managed-agents/app/modules/agents", replacement: "./packages/managed-agents-app/src/modules/agents.ts" },
      { find: "@open-managed-agents/app/modules/credentials", replacement: "./packages/managed-agents-app/src/modules/credentials.ts" },
      { find: "@open-managed-agents/app/modules/deployment-runs", replacement: "./packages/managed-agents-app/src/modules/deployment-runs.ts" },
      { find: "@open-managed-agents/app/modules/deployments", replacement: "./packages/managed-agents-app/src/modules/deployments.ts" },
      { find: "@open-managed-agents/app/modules/dreams", replacement: "./packages/managed-agents-app/src/modules/dreams.ts" },
      { find: "@open-managed-agents/app/modules/environments", replacement: "./packages/managed-agents-app/src/modules/environments.ts" },
      { find: "@open-managed-agents/app/modules/environment-work", replacement: "./packages/managed-agents-app/src/modules/environment-work.ts" },
      { find: "@open-managed-agents/app/modules/files", replacement: "./packages/managed-agents-app/src/modules/files.ts" },
      { find: "@open-managed-agents/app/modules/memory-stores", replacement: "./packages/managed-agents-app/src/modules/memory-stores.ts" },
      { find: "@open-managed-agents/app/modules/memories", replacement: "./packages/managed-agents-app/src/modules/memories.ts" },
      { find: "@open-managed-agents/app/modules/models", replacement: "./packages/managed-agents-app/src/modules/models.ts" },
      { find: "@open-managed-agents/app/modules/session-events", replacement: "./packages/managed-agents-app/src/modules/session-events.ts" },
      { find: "@open-managed-agents/app/modules/session-resources", replacement: "./packages/managed-agents-app/src/modules/session-resources.ts" },
      { find: "@open-managed-agents/app/modules/session-thread-events", replacement: "./packages/managed-agents-app/src/modules/session-thread-events.ts" },
      { find: "@open-managed-agents/app/modules/session-threads", replacement: "./packages/managed-agents-app/src/modules/session-threads.ts" },
      { find: "@open-managed-agents/app/modules/sessions", replacement: "./packages/managed-agents-app/src/modules/sessions.ts" },
      { find: "@open-managed-agents/app/modules/skills", replacement: "./packages/managed-agents-app/src/modules/skills.ts" },
      { find: "@open-managed-agents/app/modules/tunnels", replacement: "./packages/managed-agents-app/src/modules/tunnels.ts" },
      { find: "@open-managed-agents/app/modules/user-profiles", replacement: "./packages/managed-agents-app/src/modules/user-profiles.ts" },
      { find: "@open-managed-agents/app/modules/vaults", replacement: "./packages/managed-agents-app/src/modules/vaults.ts" },
      { find: "@open-managed-agents/app/openma", replacement: "./packages/managed-agents-app/src/openma.ts" },
      { find: "@open-managed-agents/app", replacement: "./packages/managed-agents-app/src/index.ts" },

      // ─── platform-cloudflare (subpaths before barrel alias) ───────────
      { find: "@open-managed-agents/platform-cloudflare/config", replacement: "./packages/platform-cloudflare/src/config.ts" },
      { find: "@open-managed-agents/platform-cloudflare/hyperdrive-sql", replacement: "./packages/platform-cloudflare/src/hyperdrive-sql.ts" },
      { find: "@open-managed-agents/platform-cloudflare/runtime-host", replacement: "./packages/platform-cloudflare/src/runtime-host.ts" },
      { find: "@open-managed-agents/platform-cloudflare/session-backend", replacement: "./packages/platform-cloudflare/src/session-backend.ts" },
      { find: "@open-managed-agents/platform-cloudflare/planes", replacement: "./packages/platform-cloudflare/src/planes.ts" },
      { find: "@open-managed-agents/platform-cloudflare", replacement: "./packages/platform-cloudflare/src/index.ts" },

      // Catch-all fallbacks for the vitest module graph (workerd needs the
      // explicit entries above; this helps node-side tests resolve any
      // newly-added subpath without a config edit).
      { find: /^@open-managed-agents\/([a-z][a-z0-9-]*)\/(.+)$/, replacement: "./packages/$1/src/$2" },
      { find: /^@open-managed-agents\/([a-z][a-z0-9-]*)$/, replacement: "./packages/$1/src/index.ts" },
    ],
  },
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
    globalSetup: ["./test/integration/oauth-mcp-local-server.global.ts"],
    // bash-parser is an old CommonJS package with extensionless transitive
    // requires. workerd's module loader cannot resolve that shape directly,
    // so pre-bundle the complete package instead of relying on whichever
    // dependencies happen to be hoisted into the workspace root.
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["bash-parser"],
          // Keep vi.mock(importOriginal) on Vite's normal module path. The
          // Workers pool cannot currently re-import an optimized `ai` URL
          // after appending its cache-busting query string.
          exclude: ["ai"],
          esbuildOptions: {
            // Several bash-parser transitive packages publish a stale
            // `jsnext:main` pointing at an omitted source file. Prefer their
            // shipped CommonJS entry, and leave Node built-ins to workerd's
            // nodejs_compat layer.
            mainFields: ["browser", "module", "main"],
            platform: "node",
          },
        },
      },
    },
    // Each file owns a workerd/miniflare runtime. Letting Vitest scale to all
    // host CPUs exhausts the local runtime and turns trivial requests into
    // exact 30s timeouts. CI can opt into a single worker because the
    // workerd RPC pool must finish all pending requests before teardown;
    // concurrent file shutdowns otherwise surface as
    // `EnvironmentTeardownError: Closing rpc while "resolve" was pending`.
    maxWorkers: Number(process.env.OMA_CF_VITEST_MAX_WORKERS ?? 2),
    fileParallelism: process.env.OMA_CF_VITEST_SERIAL === "1" ? false : undefined,
    reporters: process.env.OMA_CF_VITEST_VERBOSE === "1" ? ["verbose"] : undefined,
    // Vitest 5 fsModuleCache warm-snapshots are inlined into a single
    // workerd WebSocket frame by @cloudflare/vitest-plugin
    // (cloudflare/workers-sdk#16349). Our import graph exceeds the 32 MiB
    // limit → WS 1009 "Message is too large" / pool workers exit. Disable
    // the cache so modules are fetched one-at-a-time. Do NOT set
    // isolate:false here — reused module graphs bleed vi.mock / D1 setup
    // across files in this suite.
    fsModuleCache: false,
    // Vitest 5 calls `state().rpc.onUserConsoleLog(...)` in a microtask
    // without catching rejections (`console.js`), while
    // `@cloudflare/vitest-plugin` buffers cross-I/O-context Worker/DO
    // console logs on a 50ms flush interval (`pendingConsoleLogs`). When a
    // test file finishes while a buffered log is still pending, `rpcDone()`
    // snapshots pending promises once and `rpc.$rejectPendingCalls` rejects
    // the late `onUserConsoleLog` call as an unhandled
    // `EnvironmentTeardownError`, failing otherwise-green shards. Ignore
    // only that exact teardown error; keep every other
    // `EnvironmentTeardownError` (e.g. pending `resolve` / `fetch`) and all
    // real unhandled errors fatal.
    onUnhandledError(error) {
      if (isWorkerdConsoleLogTeardownError(error)) {
        return false;
      }
    },
    exclude: [
      // Historical source snapshots and independent probes run explicitly.
      "**/.validation/**",
      "**/probe.validation/**",
      "**/node_modules/**",
      "**/.git/**",
      "**/.claude/worktrees/**",
      "**/.pnpm-store/**",
      // This is a node:test architecture suite and is run explicitly by
      // test:architecture, not inside workerd/Vitest.
      "scripts/build-cf-work-runner.test.mjs",
      "scripts/prepare-cf-work-runner.test.mjs",
      "apps/agent/tests/cf-webhook-native-fetch.test.mjs",
      "apps/agent/tests/cf-work-poll-routing.test.mjs",
      "scripts/provider-package-boundaries.test.mjs",
      "scripts/check-sandbox-provider-primitives.test.mjs",
      "scripts/check-dependency-sources.test.mjs",
      "scripts/migration-compatibility.test.mjs",
      "scripts/ci-impact-surfaces.test.mjs",
      "scripts/check-platform-parity.test.mjs",
      "scripts/ci-console-e2e-scope.test.mjs",
      "scripts/ci-console-e2e-scope.test.mjs",
      "scripts/release-check.test.mjs",
      // Test wiring gate (node:test, spawns vitest/git); run by test:architecture.
      "scripts/test-wiring-commands.test.mjs",
      "scripts/check-test-wiring.test.mjs",
      // Session structure ratchets (node:test); run by test:architecture.
      "scripts/check-session-ratchets.test.mjs",
      // FVDD Ring-1 purity & spec alignment gate (node:test); run by test:architecture.
      "scripts/check-fvdd-boundaries.test.mjs",
      "scripts/check-ilvm.test.mjs",
      // Node git subprocess test; executed by test:architecture in both CI jobs.
      "scripts/record-worker-source.test.mjs",
      // Needs full git history and tags. The release-check CI job runs it;
      // workerd cannot import node:child_process from this file.
      "scripts/release-check.history.test.mjs",
      "scripts/setup-cf.test.mjs",
      "scripts/setup-fly.test.mjs",
      "scripts/setup-groundbox.test.mjs",
      "scripts/start-render.test.mjs",
      // Self-host bootstrap script; node:test, run by test:self-host.
      "scripts/bootstrap-model-card.test.mjs",
      // Credential certification orchestrates real Node child processes and
      // is run explicitly by test:certification:runner.
      "scripts/live-certification.test.mjs",
      "scripts/offline-certification.test.mjs",
      "scripts/cost-attribution-certification.test.mjs",
      "scripts/local-release-certification.test.mjs",
      "scripts/deepseek-live-certification.test.mjs",
      "scripts/backchat-live-config.test.mjs",
      "scripts/harness-in-sandbox-live-certification.test.mjs",
      "test/e2e/**",
      "**/.vercel/**",
      "apps/agent/build-*/**",
      "apps/console/**",
      "apps/main-node/**",
      "apps/matter/**",
      "packages/control-plane-node/**",
      // Node-only: the code-mode adapter keeps QuickJS in a worker thread
      // (node:worker_threads), which workerd has no module for. The Node pool
      // runs it (apps/main-node/vitest.config.ts).
      "packages/agent-harness/test/codemode.test.ts",
      "apps/main-fly/**",
      "apps/main-vercel/**",
      "packages/platform-vercel/**",
      // Dual-backend conformance suite uses node:sqlite in-memory DB and runs
      // under packages/platform-cloudflare/vitest.config.ts (cf-packages Node job).
      "packages/platform-cloudflare/test/cf-dual-backend.test.ts",
      "packages/auth/**",
      "packages/acp-runtime/**",
      "packages/cli/**",
      "packages/core/**",
      "packages/server/**",
      "packages/cap/test/**",
      "packages/integrations-adapters-node/**",
      "packages/integrations-adapters-cf/test/**",
      "packages/managed-agents-adapters-blob/test/**",
      "packages/managed-agents-adapters-sql/test/**",
      "packages/managed-agents-adapters-runtime/test/**",
      "packages/managed-agents-runtime/**",
      "packages/openai-agents-api/**",
      "packages/openai-agents-compat/**",
      "packages/openai-agents-sdk-audit/**",
      "packages/managed-runtime-host/**",
      "packages/managed-runtime-node/**",
      "packages/managed-runtime-cloudflare-bridge/**",
      "packages/managed-runtime-cloudflare/**",
      "packages/managed-runtime-blaxel/**",
      "packages/managed-runtime-boxlite/**",
      "packages/managed-runtime-sprites/**",
      "packages/managed-runtime-vercel/**",
      "packages/managed-runtime-modal/**",
      "packages/managed-runtime-superserve/**",
      "packages/managed-runtime-daytona/**",
      "packages/managed-runtime-e2b/**",
      "packages/managed-runtime-sandbox/**",
      // Provider activation/dispatch packages and their SQL intent store run
      // in their own Node Vitest projects. In particular, better-sqlite3 may
      // not be loaded by the workerd pool used by this root project.
      "packages/environment-activation-*/**",
      "packages/environment-dispatch-*/**",
      "packages/node-database-*/**",
      "packages/sandbox-adapter-boxd/**",
      "packages/sandbox-adapter-boxrun/**",
      "packages/sandbox-adapter-daytona/**",
      "packages/sandbox-adapter-e2b/**",
      "packages/sandbox-adapter-groundbox/**",
      "packages/sandbox-adapter-sandboxplease/**",
      "packages/sandbox-adapter-opensandbox/**",
      "packages/sandbox-adapter-litebox/**",
      "packages/sandbox-adapter-mabox/**",
      "packages/sandbox-port-kit/**",
      // Real Node fetch (undici) behaviour of the shared proxy hop.
      "packages/http-routes/test/node/**",
      "packages/harness-supervisor/**",
      "packages/harness-runtime-acp/**",
      "packages/sandbox-orphan-store-sql/**",
      "packages/session-runtime-sql/test/**",
      "packages/managed-agents-api/test/official-environment-worker.contract.test.ts",
      "packages/managed-agents-api/test/session-events-stream.retention.test.ts",
      "packages/sandbox/test/**",
      // Harbor task archives shell out to tar (node:child_process); run by
      // their own Node Vitest projects in test:packages.
      "packages/harbor-tasks/**",
      "packages/evals-runner/test/harbor.test.ts",
      "packages/agent-store-sql/test/**",
      "packages/credential-store-sql/test/**",
      "packages/deployment-store-sql/test/**",
      "packages/deployment-run-store-sql/test/**",
      "packages/dream-store-sql/test/**",
      "packages/environment-store-sql/test/**",
      "packages/environment-work-store-sql/test/**",
      "packages/file-store-sql/test/**",
      "packages/memory-store-store-sql/test/**",
      "packages/memory-document-store-sql/test/**",
      "packages/skill-store-sql/test/**",
      "packages/tunnel-store-sql/test/**",
      "packages/user-profile-store-sql/test/**",
      "packages/session-event-store-sql/test/**",
      "packages/session-resource-store-sql/test/**",
      "packages/session-thread-store-sql/test/**",
      "packages/session-runtime/test/**",
      "packages/session-fsm/test/**",
      "packages/vault-store-sql/test/**",
    ],
    pool: cloudflarePool(cfWorkerOptions),
  },
});

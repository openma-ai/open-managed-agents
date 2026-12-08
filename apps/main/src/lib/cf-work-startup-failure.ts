import { buildWorkStartupFailureRoutes } from "@open-managed-agents/http-routes";
import { authenticateWorkStartupFailureBearer } from "@open-managed-agents/managed-agents-adapters-runtime";
import { SqlSessionRuntimeProjectionPersistence } from "@open-managed-agents/managed-agents-adapters-sql";
import { SqlEnvironmentWorkStore } from "@open-managed-agents/environment-work-store-sql";
import { WebCryptoAesGcm } from "@open-managed-agents/integrations-adapters-cf";
import { buildCfTenantDbProvider } from "@open-managed-agents/services";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import type { Env } from "@open-managed-agents/shared";
import { cfWorkTokenLookup } from "./cf-work-token-lookup";

export function cfWorkStartupFailureRoutes(env: Env) {
  const resolveByTokenHash = cfWorkTokenLookup(env);
  return buildWorkStartupFailureRoutes({
    authenticate: async (token, path) => {
      const root = env.PLATFORM_ROOT_SECRET;
      return authenticateWorkStartupFailureBearer({
        token,
        path,
        resolveByTokenHash,
        now: () => new Date(),
        ...(root ? {
          crypto: new WebCryptoAesGcm(root, "managed.environment-work.session-token"),
          find: async claim => {
            const sql = new CfD1SqlClient(await buildCfTenantDbProvider(env).resolve(claim.workspaceId));
            const cipher = new WebCryptoAesGcm(root, "managed.environment-work.secret");
            return new SqlEnvironmentWorkStore(sql, {
              seal: async ({ plaintext }) => ({ ciphertext: await cipher.encrypt(plaintext) }),
              open: async ({ ciphertext }) => ({ plaintext: await cipher.decrypt(ciphertext) }),
            }).find(claim);
          },
        } : {}),
      });
    },
    persistenceFor: async claim => new SqlSessionRuntimeProjectionPersistence(
      new CfD1SqlClient(await buildCfTenantDbProvider(env).resolve(claim.workspaceId)), { dialect: "sqlite" }),
  });
}

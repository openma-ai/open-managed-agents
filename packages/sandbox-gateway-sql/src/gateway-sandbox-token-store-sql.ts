// The sandbox token store gateways verify against (design §0.0b B.1, B.3):
// one token type, three lanes that issue it. A Session's sandbox token belongs
// to its running execution attempt (`managed_session_executions`), its held
// Environment Work claim (`managed_environment_work`, ADR 0005), or its active
// durable tool-request lease (`managed_tool_requests`, #615). Verification only
// knows the Session id and the token, so `find` asks all three and takes the
// lane holding the hash. A hash held by more than one lane is a broken
// invariant and throws (the authority answers `unavailable`, 503), never a
// silent pick.

import type { SqlClient } from "@open-managed-agents/sql-client";
import type { SandboxTokenStore } from "@open-managed-agents/sandbox-gateway";
import { createSqlEnvironmentWorkSandboxTokenStore } from "./environment-work-sandbox-token-store-sql";
import { createSqlSandboxTokenStore } from "./sandbox-token-store-sql";
import {
  createSqlToolRequestSandboxTokenStore,
  isToolRequestSandboxTokenRef,
} from "./tool-request-sandbox-token-store-sql";

export function createSqlGatewaySandboxTokenStore(sql: SqlClient): SandboxTokenStore {
  const executions = createSqlSandboxTokenStore(sql);
  const work = createSqlEnvironmentWorkSandboxTokenStore(sql);
  const toolRequests = createSqlToolRequestSandboxTokenStore(sql);
  return {
    async find(input) {
      const [execution, claim, toolRequest] = await Promise.all([
        executions.find(input),
        work.find(input),
        toolRequests.find(input),
      ]);
      const holders = [execution, claim, toolRequest].filter(
        (found): found is NonNullable<typeof found> => found?.attempt != null,
      );
      if (holders.length > 1) {
        throw new Error(
          `Sandbox token of Session ${input.sessionId} is held by more than one execution/work/tool lane`,
        );
      }
      if (holders.length === 1) return holders[0]!;
      return execution ?? claim ?? toolRequest;
    },
    findSession: (input) => executions.findSession(input),
    replaceTokenHash: (input) =>
      isToolRequestSandboxTokenRef(input.fence)
        ? toolRequests.replaceTokenHash(input)
        : executions.replaceTokenHash(input),
  };
}

import { NoopLogger } from "@open-managed-agents/observability";
import { CasConflict } from "@open-managed-agents/sql-client";
import { installDbUnhandledRejectionNet } from "../../../../packages/control-plane-node/src/lib/db-unhandled-rejection.js";

const logger = new NoopLogger();
logger.fatal = (obj, msg) => {
  if (typeof msg === "string" && msg.startsWith("{")) {
    console.log(msg);
    return;
  }
  const fields = typeof obj === "string" ? { message: obj } : obj;
  console.log(JSON.stringify({ msg: "process.failure", ...fields }));
};

const maxFatals = process.env.OMA_FIXTURE_MAX_FATALS !== undefined
  ? Number(process.env.OMA_FIXTURE_MAX_FATALS)
  : 5;
const count = process.env.OMA_FIXTURE_FAILURE_COUNT !== undefined
  ? Number(process.env.OMA_FIXTURE_FAILURE_COUNT)
  : 1;

installDbUnhandledRejectionNet({
  logger,
  circuitBreaker: { maxFatals, windowMs: 60_000 },
  exit: (code) => process.exit(code),
});

for (let i = 0; i < count; i += 1) {
  Promise.reject(new CasConflict({
    op: "session_execution.settle",
    sessionId: "session_fatal",
    cause: new Error(`conditional update matched no row (${i + 1})`),
  }));
}

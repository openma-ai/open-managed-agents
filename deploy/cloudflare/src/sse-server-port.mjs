/**
 * Open Managed Agents v2 — Unified Cloud ILVM Server-Side SSE Stream Port (`deploy/shared/sse-server-port.mjs`).
 *
 * Driven directly by the Z3 `PROVED_UNBOUNDED` ILVM `sse_stream_server_v1` protocol (`INV-S26`, `INV-L26`,
 * `sse-server-fsm.mjs`, `driveAsync(..., { policy: "FailFast" })`).
 *
 * Shared byte-for-byte between Cloudflare Workers and Vercel Serverless:
 *  - Executes `StartStartOneshotDrain -> ReadTieredBacklog -> StartFinishBacklogDrain -> Closed`
 *  - Guarantees `OneShotDrain` never leaks volatile subscriptions (`INV_SSE_ONESHOT_NEVER_SUBSCRIBES_OR_TAILS`)
 *  - Guarantees absorbing single-teardown `Closed` (`INV_SSE_CLOSED_ABSORBING`, `closed_rank === 1`)
 */

import { CORS_HEADERS, errorResp } from "./auth-shell.mjs";
import { driveAsync, initialMachine } from "./sse-server-fsm.mjs";

export function formatSseEvents(events) {
  return (Array.isArray(events) ? events : [])
    .map((ev) => `id: ${ev.event_id}\nevent: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`)
    .join("");
}

/**
 * Executes a serverless one-shot tiered SSE backlog drain under ILVM `sse_stream_server_v1`.
 */
export async function executeCloudSseOneShotDrain({
  readBacklog,
  drainBacklog = true,
  onTransition,
}) {
  let readError = null;
  const port = {
    async execute(effect) {
      try {
        if (effect.kind === "ReadTieredBacklog") {
          const events = await readBacklog();
          return { kind: "ReadTieredBacklogOk", value: Array.isArray(events) ? events : [] };
        }
        return { kind: "Rejected" };
      } catch (err) {
        readError = err;
        return { kind: "Rejected" };
      }
    },
  };

  let { machine } = await driveAsync(
    initialMachine(),
    { kind: "StartStartOneshotDrain" },
    port,
    { policy: "FailFast", maxSteps: 6, onTransition },
  );

  if (machine.state.phase !== "DrainingBacklog") {
    const status = Number(readError?.status) || 500;
    const code = readError?.code || "sse_backlog_error";
    const msg = String(readError?.message || readError || "failed to read tiered SSE backlog");
    return errorResp(status, code, msg);
  }

  const events = drainBacklog ? machine.state.backlog_batch || [] : [];

  const done = await driveAsync(
    machine,
    { kind: "StartFinishBacklogDrain" },
    port,
    { policy: "FailFast", maxSteps: 4, onTransition },
  );
  machine = done.machine;

  if (machine.state.phase !== "Closed" || machine.state.closed_rank !== 1) {
    return errorResp(500, "sse_internal", `sse_stream_server_v1 ended in ${machine.state.phase}`);
  }

  return new Response(formatSseEvents(events), {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      ...CORS_HEADERS,
    },
  });
}

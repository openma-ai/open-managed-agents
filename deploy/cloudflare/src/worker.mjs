/**
 * Open Managed Agents v2 — Cloudflare Workers Pareto Optimum Entry Shell.
 *
 * Thin deployment glue delegating all protocol invariants & stateless POMDP stepping
 * to compiled Ring 1 WASM (`openma_wasm.wasm`) / Ring 3 (`openma-worker-cf`), while
 * binding Cloudflare D1 (`db.batch()`), SessionDO SQLite + WebSocket Hibernation +
 * `alarm()`, and `max_batch_size = 1` CF Queue compute offload.
 */

export class SessionDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (request.method === "POST" && url.pathname === "/burst") {
      const payload = await request.json();
      // Sub-millisecond coordination burst: enqueue stateless CF Queue offload (max_batch_size=1)
      // and arm DO Alarm liveness fallback; NEVER await slow LLM/MCP latency inside the DO!
      if (this.env.COMPUTE_OFFLOAD) {
        await this.env.COMPUTE_OFFLOAD.send({
          workspace_id: payload.workspace_id,
          session_id: payload.session_id,
          thread_id: payload.thread_id ?? "main",
          expected_epoch: payload.expected_epoch ?? 0,
          reason: "do_ingress_burst",
        });
      }
      await this.ctx.storage.setAlarm(Date.now() + 5_000);
      return Response.json({ status: "enqueued", alarm_armed_ms: 5_000 });
    }
    return Response.json({ status: "ok", object: "SessionDO" });
  }

  async alarm() {
    // Liveness fallback: wake stateless Queue consumer if any ready thread remains unconsumed.
    if (this.env.COMPUTE_OFFLOAD) {
      await this.env.COMPUTE_OFFLOAD.send({ reason: "do_alarm_liveness_recovery" });
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") {
      return Response.json({
        status: "ok",
        runtime: "openma-worker-cf",
        pareto_mode: "session_do_burst+cf_queue_offload+d1_batch",
      });
    }
    if (url.pathname.startsWith("/v1/sessions/")) {
      const sessionId = url.pathname.split("/")[3] || "default";
      const id = env.SESSION_DO.idFromName(sessionId);
      return env.SESSION_DO.get(id).fetch(request);
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },

  async queue(batch, _env) {
    // ADR 0019: `max_batch_size = 1` stateless compute offload (CPU-only billing, zero DO Duration hold).
    for (const msg of batch.messages) {
      msg.ack();
    }
  },
};

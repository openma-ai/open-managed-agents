# Queue-Backed Session Wakeup & Redelivery

Open Managed Agents delivers session execution wakeups through the runtime-neutral `Queue<T>` / `DeadLetterQueue<T>` port in `packages/queue`, eliminating normal-path 1-second global `managed_session_executions` polling on idle workers while keeping the execution store authoritative for progress, ownership/fencing, and completion.

---

## Core Invariants

1. **Authoritative execution store (DB fencing never replaced by MQ visibility)**
   - Wakeup messages (`SessionExecutionWakeupMessage`: `{ kind, workspaceId, sessionId, executionId, laneId, reason, enqueuedAt }`) are delivery hints only.
   - Consumers **always** re-read and atomically claim authoritative state from `managed_session_executions` (`SqlSessionExecutionStore`) instead of fabricating turns from queue message bodies.
   - Duplicate deliveries and stale consumers whose DB lease expired are fenced out at `renew` and `settle` (`{ type: "lost" }`) and can never advance a session twice or overwrite a newer owner's output.

2. **ACK only after durable completion/no-op or durable transfer of responsibility**
   - A consumer awaits full execution + durable DB settlement before returning from the `QueueHandler` (which triggers broker ACK).
   - When yielding (local capacity saturation), handing off a queued successor on the same lane after settlement, or deferring a premature delivery during an active-owner timing mismatch, the consumer **establishes the successor wakeup first** (`queue.enqueue(...)`) and only then ACKs the current delivery.
   - If establishing the successor fails (or no producer binding is available), the consumer throws `QueueRetryError({ retryDelaySec })` so the broker retains and redelivers the original message.

3. **Active-owner timing mismatch (never ACK into permanent dormancy)**
   - When a wakeup arrives while another owner holds an unexpired DB lease (`state = 'running'` and `lease_expires_at_ms > now`), the consumer does **not** ACK the message as a terminal no-op.
   - Instead, it computes a retry delay aligned to the remaining DB lease TTL (`computeLeaseRetryDelaySec(leaseExpiresAtMs, nowMs)`) and schedules a delayed `lease_retry` wakeup (or retries via `QueueRetryError.retryDelaySec`) so recovery triggers promptly after the lease expires if the previous owner died silently.

4. **No hot-looping on blocked or held sessions**
   - Sessions parked in `requires_action` (awaiting `user.custom_tool_result` or `user.tool_confirmation`) have no claimable execution rows while waiting, and rows marked `held_after_exhausted_ms IS NOT NULL` are explicitly excluded from claims and outbox publication.
   - Accepting `user.custom_tool_result` atomically commits the continuation execution row and publishes a `reason: "custom_tool_result"` wakeup to resume the waiting session immediately.

---

## Admission-to-Send Protocol & Crash-Window Repair

Database admission and external queue publication are **never** assumed to share an atomic distributed transaction:

```
1. Transactional DB admission
   SqlSessionStore.insert / SqlSessionEventStore.append / SqlSessionExecutionStore.admit
   atomically commits the event + `managed_session_executions` row (state='queued', revision=1).

2. Immediate best-effort wakeup publish
   Worker/adapter publishes `SessionExecutionWakeupMessage` to `Queue.enqueue(...)`.
   - On success: upserts `(workspace_id, execution_id, published_revision, published_at_ms)`
     in `managed_session_wakeup_dispatches`.
   - On failure or process crash before send: no dispatch row is written (or
     `published_revision < execution.revision`).

3. Bounded outbox publisher / reconciler
   `NodeSessionWakeupOutboxPublisher` (Node) and `reconcileCfSessionExecutionWakeups` (CF)
   periodically scan a bounded batch (`LIMIT N`) of unpublished or stale-unclaimed lane heads
   in `managed_session_executions LEFT JOIN managed_session_wakeup_dispatches`:
   - Publishes wakeup via `Queue.enqueue(...)` (or direct `SessionDO` wake on CF without queue).
   - Marks `managed_session_wakeup_dispatches` ONLY AFTER send succeeds.
   - Crash before send -> next pass publishes it (no lost work).
   - Crash after send / before mark -> next pass sends a harmless duplicate (DB claim fencing
     prevents double execution).
   - Prunes terminal dispatch rows whose executions are no longer `queued` or `running`.
```

### Storage Backend Parity

Both `queue_messages` (`ensureSqlQueueSchema`) and `managed_session_wakeup_dispatches` (`ensureSessionWakeupOutboxSchema` / `SqlSessionWakeupOutboxStore`) use portable ANSI SQL (`VARCHAR(191)`, `BIGINT`, `ON CONFLICT ... DO UPDATE`, `LEFT JOIN`, `NOT EXISTS`) and run identically across:

- **SQLite** (Node local / single-replica)
- **PostgreSQL** (`FOR UPDATE SKIP LOCKED` in `createSqlQueue`)
- **MySQL** (`utf8mb4_unicode_ci` collation parity + `Mysql2SqlClient` `ON CONFLICT` / `RETURNING` emulation)
- **Cloudflare D1** (`CfD1SqlClient`)

---

## Node Wiring & Configuration

Configure wakeup delivery in `apps/main-node/src/config.ts` via environment variables:

| Env Var | Default | Values / Bounds | Description |
|---|---|---|---|
| `SESSION_WAKEUP_QUEUE` | `auto` | `auto`, `memory`, `sql`, `external`, `poll` | Selects wakeup transport mode |
| `SESSION_WAKEUP_RECONCILE_INTERVAL_MS` | `15000` | integer >= `100` | Bounded outbox publisher scan interval |
| `SESSION_WAKEUP_RECONCILE_BATCH_SIZE` | `50` | integer `1..500` | Max executions published per reconcile scan |
| `SESSION_WAKEUP_SQL_POLL_INTERVAL_MS` | `250` | integer >= `10` | SQL-queue fallback adapter poll interval (`sql` mode only) |
| `SESSION_WAKEUP_VISIBILITY_TIMEOUT_MS` | `60000` | integer >= `1000` | SQL-queue fallback visibility lease timeout |
| `SESSION_WAKEUP_MAX_RETRIES` | `5` | integer `1..100` | Max queue retries before dead-lettering |

### Modes & Unsupported Adapter Behavior

- **`auto` (default)**: resolves to `memory` for single-replica SQLite with in-process realtime, and `sql` (`queue_messages` table) for multi-replica PostgreSQL/MySQL or replicated realtime.
- **`memory` / native broker (`components.sessionWakeupQueue`)**: idle `NodeSessionExecutionWorker` instances subscribe to `Queue.subscribe` and perform **zero** normal-path execution-table polling queries while idle. The bounded outbox publisher runs independently on `reconcileIntervalMs`.
- **`sql`**: durable `queue_messages` table fallback across PostgreSQL, MySQL, and SQLite. Supports concurrent in-flight execution slots (`maxConcurrency = execution.concurrency`) and lease heartbeats while handlers run.
- **`external`**: requires a caller-supplied `Queue<SessionExecutionWakeupMessage>` (or `NodeSessionWakeupQueueComponent`) on `NodeComponents.sessionWakeupQueue` / `nodeDefaults(config, { sessionWakeupQueue })`. **Fails closed at startup** with an explicit error if omitted; an unsupported `SESSION_WAKEUP_QUEUE` value fails config validation via `NodeConfigError`.
- **`poll`**: legacy 1-second `managed_session_executions` worker polling fallback.

### Injecting a Custom Queue Broker Adapter

```ts
import { loadNodeConfig } from "@open-managed-agents/main-node/config";
import { nodeDefaults } from "@open-managed-agents/main-node/components";
import { createNodeControlPlane } from "@open-managed-agents/main-node/control-plane";

const config = loadNodeConfig({ ...process.env, SESSION_WAKEUP_QUEUE: "external" });
const cp = await createNodeControlPlane(
  await nodeDefaults(config, {
    sessionWakeupQueue: {
      queue: myBrokerQueueAdapter, // implements Queue<SessionExecutionWakeupMessage>
      dlq: myBrokerDlqAdapter,     // optional DeadLetterQueue<SessionExecutionWakeupMessage>
      kind: "native",
      description: "nats-jetstream",
      stop: () => myBrokerConnection.close(),
    },
  }),
);
```

`/health` reports the active wakeup backend under `backends.session_wakeup_queue`.

---

## Cloudflare Wiring & Recovery

On Cloudflare (`mode: "do"`), event acceptance and `managed_session_executions` admission share one D1 batch (`executionOutbox: true`). If the subsequent service-binding HTTP call from `apps/main` to `SessionDO` fails or is lost, the DO would otherwise have no existing alarm.

Open Managed Agents closes this window with two cooperating layers:

1. **Queue fallback & consumer (`apps/main/src/lib/cf-session-wakeup-queue.ts`)**:
   - Bind optional `SESSION_WAKEUP_QUEUE` in `wrangler.jsonc`.
   - When `CfManagedSessionRuntimeAdapter` fails to reach `SessionDO` on `sessionEventsAccepted` or bootstrap `sessionStarted`, it enqueues a `SessionExecutionWakeupMessage` onto `SESSION_WAKEUP_QUEUE`.
   - `apps/main`'s `queue(batch, env)` entry routes `session-wakeup` batches through `dispatchCfSessionWakeupBatch` (`dispatchCfBatch` from `@open-managed-agents/queue`).
   - The consumer checks authoritative D1 `managed_session_executions`, defers active-owner timing mismatches (`delaySeconds` via successor enqueue or `m.retry({ delaySeconds })`), no-ops on terminal/held rows, and wakes `SessionDO` via `POST /sessions/:id/__internal/execution/wake` (re-initializing the DO from D1 first if `SessionDO` returns `409 session_uninitialized`).
2. **Bounded D1 outbox cron reconciler (`apps/main/src/lib/cf-scheduler-jobs.ts`)**:
   - The `session-execution-wakeup-recovery` scheduled job scans each D1 shard with `reconcileCfSessionExecutionWakeups` (`LIMIT 20`).
   - When `SESSION_WAKEUP_QUEUE` is bound, it publishes missed/stale wakeups to the queue; when `SESSION_WAKEUP_QUEUE` is unbound, it wakes `SessionDO` directly via `POST /sessions/:id/__internal/execution/wake` so self-hosted CF deployments recover lost notifications without requiring an extra queue binding.

---

## Observability & Metrics

Node exposes wakeup telemetry through the existing `MetricsRecorder` (scraped on `/metrics` in Prometheus format) and structured logs:

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `oma_session_wakeup_queue_age_seconds` | Histogram | `reason`, `mode` | End-to-end age from `enqueuedAt` to consumer delivery |
| `oma_session_wakeup_redeliveries_total` | Counter | `reason` | Redelivered wakeups (`attempts > 1`, `redelivery`, or `lease_retry`) |
| `oma_session_wakeup_publish_failures_total` | Counter | `source`, `reason` | Failed immediate, outbox, or handoff `Queue.enqueue` attempts |
| `oma_session_wakeup_stale_completions_rejected_total` | Counter | `stage` | Stale owner `renew` or `settle` calls rejected by DB fencing (`lost`) |
| `oma_session_wakeup_exhausted_recovery_total` | Counter | `action` | Expired/deadlined/exhausted executions recovered or finalized by reconciler |
| `oma_session_wakeup_deliveries_total` | Counter | `outcome`, `reason` | Wakeup consumer outcomes (`claimed`, `claimed_handoff`, `noop`, `delayed_active_owner`, `handoff_capacity`, etc.) |

On Cloudflare, redeliveries and DLQ arrivals are logged via `log`/`logError` and written to Analytics Engine (`env.ANALYTICS`) via `recordEvent`.

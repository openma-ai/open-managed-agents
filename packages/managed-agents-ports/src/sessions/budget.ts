import type { MonetaryAmount, Session, SessionUsage } from "../domain/session";
import type {
  ListCostPicoStore,
  ListPricing,
  TokenUsage,
} from "@open-managed-agents/domain/sessions";

/** Token counters of one session thread (wire names, integer counts). */
export interface SessionTokenTotals {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/** Session-wide counters. Only input/output are kept session-wide; cache
 * buckets are per thread (their existing meaning on both platforms). */
export interface SessionWideTokenTotals {
  input_tokens: number;
  output_tokens: number;
}

/** Any event; only `span.model_request_end` with `model_usage` is read. */
export interface ModelSpanLike {
  type?: string;
  model_usage?: Record<string, number | undefined> | null;
}

/**
 * Platform persistence for token counters. Cloudflare keeps them in SessionDO
 * state; Node keeps an execution-scoped in-memory store seeded from the
 * persisted Session.usage. Loads return null for a thread never credited.
 */
export interface SessionUsageStorePort {
  loadThread(threadId: string): SessionTokenTotals | null;
  loadSession(): SessionWideTokenTotals;
  save(change: {
    threadId: string;
    thread: SessionTokenTotals;
    session: SessionWideTokenTotals;
  }): void;
}

export interface SessionUsageMeter {
  /** Credit a delta to a thread and keep the session-wide input/output in step. */
  credit(threadId: string, delta: TokenUsage): void;
  /** Credit the cache buckets of a model span. True when anything was credited. */
  creditModelSpan(threadId: string, event: ModelSpanLike): boolean;
  thread(threadId: string): SessionTokenTotals;
  session(): SessionWideTokenTotals;
}

/** `session.usage` as published after a credit (BetaManagedAgentsSessionUsageEvent:
 * "Periodic snapshot of the session's cumulative usage"). Session.usage is
 * projected from it, so publishing it is what fills GET /v1/sessions/:id. */
export interface SessionUsageReport {
  type: "session.usage";
  usage: SessionUsage;
}

export interface OpenSessionBudgetGateInput {
  session: Pick<Session, "budget" | "usage">;
  /** Looked up only when the session has a budget. */
  pricing(): Promise<ListPricing | null>;
  /** Platform persistence of `list_cost_pico`. */
  store: ListCostPicoStore;
}

type BudgetReachedStop = { type: "budget_reached" };

export type BudgetReachedStopEvents<Thread> = [
  { type: "session.thread_status_idle"; stopReason: BudgetReachedStop } & Thread,
  { type: "session.usage"; usage: SessionUsage; budget: MonetaryAmount },
  { type: "session.status_idle"; stopReason: BudgetReachedStop },
];

export type ModelEgressRequest =
  | { action: "begin" }
  | { action: "complete"; usage: TokenUsage };

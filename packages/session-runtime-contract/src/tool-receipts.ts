import { PRIMARY_TOOL_THREAD_ID } from "@open-managed-agents/session-fsm/tool-request";
import type { ToolRequest, ToolRequestStorePort } from "./tool-dispatch";

/** Background delivery for the long-lived worker. The store decides which
 * receipts are ready and in what order. Keep one sender per thread so a
 * stalled session cannot hold the claim loop or an execution slot. */
export class ToolReceiptPublisher {
  private readonly sending = new Map<string, Promise<void>>();
  private readonly retryAt = new Map<string, number>();
  private scan?: Promise<void>;
  private nextScan = 0;

  constructor(private readonly options: {
    store: ToolRequestStorePort;
    send: (row: ToolRequest) => Promise<void>;
    report: (error: unknown) => void;
    wake: () => void;
    signal: AbortSignal;
    limit: number;
  }) {}

  poll(): void {
    const { signal, limit, report } = this.options;
    if (signal.aborted || this.scan || this.sending.size >= limit || Date.now() < this.nextScan) return;
    this.scan = this.schedule().catch(error => {
      this.nextScan = Date.now() + 1_000;
      report(error);
    }).finally(() => { this.scan = undefined; });
  }

  private async schedule(): Promise<void> {
    const { store, signal, limit } = this.options;
    // A concurrent send can finish while the query is in flight. Don't
    // re-send a stale snapshot of its thread even if the slot is free now.
    const busy = new Set(this.sending.keys());
    const rows = await store.listPublishable({});
    if (signal.aborted) return;
    const time = Date.now();
    for (const [key, until] of this.retryAt) {
      if (time >= until) this.retryAt.delete(key);
    }
    const threads = new Map<string, ToolRequest[]>();
    for (const row of rows) {
      const key = JSON.stringify([row.workspaceId, row.sessionId, row.sessionThreadId ?? PRIMARY_TOOL_THREAD_ID]);
      if (busy.has(key) || this.retryAt.has(key)) continue;
      const thread = threads.get(key);
      if (thread) thread.push(row);
      else threads.set(key, [row]);
    }
    for (const [key, thread] of threads) {
      if (this.sending.size >= limit) break;
      const task = this.deliver(thread).catch(error => {
        // The durable row stays unpublished. A future scan retries the head
        // before its successors, with the same receipt idempotency key.
        this.retryAt.set(key, Date.now() + 1_000);
        this.options.report(error);
      }).finally(() => {
        this.sending.delete(key);
        this.options.wake();
      });
      this.sending.set(key, task);
    }
  }

  private async deliver(thread: ToolRequest[]): Promise<void> {
    for (const row of thread) {
      if (this.options.signal.aborted) return;
      await this.options.send(row);
    }
  }

  async stop(): Promise<void> {
    await this.scan;
    await Promise.allSettled(this.sending.values());
  }
}

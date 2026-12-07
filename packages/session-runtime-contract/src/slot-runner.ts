/**
 * Platform-neutral Push-Wake + Slot-Based Pull Runner (ADR 0018).
 *
 * Works identically across:
 * - Node (`apps/main-node` long-lived process with timer + PG LISTEN wake)
 * - Cloudflare (`RunnerHostDO` pure polling & assembly layer with RPC wake + DO alarm())
 * - Vercel (`apps/main-vercel` bounded serverless invocations via `drainOnce()`)
 *
 * Guarantees:
 * - Strict slot backpressure: never claims more work than `maxSlots - inFlight`.
 * - Wake is a latency hint only; adaptive polling guarantees zero dropped work.
 * - Serialized lease heartbeat (`setTimeout` + awaited renewal before settle): zero renew-vs-settle races.
 */

import { abortableDelay, isAbortError } from "./turn-abort";

export interface SlotLeaseFence {
  id: string;
  ownerId: string;
  attemptId: string;
  generation: number;
  leaseExpiresAtMs: number;
}

export interface SlotClaim<Item, Fence extends SlotLeaseFence = SlotLeaseFence> {
  item: Item;
  fence: Fence;
}

export interface SlotRunnerOptions<Item, Fence extends SlotLeaseFence = SlotLeaseFence> {
  ownerId: string;
  maxSlots: number;
  leaseTtlMs?: number;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  nowMs?: () => number;
  claim(input: {
    ownerId: string;
    limit: number;
    nowMs: number;
    leaseTtlMs: number;
  }): Promise<readonly SlotClaim<Item, Fence>[]>;
  renew(input: {
    fence: Fence;
    nowMs: number;
    leaseTtlMs: number;
  }): Promise<{ type: "renewed"; fence: Fence } | { type: "lost" }>;
  execute(
    claim: SlotClaim<Item, Fence>,
    context: {
      signal: AbortSignal;
      currentFence(): Fence;
    },
  ): Promise<void>;
  onError?(error: unknown, claim?: SlotClaim<Item, Fence>): void;
}

export interface SlotRunnerMetrics {
  inFlight: number;
  maxSlots: number;
  claimedTotal: number;
  completedTotal: number;
  failedTotal: number;
  leaseLostTotal: number;
  wakeCount: number;
  pollCount: number;
  backpressureSkips: number;
}

export class SessionSlotRunner<Item, Fence extends SlotLeaseFence = SlotLeaseFence> {
  private readonly maxSlots: number;
  private readonly leaseTtlMs: number;
  private readonly basePollIntervalMs: number;
  private readonly maxPollIntervalMs: number;
  private readonly nowMs: () => number;

  private readonly active = new Map<string, { promise: Promise<void>; abort: AbortController }>();
  private running = false;
  private loopAbort: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private wakeResolver: (() => void) | null = null;
  private pendingWake = false;

  private claimedTotal = 0;
  private completedTotal = 0;
  private failedTotal = 0;
  private leaseLostTotal = 0;
  private wakeCount = 0;
  private pollCount = 0;
  private backpressureSkips = 0;

  constructor(private readonly options: SlotRunnerOptions<Item, Fence>) {
    this.maxSlots = Math.max(1, Math.floor(options.maxSlots));
    this.leaseTtlMs = Math.max(300, options.leaseTtlMs ?? 30_000);
    this.basePollIntervalMs = Math.max(10, options.pollIntervalMs ?? 250);
    this.maxPollIntervalMs = Math.max(this.basePollIntervalMs, options.maxPollIntervalMs ?? 2_000);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Push-wake latency hint: immediately wakes the pull loop if a slot is available. */
  wake(): void {
    this.wakeCount += 1;
    this.pendingWake = true;
    const resolve = this.wakeResolver;
    this.wakeResolver = null;
    resolve?.();
  }

  /** Start the continuous push-wake + adaptive pull loop (Node / long-lived workers). */
  start(externalSignal?: AbortSignal): void {
    if (this.running) return;
    this.running = true;
    const controller = new AbortController();
    this.loopAbort = controller;
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener("abort", () => controller.abort(externalSignal.reason), { once: true });
    }
    this.loopPromise = this.runLoop(controller.signal).finally(() => {
      if (this.loopAbort === controller) {
        this.running = false;
        this.loopAbort = null;
        this.loopPromise = null;
      }
    });
  }

  /** Stop claiming new work, abort active slots, and wait for clean drain. */
  async stop(): Promise<void> {
    this.running = false;
    const loop = this.loopPromise;
    this.loopAbort?.abort("runner_stopped");
    this.loopAbort = null;
    this.wake();
    const activePromises: Array<Promise<void>> = [];
    for (const entry of this.active.values()) {
      entry.abort.abort("runner_stopped");
      activePromises.push(entry.promise);
    }
    await Promise.allSettled([
      ...(loop ? [loop] : []),
      ...activePromises,
    ]);
    if (this.loopPromise === loop) {
      this.loopPromise = null;
    }
    this.active.clear();
  }

  /**
   * Perform a single bounded claim-and-execute pass up to available slots.
   * Designed for Cloudflare `RunnerHostDO.alarm()` and Vercel serverless invocations.
   */
  async drainOnce(signal?: AbortSignal): Promise<{ claimed: number; hasMoreHint: boolean }> {
    const claimed = await this.claimUpToCapacity(signal);
    if (claimed.length === 0) {
      return { claimed: 0, hasMoreHint: false };
    }
    await Promise.allSettled(claimed);
    return {
      claimed: claimed.length,
      hasMoreHint: claimed.length >= this.maxSlots,
    };
  }

  getMetrics(): SlotRunnerMetrics {
    return {
      inFlight: this.active.size,
      maxSlots: this.maxSlots,
      claimedTotal: this.claimedTotal,
      completedTotal: this.completedTotal,
      failedTotal: this.failedTotal,
      leaseLostTotal: this.leaseLostTotal,
      wakeCount: this.wakeCount,
      pollCount: this.pollCount,
      backpressureSkips: this.backpressureSkips,
    };
  }

  private async runLoop(signal: AbortSignal): Promise<void> {
    let currentBackoffMs = this.basePollIntervalMs;
    while (!signal.aborted && this.running) {
      this.pendingWake = false;
      const started = await this.claimUpToCapacity(signal);
      if (started.length > 0) {
        currentBackoffMs = this.basePollIntervalMs;
        // If slots are still free and we got a full batch, loop immediately without sleeping.
        if (this.active.size < this.maxSlots && this.pendingWake) continue;
      } else {
        currentBackoffMs = Math.min(this.maxPollIntervalMs, Math.round(currentBackoffMs * 1.5));
      }
      if (this.pendingWake && this.active.size < this.maxSlots) continue;
      await this.waitForWakeOrTimeout(currentBackoffMs, signal);
    }
  }

  private async claimUpToCapacity(signal?: AbortSignal): Promise<Promise<void>[]> {
    if (signal?.aborted) return [];
    const available = this.maxSlots - this.active.size;
    if (available <= 0) {
      this.backpressureSkips += 1;
      return [];
    }
    this.pollCount += 1;
    let claims: readonly SlotClaim<Item, Fence>[];
    try {
      claims = await this.options.claim({
        ownerId: this.options.ownerId,
        limit: available,
        nowMs: this.nowMs(),
        leaseTtlMs: this.leaseTtlMs,
      });
    } catch (error) {
      this.options.onError?.(error);
      return [];
    }
    const launched: Promise<void>[] = [];
    for (const claim of claims) {
      if (this.active.size >= this.maxSlots) break;
      const key = `${claim.fence.id}:${claim.fence.attemptId}`;
      if (this.active.has(key)) continue;
      this.claimedTotal += 1;
      const slotAbort = new AbortController();
      if (signal) {
        if (signal.aborted) slotAbort.abort(signal.reason);
        else signal.addEventListener("abort", () => slotAbort.abort(signal.reason), { once: true });
      }
      const promise = this.executeSlot(claim, slotAbort).finally(() => {
        this.active.delete(key);
        // Releasing a slot immediately wakes the loop to pull queued backlogged work.
        if (this.running) this.wake();
      });
      this.active.set(key, { promise, abort: slotAbort });
      launched.push(promise);
    }
    return launched;
  }

  private async executeSlot(claim: SlotClaim<Item, Fence>, abort: AbortController): Promise<void> {
    let currentFence = claim.fence;
    let heartbeatStopped = false;
    let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
    let renewing: Promise<void> | null = null;
    const heartbeatIntervalMs = Math.max(100, Math.floor(this.leaseTtlMs / 3));

    const scheduleHeartbeat = () => {
      if (heartbeatStopped || abort.signal.aborted) return;
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = null;
        if (heartbeatStopped || abort.signal.aborted) return;
        renewing = (async () => {
          try {
            const renewed = await this.options.renew({
              fence: currentFence,
              nowMs: this.nowMs(),
              leaseTtlMs: this.leaseTtlMs,
            });
            if (renewed.type === "renewed") {
              currentFence = renewed.fence;
            } else {
              this.leaseLostTotal += 1;
              abort.abort("lease_lost");
            }
          } catch (error) {
            this.options.onError?.(error, claim);
          } finally {
            renewing = null;
            if (!heartbeatStopped && !abort.signal.aborted) {
              scheduleHeartbeat();
            }
          }
        })();
      }, heartbeatIntervalMs);
    };

    const stopHeartbeat = async () => {
      heartbeatStopped = true;
      if (heartbeatTimer !== null) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (renewing !== null) {
        await renewing;
      }
    };

    scheduleHeartbeat();
    try {
      await this.options.execute(claim, {
        signal: abort.signal,
        currentFence: () => currentFence,
      });
      await stopHeartbeat();
      this.completedTotal += 1;
    } catch (error) {
      await stopHeartbeat();
      if (!isAbortError(error) && !abort.signal.aborted) {
        this.failedTotal += 1;
        this.options.onError?.(error, claim);
      }
    }
  }

  private async waitForWakeOrTimeout(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.pendingWake) return;
    let cancelWake!: () => void;
    const wakePromise = new Promise<void>((resolve) => {
      cancelWake = resolve;
      this.wakeResolver = resolve;
    });
    const delayAbort = new AbortController();
    const onSignalAbort = () => delayAbort.abort(signal.reason);
    signal.addEventListener("abort", onSignalAbort, { once: true });
    try {
      await Promise.race([
        wakePromise,
        abortableDelay(ms, delayAbort.signal).catch(() => undefined),
      ]);
    } finally {
      delayAbort.abort();
      signal.removeEventListener("abort", onSignalAbort);
      if (this.wakeResolver === cancelWake) this.wakeResolver = null;
    }
  }
}

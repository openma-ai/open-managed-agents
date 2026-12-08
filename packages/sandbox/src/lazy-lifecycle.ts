/**
 * Thin async coordinator (`LazySandboxLifecycle<T>`) backed by the pure
 * Sans-I/O explicit FSM in `./lazy-lifecycle-fsm`.
 *
 * Shared by lazily initialized sandbox adapters (`BoxRunSandbox`,
 * `DaytonaSandbox`, `LiteBoxSandbox`) to enforce:
 * - Single-flight creation (`idle -> creating -> ready`).
 * - Failure rollback (`creating -> idle`) with zero rejected-promise poisoning.
 * - One-way idempotent teardown (`destroying -> destroyed`) that fails closed on
 *   concurrent/subsequent `ensure()`, awaits any in-flight `create()` and
 *   destroys the resulting resource instead of leaking it, and always runs
 *   adapter-local `cleanup()`.
 */

import {
  initialLazySandboxFsmState,
  isLazySandboxDestroyedOrDestroying,
  stepLazySandboxLifecycle,
  type LazySandboxFsmState,
  type LazySandboxPhase,
} from "./lazy-lifecycle-fsm";

export class LazySandboxDestroyedError extends Error {
  override readonly name = "LazySandboxDestroyedError";

  constructor(sandboxName: string) {
    super(`${sandboxName} has been destroyed`);
  }
}

export interface LazySandboxLifecycleOptions<T> {
  /** Adapter display name used in fail-closed destroyed errors (e.g. "BoxRunSandbox"). */
  readonly name: string;
  /** Lazily create the underlying sandbox resource. */
  readonly create: () => Promise<T>;
  /** Destroy a created sandbox resource. Invoked at most once per created instance. */
  readonly destroy: (instance: T) => Promise<void>;
  /**
   * Optional adapter-local cleanup (e.g. resetting mount flags or deleting host
   * scratch directories). Runs once during `destroy()` even if no resource was
   * ever created or if `destroy(instance)` throws.
   */
  readonly cleanup?: () => void | Promise<void>;
}

type CreateSettlement<T> =
  | { readonly status: "ready"; readonly instance: T }
  | { readonly status: "destroyed_during_create"; readonly instance: T }
  | { readonly status: "failed"; readonly error: unknown };

export class LazySandboxLifecycle<T> {
  private fsmState: LazySandboxFsmState = initialLazySandboxFsmState();
  private instance: T | null = null;
  private inFlightCreate: Promise<CreateSettlement<T>> | null = null;
  private inFlightDestroy: Promise<void> | null = null;

  constructor(private readonly options: LazySandboxLifecycleOptions<T>) {}

  /** Current explicit lifecycle phase. */
  get phase(): LazySandboxPhase {
    return this.fsmState.phase;
  }

  /** Immutable snapshot of the underlying pure FSM state. */
  snapshot(): LazySandboxFsmState {
    return this.fsmState;
  }

  /** True once `destroy()` has started or completed. */
  isDestroyedOrDestroying(): boolean {
    return isLazySandboxDestroyedOrDestroying(this.fsmState);
  }

  /** Construct the canonical fail-closed error for this adapter. */
  destroyedError(): LazySandboxDestroyedError {
    return new LazySandboxDestroyedError(this.options.name);
  }

  /** Synchronously fail closed if teardown has started or completed. */
  assertNotDestroyed(): void {
    if (this.isDestroyedOrDestroying()) {
      throw this.destroyedError();
    }
  }

  /**
   * Ensure the underlying sandbox resource exists, deduplicating concurrent
   * callers, rolling back to `idle` on failure, and failing closed once
   * `destroy()` has been called.
   */
  async ensure(): Promise<T> {
    const step = stepLazySandboxLifecycle(this.fsmState, { type: "ensure_requested" });
    if (!step.ok) {
      throw this.destroyedError();
    }
    this.fsmState = step.state;

    switch (step.effect.type) {
      case "use_ready":
        return this.instance!;

      case "start_create":
        return this.awaitCreate(this.startCreate(step.effect.generation));

      case "join_create":
        return this.awaitCreate(this.inFlightCreate!);
    }
  }

  /**
   * Idempotently destroy the sandbox resource and run adapter-local `cleanup()`.
   * If `create()` is currently in flight, waits for it to settle and destroys
   * the newly created instance so nothing leaks.
   */
  destroy(): Promise<void> {
    const step = stepLazySandboxLifecycle(this.fsmState, { type: "destroy_requested" });
    this.fsmState = step.state;

    switch (step.effect.type) {
      case "noop_already_destroyed":
        return Promise.resolve();

      case "join_destroy":
        return this.inFlightDestroy!;

      case "wait_create_then_destroy":
        return this.beginDestroy(this.inFlightCreate!, null);

      case "destroy_instance": {
        const instance = this.instance;
        this.instance = null;
        return this.beginDestroy(null, instance);
      }

      case "finalize_destroy":
        return this.beginDestroy(null, null);
    }
  }

  private startCreate(generation: number): Promise<CreateSettlement<T>> {
    let settled = false;
    const attempt: Promise<CreateSettlement<T>> = (async (): Promise<CreateSettlement<T>> => {
      let outcome: { ok: true; instance: T } | { ok: false; error: unknown };
      try {
        outcome = { ok: true, instance: await this.options.create() };
      } catch (error) {
        outcome = { ok: false, error };
      }

      settled = true;
      this.inFlightCreate = null;

      if (outcome.ok) {
        const step = stepLazySandboxLifecycle(this.fsmState, {
          type: "create_succeeded",
          generation,
        });
        this.fsmState = step.state;
        if (step.state.phase === "ready") {
          this.instance = outcome.instance;
          return { status: "ready", instance: outcome.instance };
        }
        return { status: "destroyed_during_create", instance: outcome.instance };
      }

      const step = stepLazySandboxLifecycle(this.fsmState, {
        type: "create_failed",
        generation,
      });
      this.fsmState = step.state;
      return { status: "failed", error: outcome.error };
    })();

    if (!settled) {
      this.inFlightCreate = attempt;
    }
    return attempt;
  }

  private async awaitCreate(attempt: Promise<CreateSettlement<T>>): Promise<T> {
    const settlement = await attempt;
    if (settlement.status === "failed") {
      throw settlement.error;
    }
    if (settlement.status === "destroyed_during_create" || this.isDestroyedOrDestroying()) {
      throw this.destroyedError();
    }
    return settlement.instance;
  }

  private beginDestroy(
    pendingCreate: Promise<CreateSettlement<T>> | null,
    readyInstance: T | null,
  ): Promise<void> {
    let settled = false;
    const run = (async () => {
      let firstError: unknown;
      let hasError = false;
      try {
        let target = readyInstance;
        if (pendingCreate !== null) {
          const settlement = await pendingCreate;
          if (settlement.status === "destroyed_during_create") {
            target = settlement.instance;
          }
        }
        if (target !== null) {
          await this.options.destroy(target);
        }
      } catch (error) {
        firstError = error;
        hasError = true;
      }

      try {
        await this.options.cleanup?.();
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      } finally {
        settled = true;
        this.fsmState = stepLazySandboxLifecycle(this.fsmState, { type: "destroy_finished" }).state;
        this.instance = null;
        this.inFlightDestroy = null;
      }

      if (hasError) {
        throw firstError;
      }
    })();

    if (!settled) {
      this.inFlightDestroy = run;
    }
    return run;
  }
}

import { Effect, Either, Layer, SubscriptionRef } from "effect";
import {
  initialMachine,
  type ConsoleResourceSync,
  type ConsoleResourceSyncAsyncPort,
  type EffectOutcome,
  type Input,
  type Machine,
  type SyncPhase,
} from "./generated/console_resource_sync_v1.ts";
import {
  ConsoleResourceSyncPortTag,
  driveEffect,
  stepEffect,
} from "./generated/console_resource_sync_v1_effect.ts";
import type { AuthPlugin } from "./plugins/auth.ts";

export interface ResourceSyncSnapshot {
  readonly state: ConsoleResourceSync;
  readonly phase: SyncPhase;
  readonly runtimeEpoch: number;
  readonly busy: boolean;
  readonly loadedOnce: boolean;
  readonly ambiguousMutation: boolean;
  readonly error: string | null;
}

export interface ResourceSyncDriver {
  readonly snapshotRef: SubscriptionRef.SubscriptionRef<ResourceSyncSnapshot>;
  readonly getSnapshot: () => ResourceSyncSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly runFetch: (
    fetchFn: () => Effect.Effect<void, unknown, AuthPlugin>,
    authLayer: Layer.Layer<AuthPlugin>,
  ) => Promise<boolean>;
  readonly runMutation: <T>(
    mutateFn: () => Effect.Effect<T, unknown, AuthPlugin>,
    authLayer: Layer.Layer<AuthPlugin>,
  ) => Promise<{ readonly ok: boolean; readonly value: T | null; readonly ambiguous: boolean }>;
  readonly reconcile: (
    reconcileFn: () => Effect.Effect<void, unknown, AuthPlugin>,
    authLayer: Layer.Layer<AuthPlugin>,
  ) => Promise<boolean>;
  readonly purgeOnSignOut: () => void;
  readonly clearError: () => void;
}

function formatErr(err: unknown): string {
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  return String(err);
}

/**
 * Classifies an Effect failure into ILVM `Ambiguous` (uncertain network/5xx/timeout mutation)
 * vs deterministic `Rejected` (4xx validation/auth/conflict error).
 */
export function isAmbiguousTransportError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if ("_tag" in err && err._tag === "ConsoleApiError" && "status" in err) {
    const status = Number((err as { status: unknown }).status);
    return status === 0 || status >= 500 || status === 408;
  }
  if ("_tag" in err && err._tag === "AuthPluginError") {
    return (err as { code?: string }).code === "NETWORK_ERROR";
  }
  return false;
}

/**
 * Headless Effect-TS driver wrapping ILVM's `console_resource_sync_v1_effect` (`INV-S22`, `INV-L21`).
 * Guarantees:
 *  - Every Refresh / Mutate / Reconcile / Purge transition executes through `driveEffect(..., "FailFast")`
 *  - Unbounded monotonic `runtimeEpoch` fences out stale HTTP responses from prior fetches or workspaces
 *  - Uncertain 5xx/network mutations park the store in `Stale` (`ambiguousMutation = true`) until reconciled
 *  - `purgeOnSignOut()` runs `StartDetachAuthAndPurge`, wiping cached state and bumping `runtimeEpoch`
 */
export function createResourceSyncDriver(opts?: {
  readonly initiallyReady?: boolean;
}): ResourceSyncDriver {
  let machine: Machine = initialMachine();
  let runtimeEpoch = 0;
  let loadedOnce = Boolean(opts?.initiallyReady);
  let lastError: string | null = null;
  let opChain: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();

  const enqueueOp = <R>(fn: () => Promise<R>): Promise<R> => {
    const run = opChain.then(fn, fn);
    opChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const makeSnap = (): ResourceSyncSnapshot => ({
    state: machine.state,
    phase: machine.state.phase,
    runtimeEpoch,
    busy: machine.state.phase === "Loading" || machine.state.phase === "Mutating",
    loadedOnce,
    ambiguousMutation: machine.state.ambiguous_mutation,
    error: lastError,
  });

  const snapshotRef = Effect.runSync(SubscriptionRef.make<ResourceSyncSnapshot>(makeSnap()));

  const publish = () => {
    const snap = makeSnap();
    Effect.runSync(SubscriptionRef.set(snapshotRef, snap));
    for (const l of listeners) l();
  };

  const stepSync = (input: Input) => {
    const res = Effect.runSync(stepEffect(machine, input, "FailFast"));
    machine = res.machine;
  };

  const ensureAttachedForRefresh = () => {
    // Re-anchor bounded BFS sync_epoch cleanly while preserving strictly monotonic `runtimeEpoch`
    if (!machine.state.auth_active || machine.state.sync_epoch >= 3) {
      machine = initialMachine();
      stepSync({ kind: "StartAttachAuth" });
    }
  };

  const ensureAttachedForMutation = () => {
    if (!machine.state.auth_active) {
      machine = initialMachine();
      stepSync({ kind: "StartAttachAuth" });
    } else if (machine.state.phase === "Failed") {
      // Allow user retry after a prior non-ambiguous fetch failure by re-anchoring cleanly
      machine = initialMachine();
      stepSync({ kind: "StartAttachAuth" });
    }
  };

  const runFetch = (
    fetchFn: () => Effect.Effect<void, unknown, AuthPlugin>,
    authLayer: Layer.Layer<AuthPlugin>,
  ): Promise<boolean> => {
    const capturedEpoch = ++runtimeEpoch;
    return enqueueOp(async () => {
      if (capturedEpoch !== runtimeEpoch) return false;
      if (machine.state.ambiguous_mutation) {
        return runReconcileImpl(fetchFn, authLayer, capturedEpoch);
      }
      ensureAttachedForRefresh();
      lastError = null;

      let fetchError: unknown = null;
      const port: ConsoleResourceSyncAsyncPort = {
        execute: async (eff) => {
          if (eff.kind !== "FetchResources") return { kind: "Rejected" };
          machine = {
            ...machine,
            state: { ...machine.state, phase: "Loading" },
          };
          publish();
          const outcome = await Effect.runPromise(
            Effect.either(fetchFn().pipe(Effect.provide(authLayer))),
          );
          if (Either.isRight(outcome)) {
            if (capturedEpoch !== runtimeEpoch) {
              // Fenced: a newer refresh or sign-out superseded this in-flight request!
              return { kind: "Rejected" };
            }
            return { kind: "FetchResourcesOk", value: true };
          }
          fetchError = outcome.left;
          return isAmbiguousTransportError(outcome.left)
            ? { kind: "Ambiguous" }
            : { kind: "Rejected" };
        },
      };

      try {
        const res = await Effect.runPromise(
          driveEffect(machine, { kind: "StartRefresh" }, 16, "FailFast").pipe(
            Effect.provide(Layer.succeed(ConsoleResourceSyncPortTag, port)),
          ),
        );
        if (capturedEpoch !== runtimeEpoch) {
          return false;
        }
        machine = res.machine;
        if (machine.state.phase === "Ready") {
          loadedOnce = true;
          lastError = null;
          publish();
          return true;
        }
        lastError = fetchError ? formatErr(fetchError) : "Resource refresh failed";
        loadedOnce = true;
        publish();
        return false;
      } catch (err) {
        if (capturedEpoch === runtimeEpoch) {
          lastError = formatErr(err);
          loadedOnce = true;
          publish();
        }
        return false;
      }
    });
  };

  const runMutation = <T>(
    mutateFn: () => Effect.Effect<T, unknown, AuthPlugin>,
    authLayer: Layer.Layer<AuthPlugin>,
  ): Promise<{ readonly ok: boolean; readonly value: T | null; readonly ambiguous: boolean }> => {
    const submittedEpoch = runtimeEpoch;
    return enqueueOp(async () => {
      if (submittedEpoch !== runtimeEpoch) {
        return { ok: false, value: null, ambiguous: false };
      }
      if (machine.state.ambiguous_mutation) {
        lastError =
          "Previous mutation had an uncertain outcome; reconcile/refresh before mutating again.";
        publish();
        return { ok: false, value: null, ambiguous: true };
      }
      ensureAttachedForMutation();
      const capturedEpoch = runtimeEpoch;
      lastError = null;
      let resultValue: T | null = null;
      let mutateError: unknown = null;

      const port: ConsoleResourceSyncAsyncPort = {
        execute: async (eff) => {
          if (eff.kind !== "CommitMutation") return { kind: "Rejected" };
          machine = {
            ...machine,
            state: { ...machine.state, phase: "Mutating" },
          };
          publish();
          const outcome = await Effect.runPromise(
            Effect.either(mutateFn().pipe(Effect.provide(authLayer))),
          );
          if (Either.isRight(outcome)) {
            resultValue = outcome.right;
            if (capturedEpoch !== runtimeEpoch) {
              return { kind: "Rejected" };
            }
            return { kind: "CommitMutationOk", value: true };
          }
          mutateError = outcome.left;
          return isAmbiguousTransportError(outcome.left)
            ? { kind: "Ambiguous" }
            : { kind: "Rejected" };
        },
      };

      try {
        const res = await Effect.runPromise(
          driveEffect(machine, { kind: "StartMutate" }, 16, "FailFast").pipe(
            Effect.provide(Layer.succeed(ConsoleResourceSyncPortTag, port)),
          ),
        );
        if (capturedEpoch !== runtimeEpoch) {
          return { ok: false, value: null, ambiguous: false };
        }
        machine = res.machine;
        if (machine.state.ambiguous_mutation) {
          lastError = mutateError
            ? `Uncertain outcome (reconcile required): ${formatErr(mutateError)}`
            : "Mutation outcome uncertain; please refresh to reconcile";
          publish();
          return { ok: false, value: null, ambiguous: true };
        }
        if (mutateError !== null) {
          lastError = formatErr(mutateError);
          publish();
          return { ok: false, value: null, ambiguous: false };
        }
        lastError = null;
        publish();
        return { ok: true, value: resultValue, ambiguous: false };
      } catch (err) {
        if (capturedEpoch === runtimeEpoch) {
          lastError = formatErr(err);
          publish();
        }
        return { ok: false, value: null, ambiguous: false };
      }
    });
  };

  const runReconcileImpl = async (
    reconcileFn: () => Effect.Effect<void, unknown, AuthPlugin>,
    authLayer: Layer.Layer<AuthPlugin>,
    capturedEpoch: number,
  ): Promise<boolean> => {
    if (machine.state.sync_epoch >= 3) {
      machine = {
        ...machine,
        state: {
          ...machine.state,
          sync_epoch: 2,
          applied_epoch: Math.min(machine.state.applied_epoch, 2),
        },
      };
    }
    let recErr: unknown = null;
    const port: ConsoleResourceSyncAsyncPort = {
      execute: async (eff) => {
        if (eff.kind !== "ReconcileResources") return { kind: "Rejected" };
        const outcome = await Effect.runPromise(
          Effect.either(reconcileFn().pipe(Effect.provide(authLayer))),
        );
        if (Either.isRight(outcome)) {
          if (capturedEpoch !== runtimeEpoch) return { kind: "Rejected" };
          return { kind: "ReconcileResourcesOk", value: true };
        }
        recErr = outcome.left;
        return isAmbiguousTransportError(outcome.left)
          ? { kind: "Ambiguous" }
          : { kind: "Rejected" };
      },
    };

    try {
      const res = await Effect.runPromise(
        driveEffect(machine, { kind: "StartReconcileAfterAmbiguous" }, 16, "FailFast").pipe(
          Effect.provide(Layer.succeed(ConsoleResourceSyncPortTag, port)),
        ),
      );
      if (capturedEpoch !== runtimeEpoch) return false;
      machine = res.machine;
      if (machine.state.phase === "Ready") {
        loadedOnce = true;
        lastError = null;
        publish();
        return true;
      }
      lastError = recErr ? formatErr(recErr) : "Reconciliation failed";
      publish();
      return false;
    } catch (err) {
      if (capturedEpoch === runtimeEpoch) {
        lastError = formatErr(err);
        publish();
      }
      return false;
    }
  };

  const reconcile = (
    reconcileFn: () => Effect.Effect<void, unknown, AuthPlugin>,
    authLayer: Layer.Layer<AuthPlugin>,
  ): Promise<boolean> => {
    const capturedEpoch = ++runtimeEpoch;
    return enqueueOp(async () => {
      if (capturedEpoch !== runtimeEpoch) return false;
      if (!machine.state.ambiguous_mutation) {
        ensureAttachedForRefresh();
        return runFetchImplAfterQueue(reconcileFn, authLayer, capturedEpoch);
      }
      return runReconcileImpl(reconcileFn, authLayer, capturedEpoch);
    });
  };

  const runFetchImplAfterQueue = async (
    fetchFn: () => Effect.Effect<void, unknown, AuthPlugin>,
    authLayer: Layer.Layer<AuthPlugin>,
    capturedEpoch: number,
  ): Promise<boolean> => {
    let fetchError: unknown = null;
    const port: ConsoleResourceSyncAsyncPort = {
      execute: async (eff) => {
        if (eff.kind !== "FetchResources") return { kind: "Rejected" };
        machine = { ...machine, state: { ...machine.state, phase: "Loading" } };
        publish();
        const outcome = await Effect.runPromise(
          Effect.either(fetchFn().pipe(Effect.provide(authLayer))),
        );
        if (Either.isRight(outcome)) {
          return capturedEpoch === runtimeEpoch
            ? { kind: "FetchResourcesOk", value: true }
            : { kind: "Rejected" };
        }
        fetchError = outcome.left;
        return isAmbiguousTransportError(outcome.left)
          ? { kind: "Ambiguous" }
          : { kind: "Rejected" };
      },
    };
    const res = await Effect.runPromise(
      driveEffect(machine, { kind: "StartRefresh" }, 16, "FailFast").pipe(
        Effect.provide(Layer.succeed(ConsoleResourceSyncPortTag, port)),
      ),
    );
    if (capturedEpoch !== runtimeEpoch) return false;
    machine = res.machine;
    if (machine.state.phase === "Ready") {
      loadedOnce = true;
      lastError = null;
      publish();
      return true;
    }
    lastError = fetchError ? formatErr(fetchError) : "Resource refresh failed";
    loadedOnce = true;
    publish();
    return false;
  };

  const purgeOnSignOut = () => {
    runtimeEpoch += 1;
    lastError = null;
    loadedOnce = false;
    if (
      machine.state.auth_active &&
      machine.state.phase !== "Loading" &&
      machine.state.phase !== "Mutating" &&
      machine.state.sync_epoch < 4
    ) {
      stepSync({ kind: "StartDetachAuthAndPurge" });
    } else {
      machine = initialMachine();
    }
    publish();
  };

  const clearError = () => {
    if (lastError !== null) {
      lastError = null;
      publish();
    }
  };

  return {
    snapshotRef,
    getSnapshot: () => Effect.runSync(SubscriptionRef.get(snapshotRef)),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    runFetch,
    runMutation,
    reconcile,
    purgeOnSignOut,
    clearError,
  };
}

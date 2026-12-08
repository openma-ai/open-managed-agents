import type { HarnessCatalog, HarnessDescriptor } from "@open-managed-agents/api-types";
import type { HarnessDisposeReason, HarnessInterface } from "./interface";
import {
  initialHarnessLeaseFsmState,
  stepHarnessLease,
  type HarnessLeaseFsmState,
  type HarnessLeaseInput,
  type HarnessLeaseStepResult,
} from "./harness-lease-fsm";

export type { HarnessCatalog, HarnessDescriptor, HarnessExecutionPlacement } from "@open-managed-agents/api-types";
export type { HarnessLeaseFsmState } from "./harness-lease-fsm";
export type HarnessFactory = () => HarnessInterface;

export interface HarnessLeaseOptions {
  /** Custom harness factory; defaults to the process harness registry `resolveHarness`. */
  readonly create?: (name?: string) => HarnessInterface | Promise<HarnessInterface>;
}

export class HarnessLeaseDisposedError extends Error {
  override readonly name = "HarnessLeaseDisposedError";
  readonly key: string;

  constructor(key: string) {
    super(`HarnessLease has been disposed; cannot resolve harness for key "${key}"`);
    this.key = key;
  }
}

export class HarnessLeaseSupersededError extends Error {
  override readonly name = "HarnessLeaseSupersededError";
  readonly key: string;

  constructor(key: string) {
    super(`HarnessLease resolve for key "${key}" was superseded by a newer request`);
    this.key = key;
  }
}

// Process/isolate-scoped, shared by discovery and the existing session resolvers.
// Deployments needing distinct registrations must use distinct processes.
const registry = new Map<string, { descriptor: HarnessDescriptor; factory: HarnessFactory }>();
let defaultId: string | null = null;

/** Code-only registration: never imports a module or accepts remote source code.
 * Duplicate ids fail, even for the same factory. Core initialization separately
 * skips existing ids so it cannot replace deployment registrations. */
export function registerHarness(name: string, factory: HarnessFactory): void;
export function registerHarness(descriptor: HarnessDescriptor, factory: HarnessFactory): void;
export function registerHarness(input: string | HarnessDescriptor, factory: HarnessFactory): void {
  const descriptor: HarnessDescriptor = typeof input === "string"
    ? { id: input, label: input, description: "", execution: { placement: "unknown" }, capabilities: { runtime_binding: null }, requirements: [] }
    : input;
  if (typeof descriptor.id !== "string" || !descriptor.id.trim() || descriptor.id !== descriptor.id.trim()) {
    throw new Error("Harness id must be a non-empty string without surrounding whitespace");
  }
  if (registry.has(descriptor.id)) {
    throw new Error(`Harness already registered: "${descriptor.id}"`);
  }
  if (typeof factory !== "function" || typeof descriptor.label !== "string" || typeof descriptor.description !== "string" ||
    !["host", "sandbox", "runtime", "unknown"].includes(descriptor.execution?.placement) ||
    (descriptor.capabilities?.runtime_binding !== null && typeof descriptor.capabilities?.runtime_binding !== "boolean") ||
    !Array.isArray(descriptor.requirements) ||
    !descriptor.requirements.every((path) => typeof path === "string" && /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*(\|[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*)*$/.test(path))) {
    throw new Error(`Invalid harness descriptor or factory: "${descriptor.id}"`);
  }
  registry.set(descriptor.id, { descriptor: publicDescriptor(descriptor), factory });
  // Preserve the original registerHarness("default", factory) entrypoint.
  if (descriptor.id === "default") defaultId = "default";
}

function registered(id: string) {
  const entry = registry.get(id);
  if (!entry) {
    throw new Error(`Unknown harness: "${id}". Registered: ${[...registry.keys()].join(", ")}`);
  }
  return entry;
}

/** Deployment startup configuration; affects subsequent resolutions, not active leases. */
export function setDefaultHarness(id: string): void {
  if (id === "default") throw new Error('"default" is an alias; select a registered implementation id');
  registered(id);
  defaultId = id;
}

export function resolveHarness(name?: string): HarnessInterface {
  const key = name || "default";
  return registered(key === "default" ? defaultId ?? key : key).factory();
}

// Explicit allowlist at both registration and response boundaries. Do not spread
// registration objects: callers may carry private factory configuration on them.
function publicDescriptor(value: HarnessDescriptor): HarnessDescriptor {
  return {
    id: value.id, label: value.label, description: value.description,
    execution: { placement: value.execution.placement },
    capabilities: { runtime_binding: value.capabilities.runtime_binding },
    requirements: [...value.requirements],
  };
}

/** Live snapshot; does not instantiate a harness or expose factory configuration. */
export function getHarnessCatalog(): HarnessCatalog {
  return {
    object: "list",
    data: [...registry.values()]
      .filter(({ descriptor }) => descriptor.id !== "default" || defaultId === "default")
      .map(({ descriptor }) => publicDescriptor(descriptor)),
    default_harness_id: defaultId,
  };
}

/** Session-scoped harness owner. Stateful harnesses (notably ACP) retain one
 * process across turns, while agent version/harness changes dispose the old
 * instance before activating the replacement. Backed by an explicit
 * monotonic-generation FSM (`harness-lease-fsm.ts`) so racing `dispose()` or
 * concurrent `resolve()` calls can never install a zombie harness. */
export class HarnessLease {
  readonly #create: (name?: string) => HarnessInterface | Promise<HarnessInterface>;
  #state: HarnessLeaseFsmState = initialHarnessLeaseFsmState();
  #activeHarness: HarnessInterface | null = null;
  #inflight: { generation: number; key: string; promise: Promise<HarnessInterface> } | null = null;
  readonly #inFlightDisposals = new Set<Promise<void>>();

  constructor(options?: HarnessLeaseOptions) {
    this.#create = options?.create ?? resolveHarness;
  }

  /** Current immutable FSM snapshot. */
  get state(): HarnessLeaseFsmState {
    return this.#state;
  }

  async resolve(key: string, name?: string): Promise<HarnessInterface> {
    const step = this.#applyFsm({ type: "begin_resolve", key });
    if (!step.ok) {
      throw new HarnessLeaseDisposedError(key);
    }

    const effect = step.effects[0];
    if (!effect) {
      throw new HarnessLeaseDisposedError(key);
    }

    switch (effect.type) {
      case "reuse_active": {
        if (!this.#activeHarness) {
          throw new Error(`HarnessLease missing active harness for key "${key}"`);
        }
        return this.#activeHarness;
      }
      case "join_replacing": {
        if (this.#inflight && this.#inflight.generation === effect.generation) {
          return this.#inflight.promise;
        }
        throw new Error(`HarnessLease missing in-flight promise for key "${key}"`);
      }
      case "start_replace": {
        const prevActive = effect.disposeActive ? this.#activeHarness : null;
        if (effect.disposeActive) {
          this.#activeHarness = null;
        }
        let resolvePromise!: (harness: HarnessInterface) => void;
        let rejectPromise!: (err: unknown) => void;
        const promise = new Promise<HarnessInterface>((resolve, reject) => {
          resolvePromise = resolve;
          rejectPromise = reject;
        });
        this.#inflight = { generation: effect.generation, key, promise };
        void this.#runReplace(
          effect.generation,
          key,
          name,
          prevActive,
          effect.disposeReason ?? "replace",
        ).then(resolvePromise, rejectPromise);
        return promise;
      }
      default:
        throw new Error(`HarnessLease unexpected begin_resolve effect "${effect.type}"`);
    }
  }

  async dispose(reason: HarnessDisposeReason = "destroy"): Promise<void> {
    const step = this.#applyFsm({ type: "begin_dispose", reason });
    const disposeActiveEffect = step.effects.find((effect) => effect.type === "dispose_active");
    const active = disposeActiveEffect ? this.#activeHarness : null;
    if (disposeActiveEffect) {
      this.#activeHarness = null;
    }
    if (this.#state.phase !== "replacing") {
      this.#inflight = null;
    }

    let activeError: unknown;
    let hasActiveError = false;
    if (active && disposeActiveEffect) {
      try {
        await this.#disposeHarnessInstance(active, disposeActiveEffect.reason);
      } catch (err) {
        activeError = err;
        hasActiveError = true;
      }
    }

    if (this.#inFlightDisposals.size > 0) {
      await this.#drainDisposals();
    }

    if (hasActiveError) {
      throw activeError;
    }
  }

  #applyFsm(input: HarnessLeaseInput): HarnessLeaseStepResult {
    const result = stepHarnessLease(this.#state, input);
    this.#state = result.state;
    return result;
  }

  #trackDisposal(promise: Promise<void>): Promise<void> {
    const settled = promise.then(() => undefined, () => undefined);
    this.#inFlightDisposals.add(settled);
    void settled.finally(() => {
      this.#inFlightDisposals.delete(settled);
    });
    return promise;
  }

  #invokeDispose(harness: HarnessInterface, reason: HarnessDisposeReason): Promise<void> {
    try {
      return Promise.resolve(harness.dispose!(reason));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  async #disposeHarnessInstance(
    harness: HarnessInterface,
    reason: HarnessDisposeReason,
  ): Promise<void> {
    if (!harness.dispose) return;
    await this.#trackDisposal(this.#invokeDispose(harness, reason));
  }

  async #safeDisposeObsolete(
    harness: HarnessInterface,
    reason: "replace" | "destroy",
  ): Promise<void> {
    if (!harness.dispose) return;
    try {
      await this.#disposeHarnessInstance(harness, reason);
    } catch {
      /* best-effort cleanup of obsolete instance; caller still receives lease error */
    }
  }

  async #drainDisposals(): Promise<void> {
    while (this.#inFlightDisposals.size > 0) {
      await Promise.all([...this.#inFlightDisposals]);
    }
  }

  async #runReplace(
    generation: number,
    key: string,
    name: string | undefined,
    prevActive: HarnessInterface | null,
    disposeReason: HarnessDisposeReason,
  ): Promise<HarnessInterface> {
    if (prevActive !== null) {
      try {
        await this.#disposeHarnessInstance(prevActive, disposeReason);
      } catch (err) {
        this.#applyFsm({ type: "resolve_failed", generation });
        if (this.#inflight?.generation === generation) {
          this.#inflight = null;
        }
        throw err;
      }
    }

    if (this.#inFlightDisposals.size > 0) {
      await this.#drainDisposals();
    }

    const readyToCreate = this.#applyFsm({ type: "old_disposed", generation });
    if (!readyToCreate.ok) {
      if (this.#inflight?.generation === generation) {
        this.#inflight = null;
      }
      if (readyToCreate.reason === "disposed") {
        throw new HarnessLeaseDisposedError(key);
      }
      throw new HarnessLeaseSupersededError(key);
    }

    let harness: HarnessInterface;
    try {
      const created = this.#create(name);
      harness = isPromiseLike(created) ? await created : created;
    } catch (err) {
      this.#applyFsm({ type: "resolve_failed", generation });
      if (this.#inflight?.generation === generation) {
        this.#inflight = null;
      }
      throw err;
    }

    const committed = this.#applyFsm({ type: "commit_resolve", generation, key });
    if (this.#inflight?.generation === generation) {
      this.#inflight = null;
    }

    if (committed.ok) {
      this.#activeHarness = harness;
      return harness;
    }

    const obsoleteEffect = committed.effects.find((effect) => effect.type === "dispose_obsolete");
    await this.#safeDisposeObsolete(
      harness,
      obsoleteEffect?.reason ?? (committed.reason === "disposed" ? "destroy" : "replace"),
    );

    if (committed.reason === "disposed") {
      throw new HarnessLeaseDisposedError(key);
    }
    throw new HarnessLeaseSupersededError(key);
  }
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return (
    typeof value === "object"
    && value !== null
    && typeof (value as PromiseLike<T>).then === "function"
  );
}

import {
  workspaceRootOf,
  type ProcessHandle,
  type SandboxPort,
} from "./ports";

/**
 * Shared sandbox readiness / tool-wall barrier (ADR 0014 §2, §6, §9).
 *
 * Wraps a lazily provisioned `SandboxPort` so model turns can run and stream
 * text while provisioning proceeds in the background, while any sandbox-backed
 * operation waits cleanly at one barrier until the sandbox is acquired and
 * prepared.
 *
 * Properties:
 * - Single-flight: concurrent sandbox operations share one `ensureReady()` wait.
 * - No failure poisoning: a rejected `ensureReady()` clears the in-flight wait
 *   so subsequent operations or turns retry cleanly.
 * - Bounded wait: respects an optional turn `signal`, per-call `signal`, and
 *   optional `timeoutMs` (rejecting with {@link SandboxReadinessTimeoutError},
 *   which tool boundaries surface as a model-facing tool error rather than a
 *   turn-level failure).
 * - Non-allocating introspection: reading symbols or non-method metadata checks
 *   `current()` without triggering provisioning.
 */
export class SandboxReadinessTimeoutError extends Error {
  override readonly name = "SandboxReadinessTimeoutError";

  constructor(readonly timeoutMs: number) {
    super(`Sandbox did not become ready within ${timeoutMs}ms`);
  }
}

export interface SandboxReadinessBarrierOptions<T extends SandboxPort = SandboxPort> {
  /** Ensure the backing sandbox is acquired and prepared. */
  ensureReady(signal?: AbortSignal): Promise<T>;
  /**
   * Return the currently prepared sandbox without triggering provisioning,
   * or `undefined` while provisioning has not completed yet.
   */
  current(): T | undefined;
  /** Optional abort signal bounding every readiness wait (e.g. turn abort signal). */
  signal?: AbortSignal;
  /** Optional bounded wait in milliseconds per readiness barrier wait. */
  timeoutMs?: number;
  /** Optional callback invoked once a readiness wait completes with a prepared sandbox. */
  onReady?(sandbox: T): void;
}

export interface SandboxReadinessBarrier<T extends SandboxPort = SandboxPort> {
  /** Proxy `SandboxPort` that gates every sandbox operation behind readiness. */
  readonly sandbox: T;
  /** True once a readiness wait resolved on this barrier. */
  readonly ready: boolean;
  /** Wait explicitly for the sandbox to become ready via the same single-flight barrier. */
  waitUntilReady(signal?: AbortSignal): Promise<T>;
}

function abortReasonError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === "string" && reason.length > 0 ? reason : "Operation aborted");
  error.name = "AbortError";
  return error;
}

function awaitWithBounds<T>(
  operation: Promise<T>,
  signals: ReadonlyArray<AbortSignal | undefined>,
  timeoutMs?: number,
): Promise<T> {
  const activeSignals = signals.filter((s): s is AbortSignal => s !== undefined);
  for (const signal of activeSignals) {
    if (signal.aborted) {
      void operation.catch(() => undefined);
      return Promise.reject(abortReasonError(signal));
    }
  }
  const hasTimeout = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0;
  if (activeSignals.length === 0 && !hasTimeout) {
    return operation;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanups: Array<() => void> = [];
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      for (const cleanup of cleanups) cleanup();
      cb();
    };
    for (const signal of activeSignals) {
      const onAbort = () => {
        finish(() => {
          void operation.catch(() => undefined);
          reject(abortReasonError(signal));
        });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener("abort", onAbort));
    }
    if (hasTimeout) {
      timer = setTimeout(() => {
        finish(() => {
          void operation.catch(() => undefined);
          reject(new SandboxReadinessTimeoutError(timeoutMs));
        });
      }, timeoutMs);
    }
    operation.then(
      (value) => {
        finish(() => {
          for (const signal of activeSignals) {
            if (signal.aborted) {
              reject(abortReasonError(signal));
              return;
            }
          }
          resolve(value);
        });
      },
      (error) => {
        finish(() => reject(error));
      },
    );
  });
}

const GATED_METHODS = new Set<string>([
  "exec",
  "readFile",
  "readFileBytes",
  "writeFile",
  "writeFileBytes",
  "startProcess",
  "setEnvVars",
  "gitCheckout",
  "setOutboundContext",
  "mountMemoryStore",
  "renewActivityTimeout",
  "resolveWorkspaceRoot",
  "egressRelayPort",
  "egressUpstreamProxy",
]);

/**
 * Create a single-flight readiness barrier around a lazily provisioned
 * {@link SandboxPort}. Text-only turns never trigger provisioning; any
 * sandbox-backed operation awaits readiness through one shared barrier.
 */
export function withSandboxReadinessBarrier<T extends SandboxPort = SandboxPort>(
  options: SandboxReadinessBarrierOptions<T>,
): SandboxReadinessBarrier<T> {
  let ready = false;
  let inFlight: Promise<T> | null = null;

  const startOrJoinEnsure = (): Promise<T> => {
    if (inFlight !== null) return inFlight;
    let raw: Promise<T>;
    try {
      raw = Promise.resolve(options.ensureReady(options.signal));
    } catch (error) {
      return Promise.reject(error);
    }
    const attempt = raw
      .then((sandbox) => {
        const wasReady = ready;
        ready = true;
        if (!wasReady) options.onReady?.(sandbox);
        return sandbox;
      })
      .finally(() => {
        if (inFlight === attempt) inFlight = null;
      });
    inFlight = attempt;
    return attempt;
  };

  const waitUntilReady = async (callSignal?: AbortSignal): Promise<T> => {
    if (options.signal?.aborted) throw abortReasonError(options.signal);
    if (callSignal?.aborted) throw abortReasonError(callSignal);
    if (ready) {
      const live = options.current();
      if (live !== undefined) return live;
      ready = false;
    }
    return awaitWithBounds(startOrJoinEnsure(), [options.signal, callSignal], options.timeoutMs);
  };

  const gated: Record<string, (...args: unknown[]) => Promise<unknown>> = {
    exec: async (...args: unknown[]): Promise<string> => {
      const sandbox = await waitUntilReady();
      return sandbox.exec(...(args as Parameters<SandboxPort["exec"]>));
    },
    readFile: async (...args: unknown[]): Promise<string> => {
      const sandbox = await waitUntilReady();
      return sandbox.readFile(...(args as Parameters<SandboxPort["readFile"]>));
    },
    readFileBytes: async (...args: unknown[]): Promise<Uint8Array> => {
      const sandbox = await waitUntilReady();
      if (typeof sandbox.readFileBytes !== "function") {
        throw new Error("The sandbox cannot read binary files");
      }
      return sandbox.readFileBytes(...(args as Parameters<NonNullable<SandboxPort["readFileBytes"]>>));
    },
    writeFile: async (...args: unknown[]): Promise<string> => {
      const sandbox = await waitUntilReady();
      return sandbox.writeFile(...(args as Parameters<SandboxPort["writeFile"]>));
    },
    writeFileBytes: async (...args: unknown[]): Promise<string> => {
      const sandbox = await waitUntilReady();
      if (typeof sandbox.writeFileBytes !== "function") {
        throw new Error("The sandbox cannot write binary files");
      }
      return sandbox.writeFileBytes(...(args as Parameters<NonNullable<SandboxPort["writeFileBytes"]>>));
    },
    startProcess: async (...args: unknown[]): Promise<ProcessHandle | null> => {
      const sandbox = await waitUntilReady();
      return sandbox.startProcess
        ? sandbox.startProcess(...(args as Parameters<NonNullable<SandboxPort["startProcess"]>>))
        : null;
    },
    setEnvVars: async (...args: unknown[]): Promise<void> => {
      const sandbox = await waitUntilReady();
      await sandbox.setEnvVars?.(...(args as Parameters<NonNullable<SandboxPort["setEnvVars"]>>));
    },
    gitCheckout: async (...args: unknown[]): Promise<unknown> => {
      const sandbox = await waitUntilReady();
      if (typeof sandbox.gitCheckout !== "function") {
        throw new Error("The sandbox has no native git checkout");
      }
      return sandbox.gitCheckout(...(args as Parameters<NonNullable<SandboxPort["gitCheckout"]>>));
    },
    setOutboundContext: async (...args: unknown[]): Promise<void> => {
      const sandbox = await waitUntilReady();
      await sandbox.setOutboundContext?.(...(args as Parameters<NonNullable<SandboxPort["setOutboundContext"]>>));
    },
    mountMemoryStore: async (...args: unknown[]): Promise<void> => {
      const sandbox = await waitUntilReady();
      if (typeof sandbox.mountMemoryStore !== "function") {
        throw new Error("The sandbox does not support native memory store mounts");
      }
      await sandbox.mountMemoryStore(...(args as Parameters<NonNullable<SandboxPort["mountMemoryStore"]>>));
    },
    renewActivityTimeout: async (): Promise<void> => {
      const sandbox = await waitUntilReady();
      await sandbox.renewActivityTimeout?.();
    },
    resolveWorkspaceRoot: async (): Promise<string> => {
      const sandbox = await waitUntilReady();
      return workspaceRootOf(sandbox);
    },
    egressRelayPort: async (): Promise<number> => {
      const sandbox = await waitUntilReady();
      if (typeof sandbox.egressRelayPort !== "function") {
        throw new Error("The sandbox does not expose an egress relay port");
      }
      return sandbox.egressRelayPort();
    },
    egressUpstreamProxy: async (): Promise<string | undefined> => {
      const sandbox = await waitUntilReady();
      return sandbox.egressUpstreamProxy?.();
    },
  };

  const sandbox = new Proxy({} as T, {
    get(_target, prop) {
      if (prop === "then") return undefined;
      if (typeof prop === "string" && GATED_METHODS.has(prop)) {
        return gated[prop];
      }
      if (prop === "registerCommandSecrets") {
        return (commandPrefix: string, secrets: Record<string, string>) => {
          options.current()?.registerCommandSecrets?.(commandPrefix, secrets);
        };
      }
      const live = options.current();
      if (live === undefined) return undefined;
      const value = Reflect.get(live, prop, live);
      return typeof value === "function" ? value.bind(live) : value;
    },
    has(_target, prop) {
      if (typeof prop === "string" && GATED_METHODS.has(prop)) {
        return true;
      }
      const live = options.current();
      return live !== undefined && Reflect.has(live, prop);
    },
  });

  return {
    sandbox,
    get ready() {
      return ready;
    },
    waitUntilReady,
  };
}

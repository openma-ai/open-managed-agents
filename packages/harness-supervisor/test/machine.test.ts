import { describe, expect, it, vi } from "vitest";

import { createHarnessSupervisor } from "../src/index";

const start = {
  type: "start" as const,
  scope: {
    workspaceId: "workspace_1",
    environmentId: "environment_1",
    sessionId: "session_1",
    workId: "work_1",
  },
  harness: { id: "pi", version: "1" },
  workspacePath: "/workspace" as const,
  outputPath: "/mnt/session/outputs" as const,
};

describe("in-sandbox harness supervisor", () => {
  it("blocks a harness checkpoint until the outer Runtime Host commits it", async () => {
    let checkpoint!: () => Promise<void>;
    const events: unknown[] = [];
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 10_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async (input) => {
          checkpoint = () => input.checkpoint({
            sessionId: start.scope.sessionId,
            turnId: "turn_1",
          });
          return {
            completed: new Promise<{ exitCode: number }>(() => {}),
            drain: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
          };
        }),
      })),
      emit: async (event) => events.push(event),
    });

    await supervisor.dispatch(start);
    let settled = false;
    const pending = checkpoint().then(() => { settled = true; });
    await vi.waitFor(() => expect(events).toContainEqual({
      type: "checkpoint",
      checkpointId: "checkpoint_1",
      sessionId: start.scope.sessionId,
      turnId: "turn_1",
    }));
    expect(settled).toBe(false);
    await supervisor.dispatch({
      type: "checkpoint.commit",
      checkpointId: "checkpoint_1",
    });
    await pending;
    expect(settled).toBe(true);
    await supervisor.close();
  });

  it("defers a host checkpoint request to a harness safe point and coalesces overlap", async () => {
    let checkpoint!: () => Promise<void>;
    const events: unknown[] = [];
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 60_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async (input) => {
          checkpoint = () => input.checkpoint({ sessionId: start.scope.sessionId });
          return {
            completed: new Promise<{ exitCode: number }>(() => {}),
            drain: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
          };
        }),
      })),
      emit: async (event) => { events.push(event); },
    });
    await supervisor.dispatch(start);
    await supervisor.dispatch({ type: "checkpoint.request", requestId: "periodic_1" });
    expect(events).toEqual([{ type: "ready", protocol: "openma-harness-supervisor-v1" }]);
    await expect(supervisor.dispatch({
      type: "checkpoint.request", requestId: "periodic_2",
    })).rejects.toThrow("pending checkpoint request");
    const atSafePoint = checkpoint();
    await vi.waitFor(() => expect(events).toContainEqual({
      type: "checkpoint", checkpointId: "checkpoint_1",
      sessionId: start.scope.sessionId, requestId: "periodic_1",
    }));
    await supervisor.dispatch({ type: "checkpoint.commit", checkpointId: "checkpoint_1" });
    await atSafePoint;
    expect(events).toContainEqual({ type: "checkpoint.committed", requestId: "periodic_1" });
    await supervisor.dispatch({ type: "checkpoint.request", requestId: "periodic_2" });
    const next = checkpoint();
    await vi.waitFor(() => expect(events).toContainEqual({
      type: "checkpoint", checkpointId: "checkpoint_2",
      sessionId: start.scope.sessionId, requestId: "periodic_2",
    }));
    await supervisor.dispatch({ type: "checkpoint.reject", checkpointId: "checkpoint_2", message: "lost" });
    await expect(next).rejects.toThrow("lost");
    await supervisor.close();
  });

  it("rejects a pending harness checkpoint when the outer Runtime Host loses its fence", async () => {
    let checkpoint!: () => Promise<void>;
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 10_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async (input) => {
          checkpoint = () => input.checkpoint({ sessionId: start.scope.sessionId });
          return {
            completed: new Promise<{ exitCode: number }>(() => {}),
            drain: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
          };
        }),
      })),
      emit: vi.fn(async () => {}),
    });
    await supervisor.dispatch(start);
    const pending = checkpoint();
    await Promise.resolve();
    await supervisor.dispatch({
      type: "checkpoint.reject",
      checkpointId: "checkpoint_1",
      message: "resource fence lost",
    });
    await expect(pending).rejects.toThrow("resource fence lost");
    await expect(supervisor.dispatch({
      type: "checkpoint.commit",
      checkpointId: "checkpoint_1",
    })).rejects.toThrow("Unknown harness checkpoint");
    await expect(supervisor.dispatch({
      type: "checkpoint.reject",
      checkpointId: "checkpoint_1",
      message: "too late",
    })).rejects.toThrow("Unknown harness checkpoint");
    await supervisor.close();
  });

  it("rejects overlapping checkpoints and clears a failed checkpoint emission", async () => {
    let checkpoint!: (turnId?: string) => Promise<void>;
    const emit = vi.fn(async (event: { type: string }) => {
      if (event.type === "checkpoint" && emit.mock.calls.length > 2) {
        throw new Error("checkpoint transport failed");
      }
    });
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 10_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async (input) => {
          checkpoint = (turnId) => input.checkpoint({
            sessionId: start.scope.sessionId,
            ...(turnId === undefined ? {} : { turnId }),
          });
          return {
            completed: new Promise<{ exitCode: number }>(() => {}),
            drain: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
          };
        }),
      })),
      emit,
    });

    await supervisor.dispatch(start);
    const first = checkpoint();
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: "checkpoint",
      checkpointId: "checkpoint_1",
    })));
    await expect(checkpoint("overlap")).rejects.toThrow("already has a pending checkpoint");
    await supervisor.dispatch({ type: "checkpoint.commit", checkpointId: "checkpoint_1" });
    await first;
    await expect(checkpoint("transport-failure")).rejects.toThrow(
      "checkpoint transport failed",
    );
    await supervisor.close();
  });

  it("owns ready, heartbeat, completion and drain around a pluggable harness", async () => {
    let complete!: (value: { exitCode: number }) => void;
    const completed = new Promise<{ exitCode: number }>((resolve) => {
      complete = resolve;
    });
    let wake!: () => void;
    const run = {
      completed,
      drain: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    const events: unknown[] = [];
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 10_000,
      scheduler: {
        sleep: (_milliseconds, signal) =>
          new Promise<void>((resolve, reject) => {
            wake = resolve;
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      },
      resolveHarness: vi.fn(async (harness) =>
        harness.id === "pi" && harness.version === "1"
          ? { start: vi.fn(async () => run) }
          : null
      ),
      emit: async (event) => events.push(event),
    });

    await supervisor.dispatch(start);
    expect(events).toEqual([
      { type: "ready", protocol: "openma-harness-supervisor-v1" },
    ]);
    wake();
    await vi.waitFor(() => expect(events).toContainEqual({ type: "heartbeat", sequence: 1 }));
    complete({ exitCode: 0 });
    await supervisor.waitForCompletion();
    await supervisor.dispatch({ type: "drain" });

    expect(events).toEqual([
      { type: "ready", protocol: "openma-harness-supervisor-v1" },
      { type: "heartbeat", sequence: 1 },
      { type: "completed", exitCode: 0 },
      { type: "drained" },
    ]);
    expect(run.drain).toHaveBeenCalledOnce();
    expect(run.stop).not.toHaveBeenCalled();
  });

  it("aborts the harness on stop and rejects invalid transitions", async () => {
    const run = {
      completed: new Promise<{ exitCode: number }>(() => {}),
      drain: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    const events: unknown[] = [];
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 10_000,
      resolveHarness: vi.fn(async () => ({ start: vi.fn(async () => run) })),
      emit: async (event) => events.push(event),
    });

    await expect(supervisor.dispatch({ type: "drain" })).rejects.toThrow(/before start/i);
    await supervisor.dispatch(start);
    await expect(supervisor.dispatch(start)).rejects.toThrow(/already started/i);
    await supervisor.dispatch({ type: "stop", reason: "aborted" });

    expect(run.stop).toHaveBeenCalledWith("aborted");
    await expect(supervisor.dispatch({ type: "drain" })).rejects.toThrow(/stopped/i);
  });

  it("surfaces resolver and harness failures as protocol error events", async () => {
    const missingEvents: unknown[] = [];
    const missing = createHarnessSupervisor({
      heartbeatIntervalMs: 10_000,
      resolveHarness: vi.fn(async () => null),
      emit: async (event) => missingEvents.push(event),
    });
    await expect(missing.dispatch(start)).rejects.toThrow(/not registered/i);
    expect(missingEvents).toEqual([
      { type: "error", message: "Harness pi@1 is not registered" },
    ]);

    const failedEvents: unknown[] = [];
    const failed = createHarnessSupervisor({
      heartbeatIntervalMs: 10_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => ({
          completed: Promise.reject(new Error("pi crashed")),
          drain: vi.fn(),
          stop: vi.fn(),
        })),
      })),
      emit: async (event) => failedEvents.push(event),
    });
    await failed.dispatch(start);
    await expect(failed.waitForCompletion()).rejects.toThrow(/pi crashed/i);
    expect(failedEvents).toContainEqual({ type: "error", message: "pi crashed" });
  });

  it("validates configuration and commands before starting a harness", async () => {
    const options = {
      resolveHarness: vi.fn(async () => null),
      emit: vi.fn(async () => {}),
    };
    expect(() => createHarnessSupervisor({ ...options, heartbeatIntervalMs: 0 })).toThrow(
      /positive integer/i,
    );
    expect(() =>
      createHarnessSupervisor({ ...options, heartbeatIntervalMs: 1.5 }),
    ).toThrow(/positive integer/i);

    const supervisor = createHarnessSupervisor({
      ...options,
      heartbeatIntervalMs: 1_000,
    });
    await expect(supervisor.waitForCompletion()).rejects.toThrow(/before start/i);
    await expect(
      supervisor.dispatch({ type: "stop", reason: "failed" }),
    ).rejects.toThrow(/before start/i);
    await supervisor.close();
  });

  it("normalizes resolver/start/exit/drain failures into ordered error events", async () => {
    const resolverEvents: unknown[] = [];
    const resolverFailure = createHarnessSupervisor({
      heartbeatIntervalMs: 1_000,
      resolveHarness: vi.fn(async () => {
        throw "registry unavailable";
      }),
      emit: async (event) => resolverEvents.push(event),
    });
    await expect(resolverFailure.dispatch(start)).rejects.toThrow(/registry unavailable/i);
    expect(resolverEvents).toEqual([
      { type: "error", message: "registry unavailable" },
    ]);

    const startEvents: unknown[] = [];
    const startFailure = createHarnessSupervisor({
      heartbeatIntervalMs: 1_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => {
          throw new Error("boot failed");
        }),
      })),
      emit: async (event) => startEvents.push(event),
    });
    await expect(startFailure.dispatch(start)).rejects.toThrow(/boot failed/i);
    expect(startEvents).toEqual([{ type: "error", message: "boot failed" }]);

    const exitEvents: unknown[] = [];
    const invalidExit = createHarnessSupervisor({
      heartbeatIntervalMs: 1_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => ({
          completed: Promise.resolve({ exitCode: Number.NaN }),
          drain: vi.fn(),
          stop: vi.fn(),
        })),
      })),
      emit: async (event) => exitEvents.push(event),
    });
    await invalidExit.dispatch(start);
    await expect(invalidExit.waitForCompletion()).rejects.toThrow(/invalid exit code/i);
    await expect(invalidExit.dispatch({ type: "drain" })).rejects.toThrow(/failed/i);
    expect(exitEvents).toContainEqual({
      type: "error",
      message: "Harness returned an invalid exit code",
    });

    const drainEvents: unknown[] = [];
    const drainFailure = createHarnessSupervisor({
      heartbeatIntervalMs: 1_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => ({
          completed: Promise.resolve({ exitCode: 0 }),
          drain: vi.fn(async () => {
            throw new Error("flush failed");
          }),
          stop: vi.fn(),
        })),
      })),
      emit: async (event) => drainEvents.push(event),
    });
    await drainFailure.dispatch(start);
    await drainFailure.waitForCompletion();
    await expect(drainFailure.dispatch({ type: "drain" })).rejects.toThrow(/flush failed/i);
    expect(drainEvents).toContainEqual({ type: "error", message: "flush failed" });
  });

  it("stops a running harness on close and makes stop idempotent", async () => {
    let complete!: (value: { exitCode: number }) => void;
    const run = {
      completed: new Promise<{ exitCode: number }>((resolve) => {
        complete = resolve;
      }),
      drain: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };
    const emit = vi.fn(async () => {});
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 10_000,
      resolveHarness: vi.fn(async () => ({ start: vi.fn(async () => run) })),
      emit,
    });
    await supervisor.dispatch(start);
    await supervisor.close();
    await supervisor.dispatch({ type: "stop", reason: "failed" });
    complete({ exitCode: 0 });
    await Promise.resolve();
    expect(run.stop).toHaveBeenCalledOnce();
    expect(run.stop).toHaveBeenCalledWith("aborted");
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      type: "ready",
      protocol: "openma-harness-supervisor-v1",
    });
  });

  it("serializes event writes when completion races a heartbeat", async () => {
    let complete!: (value: { exitCode: number }) => void;
    let wake!: () => void;
    const completed = new Promise<{ exitCode: number }>((resolve) => {
      complete = resolve;
    });
    const emitted: string[] = [];
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 10_000,
      scheduler: {
        sleep: (_milliseconds, signal) =>
          new Promise<void>((resolve, reject) => {
            wake = resolve;
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      },
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => ({
          completed,
          drain: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        })),
      })),
      emit: async (event) => {
        await Promise.resolve();
        emitted.push(event.type);
      },
    });
    await supervisor.dispatch(start);
    wake();
    complete({ exitCode: 0 });
    await supervisor.waitForCompletion();
    expect(emitted).toEqual(["ready", "heartbeat", "completed"]);
    await supervisor.dispatch({ type: "drain" });
    await supervisor.dispatch({ type: "drain" });
    expect(emitted).toEqual(["ready", "heartbeat", "completed", "drained"]);
  });

  it("uses the default clock for periodic heartbeats and cancels its timer", async () => {
    vi.useFakeTimers();
    try {
      const emit = vi.fn(async () => {});
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 50,
        resolveHarness: vi.fn(async () => ({
          start: vi.fn(async () => ({
            completed: new Promise<{ exitCode: number }>(() => {}),
            drain: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
          })),
        })),
        emit,
      });
      await supervisor.dispatch(start);
      await vi.advanceTimersByTimeAsync(50);
      expect(emit).toHaveBeenCalledWith({ type: "heartbeat", sequence: 1 });
      await supervisor.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("contains a rejected heartbeat during both explicit stop and close", async () => {
    const makeSupervisor = () => {
      const sleep = vi.fn(async () => { throw new Error("heartbeat scheduler failed"); });
      const run = {
        completed: new Promise<{ exitCode: number }>(() => {}),
        drain: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      };
      return {
        sleep,
        supervisor: createHarnessSupervisor({
          heartbeatIntervalMs: 1_000,
          scheduler: { sleep },
          resolveHarness: vi.fn(async () => ({ start: vi.fn(async () => run) })),
          emit: vi.fn(async () => {}),
        }),
      };
    };

    const stopped = makeSupervisor();
    await stopped.supervisor.dispatch(start);
    await vi.waitFor(() => expect(stopped.sleep).toHaveBeenCalledOnce());
    await stopped.supervisor.dispatch({ type: "stop", reason: "failed" });

    const closed = makeSupervisor();
    await closed.supervisor.dispatch(start);
    await vi.waitFor(() => expect(closed.sleep).toHaveBeenCalledOnce());
    await closed.supervisor.close();
  });

  it("contains an already rejected heartbeat when closing a completed harness", async () => {
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 1_000,
      scheduler: {
        sleep: async () => { throw new Error("heartbeat stopped"); },
      },
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => ({
          completed: Promise.resolve({ exitCode: 0 }),
          drain: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        })),
      })),
      emit: vi.fn(async () => {}),
    });

    await supervisor.dispatch(start);
    await supervisor.waitForCompletion();
    await expect(supervisor.close()).resolves.toBeUndefined();
  });

  it("does not emit a heartbeat if stop wins while the scheduler wakes", async () => {
    const events: unknown[] = [];
    let supervisor!: ReturnType<typeof createHarnessSupervisor>;
    supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 1_000,
      scheduler: {
        sleep: async () => {
          queueMicrotask(() => {
            void supervisor.dispatch({ type: "stop", reason: "aborted" });
          });
        },
      },
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => ({
          completed: new Promise<{ exitCode: number }>(() => {}),
          drain: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        })),
      })),
      emit: async (event) => events.push(event),
    });

    await supervisor.dispatch(start);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events).toEqual([{ type: "ready", protocol: "openma-harness-supervisor-v1" }]);
  });

  it("ignores a harness rejection that arrives after an explicit stop", async () => {
    let rejectCompletion!: (error: Error) => void;
    const completed = new Promise<{ exitCode: number }>((_resolve, reject) => {
      rejectCompletion = reject;
    });
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 1_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => ({
          completed,
          drain: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        })),
      })),
      emit: vi.fn(async () => {}),
    });

    await supervisor.dispatch(start);
    await supervisor.dispatch({ type: "stop", reason: "aborted" });
    rejectCompletion(new Error("late process rejection"));
    await expect(supervisor.waitForCompletion()).resolves.toBeUndefined();
  });

  it("serializes and contains a failing event sink", async () => {
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 1_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => ({
          completed: new Promise<{ exitCode: number }>(() => {}),
          drain: vi.fn(async () => {}),
          stop: vi.fn(async () => {}),
        })),
      })),
      emit: vi.fn(async () => { throw new Error("event sink failed"); }),
    });

    await expect(supervisor.dispatch(start)).rejects.toThrow("event sink failed");
  });

  it("2A: stop() racing drain() during completion never resurrects state to drained", async () => {
    // Subcase 1: run.stop() resolves run.completed while drain() is waiting on completion.
    {
      let complete!: (value: { exitCode: number }) => void;
      const run = {
        completed: new Promise<{ exitCode: number }>((resolve) => {
          complete = resolve;
        }),
        drain: vi.fn(async () => {}),
        stop: vi.fn(async () => {
          complete({ exitCode: 0 });
        }),
      };
      const events: unknown[] = [];
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({ start: vi.fn(async () => run) })),
        emit: async (event) => {
          events.push(event);
        },
      });

      await supervisor.dispatch(start);
      const pendingDrain = supervisor.dispatch({ type: "drain" });
      await supervisor.dispatch({ type: "stop", reason: "aborted" });

      await expect(pendingDrain).rejects.toThrow(/stopped/i);
      expect(run.drain).not.toHaveBeenCalled();
      expect(events).toEqual([
        { type: "ready", protocol: "openma-harness-supervisor-v1" },
      ]);
      await expect(supervisor.dispatch({ type: "drain" })).rejects.toThrow(
        /stopped/i,
      );
    }

    // Subcase 2: run.completed never settles even after run.stop() — waiting drain() must still reject cleanly.
    {
      const run = {
        completed: new Promise<{ exitCode: number }>(() => {}),
        drain: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      };
      const events: unknown[] = [];
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({ start: vi.fn(async () => run) })),
        emit: async (event) => {
          events.push(event);
        },
      });

      await supervisor.dispatch(start);
      const pendingDrain = supervisor.dispatch({ type: "drain" });
      await supervisor.dispatch({ type: "stop", reason: "aborted" });

      await expect(pendingDrain).rejects.toThrow(/stopped/i);
      expect(run.drain).not.toHaveBeenCalled();
      expect(events).toEqual([
        { type: "ready", protocol: "openma-harness-supervisor-v1" },
      ]);
    }
  });

  it("2A: stop() racing an in-flight run.drain() prevents drained or error resurrection", async () => {
    // Subcase 1: run.drain() resolves after stop() starts.
    {
      let finishDrain!: () => void;
      const run = {
        completed: Promise.resolve({ exitCode: 0 }),
        drain: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finishDrain = resolve;
            }),
        ),
        stop: vi.fn(async () => {}),
      };
      const events: unknown[] = [];
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({ start: vi.fn(async () => run) })),
        emit: async (event) => {
          events.push(event);
        },
      });

      await supervisor.dispatch(start);
      await supervisor.waitForCompletion();
      const pendingDrain = supervisor.dispatch({ type: "drain" });
      const pendingSecondDrain = supervisor.dispatch({ type: "drain" });
      await vi.waitFor(() => expect(run.drain).toHaveBeenCalledOnce());

      await supervisor.dispatch({ type: "stop", reason: "aborted" });
      finishDrain();

      await expect(pendingDrain).rejects.toThrow(/stopped/i);
      await expect(pendingSecondDrain).rejects.toThrow(/stopped/i);
      expect(events).toEqual([
        { type: "ready", protocol: "openma-harness-supervisor-v1" },
        { type: "completed", exitCode: 0 },
      ]);
      await expect(supervisor.dispatch({ type: "drain" })).rejects.toThrow(
        /stopped/i,
      );
    }

    // Subcase 2: run.drain() rejects after stop() starts — must stay stopped without emitting error.
    {
      let rejectDrain!: (error: Error) => void;
      const run = {
        completed: Promise.resolve({ exitCode: 0 }),
        drain: vi.fn(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectDrain = reject;
            }),
        ),
        stop: vi.fn(async () => {}),
      };
      const events: unknown[] = [];
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({ start: vi.fn(async () => run) })),
        emit: async (event) => {
          events.push(event);
        },
      });

      await supervisor.dispatch(start);
      await supervisor.waitForCompletion();
      const pendingDrain = supervisor.dispatch({ type: "drain" });
      await vi.waitFor(() => expect(run.drain).toHaveBeenCalledOnce());

      await supervisor.dispatch({ type: "stop", reason: "failed" });
      rejectDrain(new Error("drain interrupted"));

      await expect(pendingDrain).rejects.toThrow(/stopped/i);
      expect(events).toEqual([
        { type: "ready", protocol: "openma-harness-supervisor-v1" },
        { type: "completed", exitCode: 0 },
      ]);
      await expect(supervisor.dispatch({ type: "drain" })).rejects.toThrow(
        /stopped/i,
      );
    }
  });

  it("coalesces concurrent drain() calls into a single run.drain() and drained event", async () => {
    let finishDrain!: () => void;
    const run = {
      completed: Promise.resolve({ exitCode: 0 }),
      drain: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishDrain = resolve;
          }),
      ),
      stop: vi.fn(async () => {}),
    };
    const events: unknown[] = [];
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 60_000,
      resolveHarness: vi.fn(async () => ({ start: vi.fn(async () => run) })),
      emit: async (event) => {
        events.push(event);
      },
    });

    await supervisor.dispatch(start);
    await supervisor.waitForCompletion();
    const firstDrain = supervisor.dispatch({ type: "drain" });
    const secondDrain = supervisor.dispatch({ type: "drain" });
    await vi.waitFor(() => expect(run.drain).toHaveBeenCalledOnce());
    finishDrain();
    await Promise.all([firstDrain, secondDrain]);

    expect(run.drain).toHaveBeenCalledOnce();
    expect(events).toEqual([
      { type: "ready", protocol: "openma-harness-supervisor-v1" },
      { type: "completed", exitCode: 0 },
      { type: "drained" },
    ]);
  });

  it("2B: run.stop() rejection settles to terminal stopped without torn running state", async () => {
    let signal!: AbortSignal;
    let checkpoint!: () => Promise<void>;
    const stopMock = vi.fn(async () => {
      throw new Error("SIGTERM EPERM");
    });
    const events: unknown[] = [];
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 60_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async (input) => {
          signal = input.signal;
          checkpoint = () =>
            input.checkpoint({ sessionId: start.scope.sessionId });
          return {
            completed: new Promise<{ exitCode: number }>(() => {}),
            drain: vi.fn(async () => {}),
            stop: stopMock,
          };
        }),
      })),
      emit: async (event) => {
        events.push(event);
      },
    });

    await supervisor.dispatch(start);
    await expect(
      supervisor.dispatch({ type: "stop", reason: "aborted" }),
    ).rejects.toThrow("SIGTERM EPERM");
    expect(signal.aborted).toBe(true);

    // Must not remain in running state: checkpoint.request, checkpoint(), and drain() all reject.
    await expect(
      supervisor.dispatch({ type: "checkpoint.request", requestId: "req_after_stop" }),
    ).rejects.toThrow("Harness checkpoint request requires a running harness");
    await expect(checkpoint()).rejects.toThrow(/stopped/i);
    await expect(supervisor.dispatch({ type: "drain" })).rejects.toThrow(
      /stopped/i,
    );

    // Subsequent stop() is an idempotent no-op and does not invoke run.stop() again.
    await expect(
      supervisor.dispatch({ type: "stop", reason: "failed" }),
    ).resolves.toBeUndefined();
    expect(stopMock).toHaveBeenCalledOnce();
    expect(events).toEqual([
      { type: "ready", protocol: "openma-harness-supervisor-v1" },
    ]);
  });

  it("2B: coalesces concurrent double stop() calls without invoking run.stop() twice", async () => {
    let finishStop!: () => void;
    const stopMock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishStop = resolve;
        }),
    );
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 60_000,
      resolveHarness: vi.fn(async () => ({
        start: vi.fn(async () => ({
          completed: new Promise<{ exitCode: number }>(() => {}),
          drain: vi.fn(async () => {}),
          stop: stopMock,
        })),
      })),
      emit: vi.fn(async () => {}),
    });

    await supervisor.dispatch(start);
    const firstStop = supervisor.dispatch({ type: "stop", reason: "aborted" });
    const secondStop = supervisor.dispatch({ type: "stop", reason: "failed" });
    const closeDuringStop = supervisor.close();

    expect(stopMock).toHaveBeenCalledOnce();
    expect(stopMock).toHaveBeenCalledWith("aborted");

    finishStop();
    await Promise.all([firstStop, secondStop, closeDuringStop]);
    expect(stopMock).toHaveBeenCalledOnce();
  });

  it("2C: checkpoint() fails closed during and after stop() and settles in-flight waiters on stop/fail/complete", async () => {
    // During stop() (stopping) and after stop() (stopped): no zombie checkpoint event and no hang.
    {
      let finishStop!: () => void;
      let checkpoint!: () => Promise<void>;
      const events: unknown[] = [];
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({
          start: vi.fn(async (input) => {
            checkpoint = () =>
              input.checkpoint({ sessionId: start.scope.sessionId });
            return {
              completed: new Promise<{ exitCode: number }>(() => {}),
              drain: vi.fn(async () => {}),
              stop: vi.fn(
                () =>
                  new Promise<void>((resolve) => {
                    finishStop = resolve;
                  }),
              ),
            };
          }),
        })),
        emit: async (event) => {
          events.push(event);
        },
      });

      await supervisor.dispatch(start);
      const inFlight = checkpoint();
      await vi.waitFor(() =>
        expect(events).toContainEqual({
          type: "checkpoint",
          checkpointId: "checkpoint_1",
          sessionId: start.scope.sessionId,
        }),
      );

      const stopping = supervisor.dispatch({ type: "stop", reason: "aborted" });
      await expect(inFlight).rejects.toThrow(
        "Harness checkpoint interrupted: aborted",
      );
      await expect(checkpoint()).rejects.toThrow(
        "Cannot checkpoint harness in stopping state",
      );

      finishStop();
      await stopping;

      await expect(checkpoint()).rejects.toThrow(
        "Cannot checkpoint harness in stopped state",
      );
      expect(events).toEqual([
        { type: "ready", protocol: "openma-harness-supervisor-v1" },
        {
          type: "checkpoint",
          checkpointId: "checkpoint_1",
          sessionId: start.scope.sessionId,
        },
      ]);
    }

    // In-flight checkpoint settles cleanly when run completes normally, and late checkpoint() fails closed.
    {
      let complete!: (value: { exitCode: number }) => void;
      let checkpoint!: () => Promise<void>;
      const events: unknown[] = [];
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({
          start: vi.fn(async (input) => {
            checkpoint = () =>
              input.checkpoint({ sessionId: start.scope.sessionId });
            return {
              completed: new Promise<{ exitCode: number }>((resolve) => {
                complete = resolve;
              }),
              drain: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
            };
          }),
        })),
        emit: async (event) => {
          events.push(event);
        },
      });

      await supervisor.dispatch(start);
      const inFlight = checkpoint();
      await vi.waitFor(() =>
        expect(events).toContainEqual(
          expect.objectContaining({ type: "checkpoint", checkpointId: "checkpoint_1" }),
        ),
      );
      complete({ exitCode: 0 });
      await expect(inFlight).rejects.toThrow(
        "Harness checkpoint interrupted: completed",
      );
      await supervisor.waitForCompletion();
      await expect(checkpoint()).rejects.toThrow(
        "Cannot checkpoint harness in completed state",
      );
      // Host checkpoint.request after completion/drain is a clean no-op.
      await expect(
        supervisor.dispatch({ type: "checkpoint.request", requestId: "late_req" }),
      ).resolves.toBeUndefined();
      await supervisor.dispatch({ type: "drain" });
      await expect(
        supervisor.dispatch({ type: "checkpoint.request", requestId: "after_drain" }),
      ).resolves.toBeUndefined();
      await expect(checkpoint()).rejects.toThrow(
        "Cannot checkpoint harness in drained state",
      );
    }

    // In-flight checkpoint settles cleanly when run fails or emits an invalid exit code.
    {
      let rejectRun!: (error: Error) => void;
      let checkpoint!: () => Promise<void>;
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({
          start: vi.fn(async (input) => {
            checkpoint = () =>
              input.checkpoint({ sessionId: start.scope.sessionId });
            return {
              completed: new Promise<{ exitCode: number }>((_resolve, reject) => {
                rejectRun = reject;
              }),
              drain: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
            };
          }),
        })),
        emit: vi.fn(async () => {}),
      });

      await supervisor.dispatch(start);
      const inFlight = checkpoint();
      await Promise.resolve();
      rejectRun(new Error("harness died"));
      await expect(inFlight).rejects.toThrow("harness died");
      await expect(supervisor.waitForCompletion()).rejects.toThrow(
        "harness died",
      );
      await expect(checkpoint()).rejects.toThrow(
        "Cannot checkpoint harness in failed state",
      );
    }

    // stop() interrupting checkpoint() while emit() is still in flight and subsequently rejects.
    {
      let rejectCheckpointEmit!: (error: Error) => void;
      let checkpoint!: () => Promise<void>;
      let emitCall = 0;
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({
          start: vi.fn(async (input) => {
            checkpoint = () =>
              input.checkpoint({ sessionId: start.scope.sessionId });
            return {
              completed: new Promise<{ exitCode: number }>(() => {}),
              drain: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
            };
          }),
        })),
        emit: async (event) => {
          emitCall += 1;
          if (emitCall === 2 && event.type === "checkpoint") {
            await new Promise<void>((_resolve, reject) => {
              rejectCheckpointEmit = reject;
            });
          }
        },
      });

      await supervisor.dispatch(start);
      const pendingCp = checkpoint();
      await vi.waitFor(() => expect(emitCall).toBe(2));
      const stopPromise = supervisor.dispatch({ type: "stop", reason: "aborted" });
      rejectCheckpointEmit(new Error("checkpoint write broken"));
      await expect(pendingCp).rejects.toThrow("checkpoint write broken");
      await stopPromise;
    }
  });

  it("validates empty checkpoint.request id and rejects non-running phases", async () => {
    const supervisor = createHarnessSupervisor({
      heartbeatIntervalMs: 60_000,
      resolveHarness: vi.fn(async () => null),
      emit: vi.fn(async () => {}),
    });

    await expect(
      supervisor.dispatch({ type: "checkpoint.request", requestId: "" }),
    ).rejects.toThrow("Harness checkpoint request requires a non-empty id");
    await expect(
      supervisor.dispatch({ type: "checkpoint.request", requestId: "req_1" }),
    ).rejects.toThrow("Harness checkpoint request requires a running harness");
  });

  it("handles stop() racing startup, late harness start, ready emit races, and terminal stop no-ops", async () => {
    // stop() during harness.start() followed by late run resolution stops the late run (even if its stop() rejects).
    {
      let resolveStart!: (run: {
        completed: Promise<{ exitCode: number }>;
        drain(): Promise<void>;
        stop(reason: "aborted" | "failed"): Promise<void>;
      }) => void;
      const events: unknown[] = [];
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({
          start: vi.fn(
            () =>
              new Promise<{
                completed: Promise<{ exitCode: number }>;
                drain(): Promise<void>;
                stop(reason: "aborted" | "failed"): Promise<void>;
              }>((resolve) => {
                resolveStart = resolve;
              }),
          ),
        })),
        emit: async (event) => {
          events.push(event);
        },
      });

      const starting = supervisor.dispatch(start);
      await expect(supervisor.dispatch(start)).rejects.toThrow(
        /already started/i,
      );
      await supervisor.dispatch({ type: "stop", reason: "aborted" });

      const lateStop = vi.fn(async () => {
        throw new Error("late stop failed");
      });
      resolveStart({
        completed: new Promise<{ exitCode: number }>(() => {}),
        drain: vi.fn(async () => {}),
        stop: lateStop,
      });

      await expect(starting).rejects.toThrow("Harness stopped: aborted");
      expect(lateStop).toHaveBeenCalledWith("aborted");
      expect(events).toEqual([]);
    }

    // stop() while emit({ type: "ready" }) is pending skips starting heartbeat.
    {
      let finishReadyEmit!: () => void;
      const sleep = vi.fn(async () => {});
      const run = {
        completed: new Promise<{ exitCode: number }>(() => {}),
        drain: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      };
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        scheduler: { sleep },
        resolveHarness: vi.fn(async () => ({ start: vi.fn(async () => run) })),
        emit: async () => {
          await new Promise<void>((resolve) => {
            finishReadyEmit = resolve;
          });
        },
      });

      const starting = supervisor.dispatch(start);
      await vi.waitFor(() => expect(finishReadyEmit).toBeTypeOf("function"));
      const stopping = supervisor.dispatch({ type: "stop", reason: "aborted" });
      finishReadyEmit();
      await Promise.all([starting, stopping]);
      expect(sleep).not.toHaveBeenCalled();
      expect(run.stop).toHaveBeenCalledWith("aborted");
    }

    // Single-shot ready emit failure transitions to failed and emits error event.
    {
      const events: unknown[] = [];
      let first = true;
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({
          start: vi.fn(async () => ({
            completed: new Promise<{ exitCode: number }>(() => {}),
            drain: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
          })),
        })),
        emit: async (event) => {
          if (first) {
            first = false;
            throw new Error("ready sink hiccup");
          }
          events.push(event);
        },
      });

      await expect(supervisor.dispatch(start)).rejects.toThrow(
        "ready sink hiccup",
      );
      expect(events).toEqual([
        { type: "error", message: "ready sink hiccup" },
      ]);
      // Terminal failed state treats stop() as an absorbing no-op.
      await expect(
        supervisor.dispatch({ type: "stop", reason: "failed" }),
      ).resolves.toBeUndefined();
      await expect(supervisor.dispatch({ type: "drain" })).rejects.toThrow(
        /failed/i,
      );
    }

    // Event sink failure while emitting completed settles waitForCompletion() with the emit error.
    {
      let complete!: (value: { exitCode: number }) => void;
      const supervisor = createHarnessSupervisor({
        heartbeatIntervalMs: 60_000,
        resolveHarness: vi.fn(async () => ({
          start: vi.fn(async () => ({
            completed: new Promise<{ exitCode: number }>((resolve) => {
              complete = resolve;
            }),
            drain: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
          })),
        })),
        emit: async (event) => {
          if (event.type === "completed") {
            throw new Error("completed sink failed");
          }
        },
      });

      await supervisor.dispatch(start);
      complete({ exitCode: 0 });
      await expect(supervisor.waitForCompletion()).rejects.toThrow(
        "completed sink failed",
      );
    }
  });
});

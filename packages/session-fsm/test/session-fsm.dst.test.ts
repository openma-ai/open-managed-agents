import { describe, expect, it } from "vitest";
import {
  checkSessionProjectionFsmInvariants,
  checkSessionProjectionInvariants,
  initialSessionProjectionFsmState,
  rebuildSessionProjection,
  stepSessionProjection,
  type SessionProjectionEvent,
  type SessionProjectionFsmInput,
} from "../src/session-projection";
import {
  checkSessionTurnInvariants,
  initialSessionTurnState,
  stepSessionTurn,
  type SessionTurnInput,
} from "../src/session-turn";
import {
  checkToolRequestPoolInvariants,
  initialToolRequestPoolState,
  selectPublishableItems,
  stepToolRequestPool,
  toolRequestFenceFromClaim,
  type ToolRequestFenceRecord,
  type ToolRequestPoolInput,
} from "../src/tool-request";
import {
  authorizeEnvironmentWorkBearer,
  authorizeEnvironmentWorkHostClaim,
  checkEnvironmentWorkPoolInvariants,
  initialEnvironmentWorkPoolState,
  stepEnvironmentWorkPool,
  type EnvironmentWorkPoolInput,
} from "../src/environment-work";
import {
  checkSessionSandboxInvariants,
  checkSessionSandboxTransitionInvariants,
  initialSessionSandboxFsmState,
  isSessionSandboxCleanupComplete,
  stepSessionSandbox,
  type SandboxHandleRef,
  type SandboxResumeRef,
  type SandboxSnapshotRef,
  type SessionSandboxFsmState,
  type SessionSandboxInput,
} from "../src/session-sandbox";
import {
  checkSubagentPoolInvariants,
  checkSubagentTransitionInvariants,
  initialSubagentPoolState,
  isSubagentPoolDrainedAndClosed,
  restoreSubagentFromFacts,
  stepSubagentPool,
  type SubagentFactRecord,
  type SubagentPoolInput,
} from "../src/subagent";
import {
  checkEvalTrialInvariants,
  checkEvalTrialScheduleInvariants,
  checkEvalTrialTransitionInvariants,
  initialEvalTrialFsmState,
  isEvalTerminalStatus,
  selectNextEvalTrialSlots,
  stepEvalTrial,
  summarizeEvalRun,
  summarizeEvalTask,
  type EvalTrialFsmState,
  type EvalTrialInput,
} from "../src/eval-trial";

/** Configurable DST Swarm seed count (PR gate defaults to 200; nightly deep gate scales to 2000). */
const DST_SEEDS = Math.max(1, Number.parseInt(process.env.OMA_FVDD_DST_SEEDS ?? "200", 10) || 200);

/** Deterministic Mulberry32 PRNG — zero Math.random dependency for reproducible Swarm DST. */
function makePrng(seed: number) {
  let state = seed >>> 0;
  return {
    nextFloat(): number {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    nextInt(maxExclusive: number): number {
      return Math.floor(this.nextFloat() * maxExclusive);
    },
    pick<T>(items: readonly T[]): T {
      return items[this.nextInt(items.length)]!;
    },
  };
}

describe("Slot 5: Deterministic Simulation Testing (DST Swarm) for Ring-1 FSMs", () => {
  it("preserves INV-S1..S4 & INV-L2 and Event-Log rebuildability across 200 seeds x 60 projection steps", () => {
    const scope = { workspaceId: "ws_dst", sessionId: "sess_dst", threadId: "sthr_primary" };
    const callIds = ["c1", "c2", "c3"] as const;
    const owners = ["runner_1", "runner_2"] as const;

    for (let seed = 1; seed <= DST_SEEDS; seed++) {
      const rng = makePrng(seed * 977 + 13);
      let fsm = initialSessionProjectionFsmState(scope);
      const committedLog: SessionProjectionEvent[] = [];
      let clockMs = 1000;

      for (let step = 0; step < 60; step++) {
        clockMs += rng.nextInt(250);
        const seq = fsm.projection.thread.appliedSeq + 1;
        const callId = rng.pick(callIds);
        const owner = rng.pick(owners);
        const gen = fsm.claim?.generation ?? fsm.claimGeneration;

        const candidates: SessionProjectionFsmInput[] = [
          { type: "event_committed", event: { seq, type: "user.message", processedAtMs: clockMs } },
          { type: "event_committed", event: { seq, id: `out_${seq}`, type: "user.define_outcome", outcome_id: "out_1", defineOutcomeTriggersTurn: rng.nextFloat() < 0.5, processedAtMs: clockMs } },
          { type: "event_committed", event: { seq, type: "session.status_running" } },
          { type: "event_committed", event: { seq, id: callId, type: "agent.tool_use", name: "bash", evaluated_permission: rng.pick(["allow", "ask"] as const) } },
          { type: "event_committed", event: { seq, id: callId, type: "agent.mcp_tool_use", name: "mcp_github", evaluated_permission: rng.pick(["allow", "ask"] as const) } },
          { type: "event_committed", event: { seq, id: callId, type: "agent.custom_tool_use", name: "ask_user" } },
          { type: "event_committed", event: { seq, type: "agent.tool_held", tool_use_id: callId, external_handle: `job_${step}` } },
          { type: "event_committed", event: { seq, type: "user.tool_confirmation", tool_use_id: callId, result: rng.pick(["allow", "deny"] as const), processedAtMs: clockMs } },
          { type: "event_committed", event: { seq, type: "user.tool_result", tool_use_id: callId, processedAtMs: clockMs } },
          { type: "event_committed", event: { seq, type: "agent.tool_result", tool_use_id: callId, processedAtMs: clockMs } },
          { type: "event_committed", event: { seq, type: "agent.mcp_tool_result", mcp_tool_use_id: callId, processedAtMs: clockMs } },
          { type: "event_committed", event: { seq, type: "user.custom_tool_result", custom_tool_use_id: callId, processedAtMs: clockMs } },
          { type: "event_committed", event: { seq, type: "session.warning", source: "tool_outcome_unknown", details: { tool_use_id: callId, retry_request_id: callId, outcome: "dispatched_unknown" } } },
          { type: "event_committed", event: { seq, type: "agent.thread_context_compacted" } },
          { type: "event_committed", event: { seq, type: "session.compaction_requested", processedAtMs: clockMs } },
          { type: "event_committed", event: { seq, type: "span.outcome_evaluation_end", outcome_id: "out_1", result: rng.pick(["needs_revision", "satisfied", "failed"] as const), processedAtMs: clockMs } },
          { type: "event_committed", event: { seq, type: "user.interrupt" } },
          { type: "event_committed", event: { seq, type: "session.status_idle", stop_reason: { type: rng.pick(["end_turn", "requires_action"] as const) } } },
          ...(step > 45 && rng.nextFloat() < 0.25
            ? [{ type: "event_committed" as const, event: { seq, type: "session.status_terminated" } }]
            : []),
          { type: "claim_requested", ownerId: owner, attemptId: `att_${owner}_${step}`, nowMs: clockMs, leaseTtlMs: 300 },
          { type: "lease_renewed", ownerId: owner, attemptId: fsm.claim?.attemptId ?? "stale", generation: gen, nowMs: clockMs, leaseTtlMs: 300 },
          { type: "lease_expired", nowMs: clockMs + rng.nextInt(400) },
          { type: "claim_settled", ownerId: owner, attemptId: fsm.claim?.attemptId ?? "stale", generation: gen, nextReadyKind: rng.pick(["none", "model", "outcome"] as const), nextReadyAtMs: clockMs },
        ];

        const input = rng.pick(candidates);
        const res = stepSessionProjection(fsm, input);
        if (res.ok) {
          fsm = res.state;
          if (input.type === "event_committed") {
            committedLog.push(input.event);
          }
        }
        expect(
          checkSessionProjectionFsmInvariants(fsm),
          `seed=${seed} step=${step} input=${input.type}`,
        ).toEqual([]);
      }

      // Note: claim_settled explicitly mutates readyKind without an event commit until next event folds;
      // verify committedLog replay obeys all projection invariants and equals pure rebuildSessionProjection
      // on non-settled projection fields.
      const rebuilt = rebuildSessionProjection(scope, committedLog);
      expect(checkSessionProjectionInvariants(rebuilt)).toEqual([]);
      expect(fsm.projection.thread.appliedSeq).toBe(rebuilt.thread.appliedSeq);
      expect(fsm.projection.thread.phase).toBe(rebuilt.thread.phase);
      expect(fsm.projection.thread.openWorkerCount).toBe(rebuilt.thread.openWorkerCount);
      expect(fsm.projection.thread.openClientCount).toBe(rebuilt.thread.openClientCount);
      expect([...fsm.projection.openCalls.entries()]).toEqual([...rebuilt.openCalls.entries()]);
    }
  });

  it("preserves INV-S4, INV-S6, INV-L3 across 200 seeds x 60 SessionTurn steps with interrupts, crashes, and stale ops", () => {
    for (let seed = 1; seed <= DST_SEEDS; seed++) {
      const rng = makePrng(seed * 1301 + 7);
      let state = initialSessionTurnState({ outcomeActive: rng.nextFloat() < 0.5, maxOutcomeIterations: 3 });

      for (let step = 0; step < 60; step++) {
        const opId = state.pendingOp?.opId ?? 0;
        const staleOpId = Math.max(0, opId - 1);
        const fg = state.fenceGeneration;
        const staleFg = Math.max(0, fg - 1);

        const inputs: SessionTurnInput[] = [
          { type: "turn_begin", fenceGeneration: fg + 1, outcomeActive: rng.nextFloat() < 0.5 },
          { type: "persist_committed", opId: rng.nextFloat() < 0.15 ? staleOpId : opId, fenceGeneration: fg },
          { type: "preflight_outcome", opId, fenceGeneration: fg, outcome: rng.pick(["ready", "parked_worker", "client_action", "budget_exhausted", "fatal_error"] as const), workerCallCount: 1, clientCallCount: 1 },
          { type: "model_outcome", opId, fenceGeneration: rng.nextFloat() < 0.15 ? staleFg : fg, outcome: rng.pick(["end_turn", "tool_calls", "client_action", "retryable_error", "fatal_error", "session_terminal"] as const), workerCallCount: rng.nextInt(3), clientCallCount: rng.nextInt(3) },
          { type: "tools_dispatched", opId, fenceGeneration: fg, parkedWorkerCount: rng.nextInt(3), clientActionCount: rng.nextInt(3) },
          { type: "tools_resolved", fenceGeneration: fg, remainingWorkerCalls: rng.nextInt(2), remainingClientCalls: rng.nextInt(2) },
          { type: "client_resolved", fenceGeneration: fg, remainingClientCalls: rng.nextInt(2), remainingWorkerCalls: rng.nextInt(2) },
          { type: "outcome_evaluated", opId, fenceGeneration: fg, result: rng.pick(["satisfied", "needs_revision", "failed", "interrupted", "parked_worker"] as const), parkedWorkerCount: 1, clientActionCount: 0 },
          { type: "claim_settled", opId, fenceGeneration: fg },
          { type: "interrupt_requested" },
          { type: "budget_exhausted" },
          { type: "lease_lost", fenceGeneration: fg },
          ...(step > 50 && rng.nextFloat() < 0.2 ? [{ type: "terminate_requested" as const }] : []),
        ];

        const input = rng.pick(inputs);
        const res = stepSessionTurn(state, input);
        if (res.ok) {
          // Verify Persist-Before-Effect: external ops never fire while pendingPersist=true.
          if (res.state.pendingPersist) {
            expect(res.effects.every((e) => e.type === "persist_events")).toBe(true);
          }
          state = res.state;
        }
        expect(checkSessionTurnInvariants(state), `seed=${seed} step=${step} input=${input.type}`).toEqual([]);
      }
    }
  });

  it("preserves INV-S5, INV-S7, INV-L4 across 200 seeds x 60 ToolRequestPool steps", () => {
    const scopes = [
      { workspaceId: "ws_1", sessionId: "sess_a" },
      { workspaceId: "ws_1", sessionId: "sess_b" },
    ] as const;
    const threads = ["sthr_primary", "sthr_child"] as const;
    const workers = ["worker_1", "worker_2"] as const;
    const concurrencies = ["parallel_safe", "resource_serial", "exclusive"] as const;
    const resources = [
      undefined,
      "file:/workspace/a.ts",
      "file:/workspace/b.ts",
      "dir:/workspace",
    ] as const;

    for (let seed = 1; seed <= DST_SEEDS; seed++) {
      const rng = makePrng(seed * 1993 + 29);
      let pool = initialToolRequestPoolState({ maxAttempts: 2, maxSessionConcurrency: 2 });
      const knownFences: ToolRequestFenceRecord[] = [];
      let clockMs = 10_000;

      for (let step = 0; step < 60; step++) {
        clockMs += 10 + rng.nextInt(80);
        const scope = rng.pick(scopes);
        const reqIdx = rng.nextInt(4) + 1;
        const reqId = `req_${scope.sessionId}_${reqIdx}`;
        const existing = pool.requests.get(reqId);
        const currentFence = existing ? toolRequestFenceFromClaim(existing) : null;
        const pickedFence = rng.nextFloat() < 0.7 && currentFence
          ? currentFence
          : knownFences.length > 0
            ? rng.pick(knownFences)
            : {
                requestId: reqId,
                workspaceId: scope.workspaceId,
                sessionId: scope.sessionId,
                attemptId: "stale_att",
                ownerId: "worker_stale",
                generation: 1,
                leaseExpiresAtMs: clockMs + 50,
              };

        const op = rng.nextInt(9);
        let input: ToolRequestPoolInput;
        if (op <= 1) {
          const concurrency = rng.pick(concurrencies);
          const resourceKey = rng.pick(resources);
          input = {
            type: "enqueue",
            id: reqId,
            idempotencyKey: rng.nextFloat() < 0.85 ? `idem_${reqId}` : `idem_alt_${step}`,
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            sessionThreadId: rng.pick(threads),
            toolUseId: `tu_${reqId}`,
            toolName: concurrency === "exclusive" ? "bash" : concurrency === "resource_serial" ? "write" : "read",
            payloadFingerprint: rng.nextFloat() < 0.85 ? `fp_${reqId}` : `fp_diff_${step}`,
            concurrency,
            ...(resourceKey !== undefined ? { resourceKey } : {}),
            createdAtMs: clockMs,
          };
        } else if (op <= 3) {
          input = {
            type: "poll",
            workerId: rng.pick(workers),
            nowMs: clockMs,
            leaseTtlMs: 40,
            limit: 1 + rng.nextInt(3),
            maxSessionConcurrency: 2,
            maxAttempts: 2,
          };
        } else if (op === 4) {
          input = {
            type: "reclaim_expired",
            nowMs: clockMs,
            maxAttempts: 2,
          };
        } else if (op === 5) {
          input = {
            type: "renew",
            fence: pickedFence,
            renewedAtMs: clockMs,
            leaseTtlMs: 40,
          };
        } else if (op === 6) {
          input = {
            type: "complete",
            fence: pickedFence,
            status: rng.nextFloat() < 0.8 ? "succeeded" : "failed",
            isError: rng.nextFloat() < 0.2,
            completedAtMs: clockMs,
          };
        } else if (op === 7) {
          if (rng.nextFloat() < 0.7) {
            input = {
              type: "cancel",
              requestId: reqId,
              cancelledAtMs: clockMs,
              ...(rng.nextFloat() < 0.75 ? { fence: pickedFence } : {}),
            };
          } else {
            input = {
              type: "cancel_session",
              workspaceId: scope.workspaceId,
              sessionId: scope.sessionId,
              ...(rng.nextFloat() < 0.5 ? { sessionThreadId: rng.pick(threads) } : {}),
              cancelledAtMs: clockMs,
            };
          }
        } else {
          const publishable = selectPublishableItems(
            [...pool.requests.values()],
            (r) => r.state === "completed" && r.result !== null && r.result.publishedAtMs === null,
          );
          const targetId = publishable.length > 0 && rng.nextFloat() < 0.85
            ? publishable[0]!.id
            : reqId;
          input = {
            type: "mark_published",
            requestId: targetId,
            publishedAtMs: clockMs,
          };
        }

        const res = stepToolRequestPool(pool, input);
        if (res.ok) {
          for (const effect of res.effects) {
            if (effect.type === "claimed" || effect.type === "renewed") {
              knownFences.push(effect.fence);
            }
          }
          pool = res.state;
        }
        expect(checkToolRequestPoolInvariants(pool), `seed=${seed} step=${step} op=${input.type}`).toEqual([]);
      }
    }
  });

  it("preserves INV-S8 and INV-L5 across 200 seeds x 60 EnvironmentWorkPool steps", () => {
    const envs = ["env_1", "env_2"] as const;
    const workers = ["worker_a", "worker_b"] as const;
    const sessions = ["sess_1", "sess_2", "sess_3"] as const;

    for (let seed = 1; seed <= DST_SEEDS; seed++) {
      const rng = makePrng(seed * 3571 + 41);
      let pool = initialEnvironmentWorkPoolState();
      let clockMs = 20_000;
      let nextId = 1;

      for (let step = 0; step < 60; step++) {
        clockMs += 100 + rng.nextInt(35_000);
        const existingItems = [...pool.items.values()];
        const existing = existingItems.length > 0 ? rng.pick(existingItems) : null;
        const op = rng.nextInt(6);

        let input: EnvironmentWorkPoolInput;
        if (op === 0 || existing === null) {
          input = {
            type: "ensure_session",
            workspaceId: "ws_dst",
            environmentId: rng.pick(envs),
            workId: `work_${seed}_${nextId++}`,
            sessionId: rng.pick(sessions),
            createdAtMs: clockMs,
            heartbeatTtlSeconds: rng.pick([15, 30, 90] as const),
          };
        } else if (op <= 2) {
          input = {
            type: "claim_available",
            workspaceId: "ws_dst",
            environmentId: rng.pick(envs),
            claimedAtMs: clockMs,
            reclaimBeforeMs: clockMs - 5_000,
            workerId: rng.pick(workers),
            heartbeatTtlSeconds: rng.pick([20, 30, 60] as const),
          };
        } else if (op === 3) {
          input = {
            type: "acknowledge",
            workspaceId: existing.workspaceId,
            environmentId: existing.environmentId,
            workId: existing.id,
            nowMs: clockMs,
          };
        } else if (op === 4) {
          input = {
            type: "heartbeat",
            workspaceId: existing.workspaceId,
            environmentId: existing.environmentId,
            workId: existing.id,
            nowMs: clockMs,
            desiredTtlSeconds: rng.pick([20, 45, 90] as const),
            expectedLastHeartbeat: rng.nextFloat() < 0.5 ? existing.latestHeartbeatAtMs : "NO_HEARTBEAT",
          };
        } else {
          input = {
            type: "stop",
            workspaceId: existing.workspaceId,
            environmentId: existing.environmentId,
            workId: existing.id,
            nowMs: clockMs,
            force: rng.nextFloat() < 0.4,
          };
        }

        const res = stepEnvironmentWorkPool(pool, input);
        if (res.ok) {
          pool = res.state;
        }
        expect(checkEnvironmentWorkPoolInvariants(pool), `seed=${seed} step=${step} op=${input.type}`).toEqual([]);

        for (const item of pool.items.values()) {
          if (item.data.type === "session" && item.state === "stopped") {
            expect(authorizeEnvironmentWorkHostClaim(item, {
              sessionId: item.data.id,
              generation: Math.max(1, item.claimGeneration),
              nowMs: clockMs,
              mode: "open",
            })).toBe(false);
            expect(authorizeEnvironmentWorkBearer(item, {
              sessionId: item.data.id,
              generation: Math.max(1, item.claimGeneration),
              tokenMatches: true,
              requestKind: "session_access",
              nowMs: clockMs,
            })).toBe(false);
          }
        }
      }
    }
  });

  it("preserves INV-S9 and INV-L6 across 200 seeds x 60 SessionSandbox steps", () => {
    const handles: readonly SandboxHandleRef[] = [
      { provider: "fake", runtimeId: "r1" },
      { provider: "fake", runtimeId: "r2" },
      { provider: "fake", runtimeId: "r3" },
      { provider: "fake", runtimeId: "r4" },
    ];
    const snapshots: readonly SandboxSnapshotRef[] = [
      { provider: "fake", ref: "s1", kind: "snapshot" },
      { provider: "fake", ref: "s2", kind: "snapshot" },
      { provider: "fake", ref: "s3", kind: "snapshot" },
      { provider: "fake", ref: "s4", kind: "snapshot" },
    ];
    const selfRef: SandboxResumeRef = { provider: "fake", ref: "self", kind: "self" };

    for (let seed = 1; seed <= DST_SEEDS; seed++) {
      const rng = makePrng(seed * 4099 + 71);
      // Half the seeds start with legacy undefined lifecycleRevision, half start with revisioned records.
      let state: SessionSandboxFsmState = seed % 2 === 0
        ? { ...initialSessionSandboxFsmState(), lifecycleRevision: 0 }
        : initialSessionSandboxFsmState();
      let clockMs = 1_000;

      for (let step = 0; step < 60; step++) {
        clockMs += 10 + rng.nextInt(500);
        const op = rng.nextInt(13);
        const h = rng.pick(handles);
        const snap = rng.pick(snapshots);

        let input: SessionSandboxInput;
        switch (op) {
          case 0:
            input = rng.nextFloat() < 0.4
              ? { type: "acquire", handle: h, at: clockMs, preparedFallback: true }
              : { type: "acquire", handle: h, at: clockMs };
            break;
          case 1:
            input = { type: "attach", handle: h, at: clockMs };
            break;
          case 2:
            input = { type: "renew", handle: h, at: clockMs };
            break;
          case 3:
            input = { type: "idlePause", pauseRef: rng.nextFloat() < 0.5 ? selfRef : snap };
            break;
          case 4:
            input = { type: "resume", handle: h, at: clockMs };
            break;
          case 5:
            input = { type: "restoreFromSnapshot", handle: h, at: clockMs, ref: snap };
            break;
          case 6:
            input = { type: "publishSnapshot", ref: snap };
            break;
          case 7:
            input = { type: "lose", retire: rng.nextFloat() < 0.5 };
            break;
          case 8:
            // Delay terminal release until late steps or small probability so lifecycles stay rich.
            input = step < 45 && rng.nextFloat() < 0.85
              ? { type: "renew", handle: h, at: clockMs }
              : { type: "release" };
            break;
          case 9:
            input = { type: "queueDiscard", ref: snap };
            break;
          case 10: {
            const pending = state.pendingDiscards ?? [];
            const refs = pending.length > 0 && rng.nextFloat() < 0.7
              ? [rng.pick(pending)]
              : [snap];
            input = { type: "discarded", refs };
            break;
          }
          case 11:
            input = { type: "retireHandle", handle: h };
            break;
          default: {
            const retired = state.retiredHandles ?? [];
            const target = retired.length > 0 && rng.nextFloat() < 0.8
              ? rng.pick(retired).handle
              : h;
            input = { type: "handleReleased", handle: target };
            break;
          }
        }

        const prev = state;
        const res = stepSessionSandbox(prev, input);
        expect(
          checkSessionSandboxTransitionInvariants(prev, input, res),
          `seed=${seed} step=${step} op=${input.type}`,
        ).toEqual([]);
        if (res.ok) {
          state = res.state;
        }
        expect(checkSessionSandboxInvariants(state), `seed=${seed} step=${step}`).toEqual([]);
      }

      // Convergence tail (INV-L6): every reachable state converges cleanly to released + empty cleanup.
      if (state.phase !== "released") {
        const rel = stepSessionSandbox(state, { type: "release" });
        expect(rel.ok).toBe(true);
        if (rel.ok) {
          expect(checkSessionSandboxTransitionInvariants(state, { type: "release" }, rel)).toEqual([]);
          state = rel.state;
        }
      }
      if ((state.pendingDiscards?.length ?? 0) > 0) {
        const disc = stepSessionSandbox(state, {
          type: "discarded",
          refs: state.pendingDiscards ?? [],
        });
        expect(disc.ok).toBe(true);
        if (disc.ok) {
          state = disc.state;
        }
      }
      for (const entry of state.retiredHandles ?? []) {
        if (!entry.released) {
          const ack = stepSessionSandbox(state, { type: "handleReleased", handle: entry.handle });
          expect(ack.ok).toBe(true);
          if (ack.ok) {
            state = ack.state;
          }
        }
      }
      expect(state.phase).toBe("released");
      expect(isSessionSandboxCleanupComplete(state)).toBe(true);
      expect(checkSessionSandboxInvariants(state)).toEqual([]);
    }
  });

  it("preserves INV-S10 and INV-L7 across 200 seeds x 60 SubagentPool steps", () => {
    const threadIds = ["sthr_1", "sthr_2", "sthr_3", "sthr_4"] as const;

    for (let seed = 1; seed <= DST_SEEDS; seed++) {
      const rng = makePrng(seed * 5231 + 19);
      let pool = initialSubagentPoolState(rng.pick([1, 2, 3] as const));
      const facts: SubagentFactRecord[] = [];
      let nextThread = 1;
      let nextMsg = 1;

      for (let step = 0; step < 60; step++) {
        const op = rng.nextInt(12);
        const existingIds = [...pool.children.keys()];
        const existingId = existingIds.length > 0 ? rng.pick(existingIds) : null;
        const activeIds = existingIds.filter((id) => pool.children.get(id)!.activeTurn);
        const activeId = activeIds.length > 0 ? rng.pick(activeIds) : null;

        let input: SubagentPoolInput;
        if (op === 0 || (existingId === null && op > 2)) {
          input = { type: "create_begin" };
        } else if (op === 1) {
          input = pool.pendingCreates > 0 && rng.nextFloat() < 0.25
            ? { type: "create_abort" }
            : { type: "create_commit", threadId: `sthr_${seed}_${nextThread++}` };
        } else if (op === 2 && existingIds.length < threadIds.length && rng.nextFloat() < 0.25) {
          input = {
            type: "restore",
            threadId: rng.pick(threadIds),
            facts,
          };
        } else if (op <= 4 && existingId !== null) {
          const id = `msg_${seed}_${nextMsg++}`;
          input = { type: "send", threadId: existingId, message: { id, text: `payload_${id}` } };
        } else if (op === 5 && activeId !== null) {
          const head = pool.children.get(activeId)!.pending[0];
          input = head
            ? { type: "turn_message_delivered", threadId: activeId, messageId: head.id }
            : {
                type: "turn_completed",
                threadId: activeId,
                stopReason: "end_turn",
                aborted: false,
                lastAgentMessage: `ans_${step}`,
              };
        } else if (op === 6 && activeId !== null) {
          input = {
            type: "turn_completed",
            threadId: activeId,
            stopReason: rng.nextFloat() < 0.5 ? "end_turn" : "budget_reached",
            aborted: rng.nextFloat() < 0.2,
            lastAgentMessage: `out_${step}`,
          };
        } else if (op === 7 && activeId !== null) {
          input = {
            type: "turn_failed",
            threadId: activeId,
            aborted: rng.nextFloat() < 0.2,
            errorMessage: `err_${step}`,
          };
        } else if (op === 8 && existingId !== null) {
          input = { type: "interrupt", threadId: existingId };
        } else if (op === 9 && existingId !== null) {
          input = step < 48 && rng.nextFloat() < 0.7
            ? { type: "interrupt", threadId: existingId }
            : { type: "close", threadId: existingId };
        } else if (op === 10 && existingId !== null) {
          const withMsg = rng.nextFloat() < 0.5
            ? { id: `msg_${seed}_${nextMsg++}`, text: `resume_${step}` }
            : undefined;
          input = { type: "resume", threadId: existingId, ...(withMsg ? { message: withMsg } : {}) };
        } else {
          input = step >= 55 && rng.nextFloat() < 0.15
            ? { type: "parent_abort" }
            : { type: "create_begin" };
        }

        const prev = pool;
        const res = stepSubagentPool(prev, input);
        expect(
          checkSubagentTransitionInvariants(prev, input, res),
          `seed=${seed} step=${step} op=${input.type}`,
        ).toEqual([]);
        if (res.ok) {
          pool = res.state;
          if (input.type === "send" || (input.type === "resume" && input.message)) {
            const msg = input.type === "send" ? input.message : input.message!;
            facts.push({ type: "message_sent", id: msg.id, toThreadId: input.threadId, text: msg.text });
          } else if (input.type === "turn_message_delivered") {
            facts.push({ type: "message_received", threadId: input.threadId, fromMessageId: input.messageId });
            facts.push({ type: "running", threadId: input.threadId });
          } else if (input.type === "turn_completed" && input.lastAgentMessage !== undefined) {
            facts.push({ type: "agent_message", threadId: input.threadId, text: input.lastAgentMessage });
          }
          for (const effect of res.effects) {
            if (effect.type === "emit_thread_error") {
              facts.push({ type: "error", threadId: effect.threadId });
            } else if (effect.type === "emit_thread_idle") {
              facts.push({ type: "idle", threadId: effect.threadId, interrupted: effect.interrupted });
            } else if (effect.type === "emit_thread_terminated") {
              facts.push({ type: "terminated", threadId: effect.threadId });
            }
          }
        }
        expect(checkSubagentPoolInvariants(pool), `seed=${seed} step=${step}`).toEqual([]);

        // Fact-log replay parity on every child whose pending queue is reflected in committed facts.
        for (const child of pool.children.values()) {
          if (child.threadId.startsWith(`sthr_${seed}_`)) {
            const restored = restoreSubagentFromFacts(child.threadId, facts);
            expect(restored.activeTurn).toBe(false);
            expect(restored.pending.map((m) => m.id)).toEqual(child.pending.map((m) => m.id));
            expect(restored.output).toBe(child.output);
          }
        }
      }

      // Convergence tail (INV-L7): abort creates, finish active turns, and close every child.
      while (pool.pendingCreates > 0) {
        const ab = stepSubagentPool(pool, { type: "create_abort" });
        expect(ab.ok).toBe(true);
        if (ab.ok) pool = ab.state;
      }
      for (const id of [...pool.children.keys()]) {
        if (pool.children.get(id)!.activeTurn) {
          const intRes = stepSubagentPool(pool, { type: "interrupt", threadId: id });
          expect(intRes.ok).toBe(true);
          if (intRes.ok) pool = intRes.state;
          const fin = stepSubagentPool(pool, {
            type: "turn_completed",
            threadId: id,
            stopReason: "end_turn",
            aborted: true,
          });
          expect(fin.ok).toBe(true);
          if (fin.ok) pool = fin.state;
        }
        const cls = stepSubagentPool(pool, { type: "close", threadId: id });
        expect(cls.ok).toBe(true);
        if (cls.ok) pool = cls.state;
      }
      expect(isSubagentPoolDrainedAndClosed(pool)).toBe(true);
      expect(checkSubagentPoolInvariants(pool)).toEqual([]);
    }
  });

  it("preserves INV-S11 and INV-L8 across 200 seeds x 60 EvalTrial + scheduler steps", () => {
    for (let seed = 1; seed <= DST_SEEDS; seed++) {
      const rng = makePrng(seed * 6131 + 37);
      const kind = seed % 2 === 0 ? "messages" : "harbor";
      const limit = rng.pick([1, 2, 4, undefined] as const);
      const tasks = Array.from({ length: 3 }, (_, tIdx) => ({
        trials: Array.from({ length: 2 }, () => initialEvalTrialFsmState({
          kind,
          mode: kind === "harbor" && tIdx % 2 === 1 ? "oracle" : "agent",
          totalMessages: 2,
          maxAttempts: 5,
          maxFinalizeRetries: 3,
        })),
      }));

      let clockMs = 5_000;
      let eventSeq = 1;

      for (let step = 0; step < 60; step++) {
        clockMs += 50 + rng.nextInt(5_000);
        const scheduled = selectNextEvalTrialSlots(tasks, limit);
        expect(checkEvalTrialScheduleInvariants(tasks, limit, scheduled), `seed=${seed} step=${step}`).toEqual([]);

        if (scheduled.length > 0 && rng.nextFloat() < 0.4) {
          const slot = scheduled[0]!;
          const trial = tasks[slot.taskIndex]!.trials[slot.trialIndex]!;
          const startRes = stepEvalTrial(trial, {
            type: "start_provisioning",
            sessionId: `sess_${slot.taskIndex}_${slot.trialIndex}`,
            nowMs: clockMs,
          });
          expect(checkEvalTrialTransitionInvariants(trial, {
            type: "start_provisioning",
            sessionId: `sess_${slot.taskIndex}_${slot.trialIndex}`,
            nowMs: clockMs,
          }, startRes)).toEqual([]);
          if (startRes.ok) tasks[slot.taskIndex]!.trials[slot.trialIndex] = startRes.state;
          continue;
        }

        const taskIdx = rng.nextInt(tasks.length);
        const trialIdx = rng.nextInt(tasks[taskIdx]!.trials.length);
        const curr = tasks[taskIdx]!.trials[trialIdx]!;
        const op = rng.nextInt(9);

        let input: EvalTrialInput;
        switch (op) {
          case 0:
            input = curr.mode === "oracle"
              ? { type: "enter_agent", nowMs: clockMs }
              : { type: "enter_agent", nowMs: clockMs, messageEventId: `ev_${eventSeq++}` };
            break;
          case 1:
            input = { type: "advance_message", messageEventId: `ev_${eventSeq++}` };
            break;
          case 2:
            input = { type: "interrupt_agent", nowMs: clockMs };
            break;
          case 3:
            input = { type: "enter_verifying", nowMs: clockMs, agentTimedOut: rng.nextFloat() < 0.3 };
            break;
          case 4:
            input = { type: "complete", nowMs: clockMs, reward: rng.pick([0, 0.5, 1] as const) };
            break;
          case 5:
            input = { type: "transient_phase_error", nowMs: clockMs, error: `err_${step}` };
            break;
          case 6:
            input = { type: "transient_finalize_error", nowMs: clockMs, error: `kv_${step}` };
            break;
          case 7:
            input = { type: "fail", nowMs: clockMs, error: `fail_${step}` };
            break;
          default:
            input = step < 48 ? { type: "interrupt_agent", nowMs: clockMs } : { type: "cancel", nowMs: clockMs };
            break;
        }

        const res = stepEvalTrial(curr, input);
        expect(
          checkEvalTrialTransitionInvariants(curr, input, res),
          `seed=${seed} step=${step} op=${input.type}`,
        ).toEqual([]);
        if (res.ok) tasks[taskIdx]!.trials[trialIdx] = res.state;
        expect(checkEvalTrialInvariants(tasks[taskIdx]!.trials[trialIdx]!)).toEqual([]);
      }

      // Convergence tail (INV-L8): every non-terminal trial converges cleanly to terminal done.
      const taskSummaries = tasks.map((task) => {
        for (let i = 0; i < task.trials.length; i++) {
          let trial: EvalTrialFsmState = task.trials[i]!;
          if (!isEvalTerminalStatus(trial.status)) {
            const c = stepEvalTrial(trial, { type: "cancel", nowMs: clockMs + 100 });
            expect(c.ok).toBe(true);
            if (c.ok) trial = c.state;
            task.trials[i] = trial;
          }
          expect(isEvalTerminalStatus(trial.status)).toBe(true);
          expect(trial.phase).toBe("done");
          expect(checkEvalTrialInvariants(trial)).toEqual([]);
        }
        return summarizeEvalTask(kind, task.trials);
      });
      const runSummary = summarizeEvalRun(taskSummaries, tasks.length);
      expect(runSummary.completedCount + runSummary.failedCount).toBe(tasks.length);
      expect(runSummary.terminalStatus).not.toBeNull();
    }
  });
});

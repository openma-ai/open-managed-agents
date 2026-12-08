import { describe, expect, it } from "vitest";
import type {
  RuntimeProducedSessionEvent,
  SessionRuntimeProjectionApplicationPort,
} from "@open-managed-agents/managed-agents-application";
import {
  ingestEnvironmentWorkRuntimeEvents,
  type EnvironmentWorkRuntimeIngressClaim,
} from "../src/environment-work-runtime-ingress";

const claim: EnvironmentWorkRuntimeIngressClaim = {
  workspaceId: "workspace_01",
  environmentId: "env_01",
  sessionId: "session_01",
  workId: "work_01",
  generation: 3,
};

const event = {
  id: "event_01",
  type: "session.status_running",
  processed_at: "2026-09-08T02:00:00.000Z",
};

function projection(
  handler: SessionRuntimeProjectionApplicationPort["recordSessionRuntimeEvents"],
): SessionRuntimeProjectionApplicationPort {
  return { recordSessionRuntimeEvents: handler };
}

describe("Environment Work runtime event ingress", () => {
  it("rejects malformed batches and a route/session scope mismatch", async () => {
    const unused = projection(async () => {
      throw new Error("projection must not run");
    });
    const publish = async () => {
      throw new Error("publish must not run");
    };

    await expect(ingestEnvironmentWorkRuntimeEvents({
      claim,
      sessionId: "session_other",
      body: { events: [event] },
      projection: unused,
      publish,
    })).resolves.toEqual({ type: "forbidden" });
    await expect(ingestEnvironmentWorkRuntimeEvents({
      claim,
      sessionId: claim.sessionId,
      body: { events: [] },
      projection: unused,
      publish,
    })).resolves.toMatchObject({ type: "invalid_request" });
    await expect(ingestEnvironmentWorkRuntimeEvents({
      claim,
      sessionId: claim.sessionId,
      body: { events: [{ type: "user.message" }] },
      projection: unused,
      publish,
    })).resolves.toMatchObject({ type: "invalid_request" });
  });

  it("projects canonical events under the server-derived Work fence before publishing", async () => {
    const calls: object[] = [];
    const published: RuntimeProducedSessionEvent[] = [];
    const result = await ingestEnvironmentWorkRuntimeEvents({
      claim,
      sessionId: claim.sessionId,
      body: { events: [event] },
      projection: projection(async (input) => {
        calls.push(input);
        return { type: "recorded", session: {} as never };
      }),
      publish: async (value) => { published.push(value); },
    });

    expect(result).toEqual({ type: "recorded", eventIds: ["event_01"] });
    expect(calls).toEqual([{
      sessionId: "session_01",
      events: [{
        id: "event_01",
        type: "session.status_running",
        processedAt: "2026-09-08T02:00:00.000Z",
      }],
      environmentWorkFence: claim,
    }]);
    expect(published).toEqual([{
      id: "event_01",
      type: "session.status_running",
      processedAt: "2026-09-08T02:00:00.000Z",
    }]);
  });

  it.each([undefined, {inputId: "root", turnId: "turn", expectedDocument: "root-document"}])("retries revision races with root %j without changing event identity or double publishing", async (root) => {
    const calls: object[] = [];
    const published: string[] = [];
    const result = await ingestEnvironmentWorkRuntimeEvents({
      claim,
      sessionId: claim.sessionId,
      body: { events: [event], ...(root ? {root} : {}) },
      projection: projection(async (input) => {
        calls.push(structuredClone(input));
        return calls.length === 1
          ? { type: "version_conflict", message: "race" }
          : { type: "recorded", session: {} as never };
      }),
      publish: async (value) => { published.push(value.id); },
    });

    expect(result.type).toBe("recorded");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(published).toEqual(["event_01"]);
  });

  it("fails closed when the atomic Work fence is lost", async () => {
    let published = false;
    await expect(ingestEnvironmentWorkRuntimeEvents({
      claim,
      sessionId: claim.sessionId,
      body: { events: [event] },
      projection: projection(async () => ({ type: "execution_fence_lost" })),
      publish: async () => { published = true; },
    })).resolves.toEqual({ type: "stale_claim" });
    expect(published).toBe(false);
  });

  it("returns the shared keep-first collision without publishing the replay", async () => {
    let published = false;
    const collision = {
      _tag: "ProjectionEventIdCollision",
      ok: false,
      reason: "collision",
      type: "event_id_collision",
      kept: "first",
      eventIds: ["event_01"],
    } as const;
    await expect(ingestEnvironmentWorkRuntimeEvents({
      claim,
      sessionId: claim.sessionId,
      body: { events: [event] },
      projection: projection(async () => ({ ...collision, eventIds: [...collision.eventIds] })),
      publish: async () => { published = true; },
    })).resolves.toEqual(collision);
    expect(published).toBe(false);
  });

  it("validates compaction coverage events, forwards dialect, and propagates fenced reasons", async () => {
    const validCompaction = {
      id: "comp_01",
      type: "agent.thread_context_compacted",
      session_thread_id: "sthr_primary",
      summary: [{ type: "text", text: "Compacted conversation summary." }],
      original_message_count: 6,
      compacted_message_count: 1,
      pre_tokens: 1200,
      trigger: "auto",
      processed_at: "2026-09-08T02:01:00.000Z",
      coverage: {
        session_thread_id: "sthr_primary",
        from_revision: 1,
        from_index: 0,
        through_revision: 4,
        through_index: 0,
        through_event_id: "evt_4",
        snapshot_revision: 5,
        snapshot_index: 0,
      },
    };

    const calls: object[] = [];
    const ok = await ingestEnvironmentWorkRuntimeEvents({
      claim,
      dialect: "postgres",
      sessionId: claim.sessionId,
      body: { events: [validCompaction] },
      projection: projection(async (input) => {
        calls.push(input);
        return { type: "recorded", session: {} as never };
      }),
      publish: async () => {},
    });
    expect(ok).toEqual({ type: "recorded", eventIds: ["comp_01"] });
    expect(calls[0]).toMatchObject({
      sessionId: "session_01",
      workRootDialect: "postgres",
      events: [
        expect.objectContaining({
          id: "comp_01",
          type: "agent.thread_context_compacted",
          coverage: {
            sessionThreadId: "sthr_primary",
            fromRevision: 1,
            fromIndex: 0,
            throughRevision: 4,
            throughIndex: 0,
            throughEventId: "evt_4",
            snapshotRevision: 5,
            snapshotIndex: 0,
          },
        }),
      ],
    });

    // Propagates specific fence loss reason on stale_claim
    await expect(ingestEnvironmentWorkRuntimeEvents({
      claim,
      sessionId: claim.sessionId,
      body: { events: [validCompaction] },
      projection: projection(async () => ({
        type: "execution_fence_lost",
        reason: "compaction_concurrent_input",
      })),
      publish: async () => { throw new Error("must not publish"); },
    })).resolves.toEqual({ type: "stale_claim", reason: "compaction_concurrent_input" });

    // Rejects empty summary, thread mismatch, out-of-order range, and unknown keys
    for (const invalidEvent of [
      { ...validCompaction, summary: [{ type: "text", text: "   " }] },
      { ...validCompaction, session_thread_id: "sthr_child" },
      { ...validCompaction, coverage: { ...validCompaction.coverage, from_revision: 6 } },
      { ...validCompaction, coverage: { ...validCompaction.coverage, snapshot_revision: 3 } },
      { ...validCompaction, coverage: { ...validCompaction.coverage, extra: true } },
    ]) {
      const rejected = await ingestEnvironmentWorkRuntimeEvents({
        claim,
        sessionId: claim.sessionId,
        body: { events: [invalidEvent] },
        projection: projection(async () => { throw new Error("projection must not run"); }),
        publish: async () => { throw new Error("publish must not run"); },
      });
      expect(rejected.type).toBe("invalid_request");
    }
  });
});

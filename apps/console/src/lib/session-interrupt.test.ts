import { describe, expect, it } from "vitest";
import { needsInterruptCheck, restoreInterrupt } from "./session-interrupt";

const call = { type: "tool.started", tool_use_id: "a" };
const stop = { type: "user.interrupt", id: "stop" };
const close = { type: "session.idle", id: "idle" };
const result = { type: "tool.completed", tool_use_id: "a" };
const sibling = { session_thread_id: "other" };

describe("live interrupt recovery", () => {
  it("only checks closes with an unanswered tool on this thread", () => {
    expect(needsInterruptCheck([call, close], close)).toBe(true);
    expect(needsInterruptCheck([call, { ...result, ...sibling }, close], close)).toBe(true);
    expect(needsInterruptCheck([call, { ...call, tool_use_id: "b" }, result, close], close)).toBe(true);
    expect(needsInterruptCheck([call, result, close], close)).toBe(false);
    expect(needsInterruptCheck([call, { ...result, type: "tool.failed" }, close], close)).toBe(false);
    expect(needsInterruptCheck([call, stop, close], close)).toBe(false);
    expect(needsInterruptCheck([call, close, close], close)).toBe(false);
    expect(needsInterruptCheck([call, close], { ...close, stop_reason: { type: "requires_action" } })).toBe(false);
    expect(needsInterruptCheck([call], call)).toBe(false);
  });

  it("restores only a confirmed stop at the original close, preserving newer input", () => {
    const next = { type: "user.message", id: "next" };
    const live = [call, close, next];
    const recent = [next, close, { ...result, ...sibling }, stop, call];
    const restored = restoreInterrupt(live, close, recent);
    expect(restored).toEqual([call, stop, close, next]);
    expect(restoreInterrupt(restored, close, recent)).toBe(restored);
    expect(restoreInterrupt(live, close, [close, { ...stop, ...sibling }, call])).toBe(live);
    expect(restoreInterrupt(live, close, [close, call, stop])).toBe(live);
    expect(restoreInterrupt(live, close, [next, stop])).toBe(live);
    expect(restoreInterrupt(live, close, [close])).toBe(live);
    const reset = [next];
    expect(restoreInterrupt(reset, close, recent)).toBe(reset);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { handleProcessFailure } from "../../../packages/control-plane-node/src/lib/db-unhandled-rejection";
import { isFetchAbortRejection } from "../../../packages/control-plane-node/src/lib/fetch-abort-rejection";
import type { Logger } from "../../../packages/observability/src/index";
import { Timeout } from "../../../packages/sql-client/src/db-errors";

function loggerStub() {
  const fatal = vi.fn();
  const logger: Logger = {
    trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal,
    child: () => logger,
  };
  return { logger, fatal };
}

describe("fetch abort rejection classification", () => {
  it.each([
    [new DOMException("This operation was aborted", "AbortError")],
    [new DOMException("timed out", "TimeoutError")],
    [new TypeError("terminated")],
    [Object.assign(new Error("socket reset"), { code: "UND_ERR_SOCKET" })],
    [Object.assign(new Error("connection reset"), { code: "ECONNRESET" })],
    [new Error("socket hang up")],
    [new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "EPIPE" }) })],
  ])("classifies %s as a network lifecycle failure", (reason) => {
    expect(isFetchAbortRejection(reason)).toBe(true);
  });

  it.each([
    [new Error("assertion failed")],
    [new Error("business request aborted by policy")],
    [new Error("terminated")],
    [new TypeError("fetch failed")],
    ["terminated"],
    [null],
    [undefined],
  ])("does not classify %s as a network lifecycle failure", (reason) => {
    expect(isFetchAbortRejection(reason)).toBe(false);
  });
});

describe("process failure net", () => {
  afterEach(() => vi.unstubAllEnvs());

  function run(reason: unknown, kind: "unhandled_rejection" | "uncaught_exception" = "unhandled_rejection") {
    vi.stubEnv("NODE_ENV", "production");
    const { logger, fatal } = loggerStub();
    const counters: Array<{ name: string; value: number; labels?: Record<string, string> }> = [];
    const metrics = {
      counter: (name: string, value = 1, labels?: Record<string, string>) => {
        counters.push({ name, value, labels });
      },
      gauge: () => {},
      histogram: () => {},
    };
    const exit = vi.fn();
    handleProcessFailure(kind, reason, { logger, metrics }, exit);
    return { exit, fatal, counters };
  }

  it("logs but does not terminate for post-response undici termination", () => {
    const result = run(new TypeError("terminated"));
    expect(result.exit).not.toHaveBeenCalled();
    expect(result.fatal).toHaveBeenCalledOnce();
  });

  it("logs and survives an isolated unrelated failure in no-exit mode for both rejections and exceptions", () => {
    const rejection = run(new Error("assertion failed"), "unhandled_rejection");
    expect(rejection.exit).not.toHaveBeenCalled();
    expect(rejection.fatal).toHaveBeenCalledOnce();
    expect(rejection.counters.map((c) => c.name)).toContain("oma_process_failure_survived_total");

    const exception = run(new Error("sync boom"), "uncaught_exception");
    expect(exception.exit).not.toHaveBeenCalled();
    expect(exception.fatal).toHaveBeenCalledOnce();
    expect(exception.counters.map((c) => c.name)).toContain("oma_process_failure_survived_total");
  });

  it("trips the sliding-window circuit breaker and exits when repeated fatals exceed the threshold", () => {
    vi.stubEnv("NODE_ENV", "production");
    let nowMs = 1_000;
    const { logger, fatal } = loggerStub();
    const counters: string[] = [];
    const metrics = {
      counter: (name: string) => { counters.push(name); },
      gauge: () => {},
      histogram: () => {},
    };
    const exit = vi.fn();
    const deps = {
      logger,
      metrics,
      now: () => nowMs,
      circuitBreaker: { maxFatals: 3, windowMs: 10_000 },
    };

    // Exempt failures never count toward the breaker.
    for (let i = 0; i < 5; i += 1) {
      handleProcessFailure("unhandled_rejection", new TypeError("terminated"), deps, exit);
      handleProcessFailure("unhandled_rejection", new Timeout({ op: "sql" }), deps, exit);
    }
    expect(exit).not.toHaveBeenCalled();

    // 3 non-exempt fatals within window survive.
    handleProcessFailure("unhandled_rejection", new Error("fatal-1"), deps, exit);
    nowMs += 2_000;
    handleProcessFailure("uncaught_exception", new Error("fatal-2"), deps, exit);
    nowMs += 2_000;
    handleProcessFailure("unhandled_rejection", new Error("fatal-3"), deps, exit);
    expect(exit).not.toHaveBeenCalled();

    // Advance past fatal-1's window so fatal-1 expires -> next fatal brings active count back to 3 (survives).
    nowMs = 12_000;
    handleProcessFailure("uncaught_exception", new Error("fatal-4"), deps, exit);
    expect(exit).not.toHaveBeenCalled();

    // One more within the active window pushes count to 4 (> 3) -> trips breaker and exits(1)!
    nowMs += 100;
    handleProcessFailure("unhandled_rejection", new Error("fatal-5"), deps, exit);
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(1);
    expect(counters).toContain("oma_process_failure_circuit_breaker_tripped_total");
    expect(fatal.mock.calls.length).toBeGreaterThanOrEqual(16);
  });

  it("retains the existing lease-safe exception", () => {
    expect(run(new Timeout({ op: "sql" })).exit).not.toHaveBeenCalled();
  });
});

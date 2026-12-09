import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import {
  Deadlock,
  retryTransientDb,
  setDbBoundaryLogger,
  withDbBoundary,
  type DbBoundaryLog,
} from "@open-managed-agents/sql-client";

describe("db boundary retry", () => {
  it("records one summary with the retry count after a recovered deadlock", async () => {
    const logs: DbBoundaryLog[] = [];
    setDbBoundaryLogger((record) => logs.push(record));
    let calls = 0;
    const value = await withDbBoundary({
      op: "session_execution.renew",
      sessionId: "session_01",
      timeoutMs: 30,
    }, () => retryTransientDb(async () => {
      calls += 1;
      if (calls < 3) throw new Deadlock({ op: "session_execution.renew", sessionId: "session_01" });
      return "ok";
    }));
    expect(value).toBe("ok");
    expect(calls).toBe(3);
    expect(logs).toEqual([expect.objectContaining({
      op: "session_execution.renew",
      sessionId: "session_01",
      timeoutMs: 30,
      outcome: "ok",
      errorTag: "Deadlock",
      retryCount: 2,
    })]);
  });

  it("stops after five attempts and logs the final Deadlock", async () => {
    const logs: DbBoundaryLog[] = [];
    setDbBoundaryLogger((record) => logs.push(record));
    let calls = 0;
    await expect(withDbBoundary({ op: "session_execution.settle", sessionId: "session_02" }, () =>
      retryTransientDb(async () => {
        calls += 1;
        throw new Deadlock({ op: "session_execution.settle", sessionId: "session_02" });
      }),
    )).rejects.toBeInstanceOf(Deadlock);
    expect(calls).toBe(5);
    expect(logs[0]).toMatchObject({
      op: "session_execution.settle",
      sessionId: "session_02",
      outcome: "error",
      errorTag: "Deadlock",
      retryCount: 4,
    });
  });
});

describe("process failure log", () => {
  async function runFixture(env: Record<string, string>) {
    const tsx = resolve(import.meta.dirname, "../node_modules/.bin/tsx");
    const fixture = resolve(import.meta.dirname, "helpers/process-failure-fixture.ts");
    const child = spawn(tsx, [fixture], {
      env: { ...process.env, NODE_ENV: "production", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += String(chunk); });
    child.stderr?.on("data", (chunk) => { output += String(chunk); });
    const code = await new Promise<number>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`fixture hung: ${output}`));
      }, 10_000);
      child.on("exit", (status) => {
        clearTimeout(timer);
        resolvePromise(status ?? -1);
      });
    });
    return { code, output };
  }

  it("prints one structured line and stays alive on an isolated unhandled rejection", async () => {
    const { code, output } = await runFixture({
      OMA_FIXTURE_MAX_FATALS: "2",
      OMA_FIXTURE_FAILURE_COUNT: "1",
    });
    expect(code).toBe(0);
    const line = output.split("\n").map((entry) => entry.trim()).find((entry) => entry.includes('"msg":"process.failure"'));
    expect(line).toBeDefined();
    expect(JSON.parse(line ?? "{}")).toMatchObject({
      msg: "process.failure",
      op: "process.unhandled_rejection",
      errorTag: "CasConflict",
      sessionId: "session_fatal",
    });
  });

  it("trips the circuit breaker and exits 1 when repeated fatals exceed the threshold", async () => {
    const { code, output } = await runFixture({
      OMA_FIXTURE_MAX_FATALS: "2",
      OMA_FIXTURE_FAILURE_COUNT: "3",
    });
    expect(code).toBe(1);
    const lines = output
      .split("\n")
      .map((entry) => entry.trim())
      .filter((entry) => entry.startsWith("{"))
      .map((entry) => JSON.parse(entry) as Record<string, unknown>);
    expect(lines.filter((entry) => entry.msg === "process.failure")).toHaveLength(3);
    expect(lines.find((entry) => entry.msg === "process.failure.circuit_breaker_tripped")).toMatchObject({
      op: "process.circuit_breaker",
      count: 3,
      maxFatals: 2,
    });
  });
});

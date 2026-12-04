import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalJsonlLog,
  runLocalCommand,
  runWorkerCommand,
  summarizeLocalEventLog,
} from "../src/local.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("oma local & oma worker CLI (zero BoxLite / zero Docker)", () => {
  it("executes write, edit, read, glob, grep, and bash directly in --cwd", async () => {
    const dir = makeTempDir("oma-cli-exec-");
    const lines: string[] = [];
    const io = { stdout: (s: string) => lines.push(s), stderr: (s: string) => lines.push(s) };

    expect(await runLocalCommand([
      "exec", "write", JSON.stringify({ file_path: "src/app.txt", content: "hello world\nsecond line\n" }),
      "--cwd", dir,
    ], io)).toBe(0);

    expect(await runLocalCommand([
      "exec", "edit", JSON.stringify({ file_path: "src/app.txt", old_string: "world", new_string: "openma" }),
      "--cwd", dir,
    ], io)).toBe(0);

    lines.length = 0;
    expect(await runLocalCommand([
      "exec", "read", JSON.stringify({ file_path: "src/app.txt" }),
      "--cwd", dir,
    ], io)).toBe(0);
    expect(lines.join("\n")).toContain("1\thello openma");

    lines.length = 0;
    expect(await runLocalCommand([
      "exec", "glob", JSON.stringify({ pattern: "*.txt" }),
      "--cwd", dir,
    ], io)).toBe(0);
    expect(lines.join("\n")).toContain("src/app.txt");

    lines.length = 0;
    expect(await runLocalCommand([
      "exec", "grep", JSON.stringify({ pattern: "openma" }),
      "--cwd", dir,
    ], io)).toBe(0);
    expect(lines.join("\n")).toContain("hello openma");

    lines.length = 0;
    expect(await runLocalCommand([
      "exec", "bash", JSON.stringify({ command: "wc -l < src/app.txt" }),
      "--cwd", dir,
    ], io)).toBe(0);
    expect(lines.join("\n").trim()).toBe("2");
  });

  it("runs a multi-step local agent turn over Anthropic API, persists JSONL Event Log, resumes, and inspects offline", async () => {
    const dir = makeTempDir("oma-cli-local-run-");
    const stateFile = join(dir, ".oma", "session.jsonl");
    const seenRequests: Array<Record<string, unknown>> = [];
    let callIndex = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      seenRequests.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      callIndex += 1;
      if (callIndex === 1) {
        return Response.json({
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_write_note",
              name: "write",
              input: { file_path: "notes.md", content: "local-ok" },
            },
          ],
        });
      }
      if (callIndex === 2) {
        return Response.json({
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Created notes.md locally." }],
        });
      }
      return Response.json({
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Resumed session saw previous turn." }],
      });
    };

    const out1: string[] = [];
    const code1 = await runLocalCommand([
      "run", "Create notes.md",
      "--cwd", dir,
      "--state", stateFile,
      "--provider", "anthropic",
      "--api-key", "test-key",
      "--json",
    ], { stdout: (s) => out1.push(s), stderr: () => {}, fetchImpl: mockFetch });
    expect(code1).toBe(0);
    expect(JSON.parse(out1[0]!)).toMatchObject({
      reply: "Created notes.md locally.",
      steps: 2,
      state_file: stateFile,
    });
    expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe("local-ok");

    // Second invocation resumes from the same JSONL file and includes prior history.
    const out2: string[] = [];
    const code2 = await runLocalCommand([
      "run", "What did you just create?",
      "--cwd", dir,
      "--state", stateFile,
      "--provider", "anthropic",
      "--api-key", "test-key",
      "--json",
    ], { stdout: (s) => out2.push(s), stderr: () => {}, fetchImpl: mockFetch });
    expect(code2).toBe(0);
    expect(JSON.parse(out2[0]!).reply).toBe("Resumed session saw previous turn.");
    const thirdMessages = seenRequests[2]?.messages as Array<{ role: string }>;
    expect(thirdMessages.length).toBeGreaterThanOrEqual(4);

    // Offline inspector summarizes the folded Event Log accurately.
    const outInspect: string[] = [];
    expect(await runLocalCommand([
      "inspect", stateFile, "--json",
    ], { stdout: (s) => outInspect.push(s), stderr: () => {} })).toBe(0);
    expect(JSON.parse(outInspect[0]!)).toMatchObject({
      userMessages: 2,
      agentMessages: 2,
      toolCalls: 1,
      openToolCallIds: [],
      heldToolCallIds: [],
      lastStatus: "idle",
      lastStopReason: "end_turn",
    });

    // Verify held tool visibility in summarizeLocalEventLog.
    const log = new LocalJsonlLog(stateFile);
    log.append({ id: "tu_held", type: "agent.tool_use", name: "deploy" });
    log.append({ type: "agent.tool_held", tool_use_id: "tu_held", external_handle: "job_7" });
    expect(summarizeLocalEventLog(log.list()).heldToolCallIds).toEqual(["tu_held"]);
  });

  it("supports OpenAI-compatible endpoints (--provider openai) with tool calling and /v1 base URLs", async () => {
    const dir = makeTempDir("oma-cli-openai-");
    const stateFile = join(dir, "openai.jsonl");
    const seenUrls: string[] = [];
    let step = 0;
    const mockFetch: typeof fetch = async (url) => {
      seenUrls.push(String(url));
      step += 1;
      if (step === 1) {
        return Response.json({
          choices: [{
            finish_reason: "tool_calls",
            message: {
              content: null,
              tool_calls: [{
                id: "call_bash_1",
                type: "function",
                function: {
                  name: "bash",
                  arguments: JSON.stringify({ command: "echo hi-openai" }),
                },
              }],
            },
          }],
        });
      }
      return Response.json({
        choices: [{
          finish_reason: "stop",
          message: { content: "Echoed hi-openai." },
        }],
      });
    };

    const out: string[] = [];
    const code = await runLocalCommand([
      "run", "Run echo",
      "--cwd", dir,
      "--state", stateFile,
      "--provider", "openai",
      "--base-url", "http://localhost:11434/v1",
      "--model", "qwen3",
      "--json",
    ], { stdout: (s) => out.push(s), stderr: () => {}, fetchImpl: mockFetch });
    expect(code).toBe(0);
    expect(seenUrls).toEqual([
      "http://localhost:11434/v1/chat/completions",
      "http://localhost:11434/v1/chat/completions",
    ]);
    expect(JSON.parse(out[0]!)).toMatchObject({ reply: "Echoed hi-openai.", steps: 2 });
  });

  it("drains a single pull-worker pass via `oma worker run --once` without BoxLite", async () => {
    const dir = makeTempDir("oma-cli-worker-");
    const completions: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/poll")) {
        return Response.json({
          leases: [
            {
              request: {
                id: "req_w1",
                tool_use_id: "tu_w1",
                tool_name: "write",
                args: { file_path: "worker-out.txt", content: "from-oma-worker" },
              },
              fence: { generation: 1, attempt_id: "att_1" },
            },
          ],
        });
      }
      if (u.endsWith("/complete")) {
        completions.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    };

    const out: string[] = [];
    const code = await runWorkerCommand([
      "run",
      "--cwd", dir,
      "--poll-url", "https://cp.example.test/poll",
      "--complete-url", "https://cp.example.test/complete",
      "--token", "worker-secret",
      "--once",
      "--json",
    ], { stdout: (s) => out.push(s), stderr: () => {}, fetchImpl: mockFetch });

    expect(code).toBe(0);
    expect(JSON.parse(out[0]!)).toMatchObject({ processed: 1, failed: 0 });
    expect(readFileSync(join(dir, "worker-out.txt"), "utf8")).toBe("from-oma-worker");
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({
      request_id: "req_w1",
      tool_use_id: "tu_w1",
      fence: { generation: 1, attempt_id: "att_1" },
      result: { status: "succeeded", is_error: false },
    });
  });
});

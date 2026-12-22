import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Environment,
  Session,
} from "@open-managed-agents/managed-agents-application";
import type { HarnessContext } from "@open-managed-agents/agent-harness";
import { LocalSubprocessSandbox } from "@open-managed-agents/sandbox/adapters/local-subprocess";
import { SessionExecutionLostError } from "@open-managed-agents/session-runtime-contract/coordination";
import { createSessionClockRegistry } from "@open-managed-agents/shared";
import { NodeManagedOutcomeEvaluator } from "../../../packages/control-plane-node/src/lib/node-managed-outcome-evaluator.js";
import { DefaultNodeManagedSessionRunner } from "../../../packages/control-plane-node/src/lib/node-managed-session-runner.js";

const session: Session = {
  id: "session_01",
  agent: {
    id: "agent_01",
    description: null,
    mcpServers: [],
    model: { id: "claude-opus-5" },
    multiagent: null,
    name: "Coding agent",
    skills: [],
    system: null,
    tools: [],
    version: 1,
  },
  archivedAt: null,
  budget: null,
  createdAt: "2026-08-26T00:00:00.000Z",
  environmentId: "env_01",
  metadata: {},
  outcomeEvaluations: [],
  resources: [],
  stats: {},
  status: "running",
  title: null,
  updatedAt: "2026-08-26T00:00:00.000Z",
  usage: {},
  vaultIds: [],
};

const environment: Environment = {
  id: "env_01",
  archivedAt: null,
  config: { type: "self_hosted" },
  createdAt: "2026-08-25T00:00:00.000Z",
  description: null,
  metadata: {},
  name: "Node runtime",
  updatedAt: "2026-08-25T00:00:00.000Z",
};

describe("NodeManagedOutcomeEvaluator", () => {
  it("judges the defined outcome from application history and returns typed usage", async () => {
    const judgeCalls: unknown[] = [];
    const model = { provider: "test", modelId: "judge" };
    const evaluator = new NodeManagedOutcomeEvaluator({
      buildModel: async () => model,
      judge: async (input) => {
        judgeCalls.push(input);
        return {
          text: JSON.stringify({
            result: "needs_revision",
            explanation: "The release note is missing.",
          }),
          usage: { inputTokens: 21, outputTokens: 8 },
        };
      },
    });
    const abortController = new AbortController();

    const result = await evaluator.evaluate({
      workspaceId: "workspace_01",
      session,
      environment,
      outcome: {
        id: "event_outcome_01",
        type: "user.define_outcome",
        description: "The migration is complete",
        rubric: { type: "text", content: "Tests pass and release notes exist" },
        maxIterations: 3,
        outcomeId: "outc_01",
        processedAt: "2026-08-26T01:00:00.000Z",
      },
      historyEvents: [
        {
          id: "event_message_01",
          type: "agent.message",
          content: [{ type: "text", text: "All tests pass." }],
          processedAt: "2026-08-26T01:01:00.000Z",
        },
      ],
      iteration: 1,
      abortSignal: abortController.signal,
    });

    expect(result).toEqual({
      result: "needs_revision",
      explanation: "The release note is missing.",
      usage: {
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        inputTokens: 21,
        outputTokens: 8,
      },
    });
    expect(judgeCalls).toEqual([
      expect.objectContaining({
        model,
        abortSignal: abortController.signal,
        prompt: expect.stringContaining("The migration is complete"),
      }),
    ]);
    expect(judgeCalls).toEqual([
      expect.objectContaining({
        prompt: expect.stringContaining("Tests pass and release notes exist"),
      }),
    ]);
    expect(judgeCalls).toEqual([
      expect.objectContaining({
        prompt: expect.stringContaining("All tests pass."),
      }),
    ]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // #545 §0.7: the judge is session-outcomes' shared LLM judge (kept from
  // Cloudflare): an unparseable reply is retried, then becomes a typed
  // needs_revision verdict instead of an untyped value crossing the Port.
  it("retries an untyped judge response and returns a typed needs_revision verdict", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const evaluator = new NodeManagedOutcomeEvaluator({
      buildModel: async () => ({ provider: "test", modelId: "judge" }),
      judge: async () => {
        calls += 1;
        return {
          text: "looks good",
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
    });

    const evaluation = evaluator.evaluate({
        workspaceId: "workspace_01",
        session,
        environment,
        outcome: {
          id: "event_outcome_02",
          type: "user.define_outcome",
          description: "Complete",
          rubric: { type: "text", content: "Done" },
          maxIterations: 1,
          outcomeId: "outc_02",
          processedAt: "2026-08-26T01:00:00.000Z",
        },
        historyEvents: [],
        iteration: 0,
        abortSignal: new AbortController().signal,
      });
    await vi.runAllTimersAsync();

    await expect(evaluation).resolves.toEqual({
      result: "needs_revision",
      explanation: expect.stringContaining("llm judge exhausted retries"),
      usage: {
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        inputTokens: 4,
        outputTokens: 4,
      },
    });
    expect(calls).toBe(4);
  });

  it("resolves a file rubric through the workspace files Port", async () => {
    const prompts: string[] = [];
    const reads: string[] = [];
    const evaluator = new NodeManagedOutcomeEvaluator({
      buildModel: async () => ({ provider: "test", modelId: "judge" }),
      judge: async ({ prompt }) => {
        prompts.push(prompt);
        return {
          text: JSON.stringify({ result: "satisfied", explanation: "ok" }),
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      },
      rubricFiles: (workspaceId) => ({
        read: async ({ fileId }) => {
          reads.push(`${workspaceId}/${fileId}`);
          return { type: "found", text: "Rubric from the file" };
        },
      }),
    });

    const result = await evaluator.evaluate({
      workspaceId: "workspace_01",
      session,
      environment,
      outcome: {
        id: "event_outcome_03",
        type: "user.define_outcome",
        description: "Complete",
        rubric: { type: "file", fileId: "file_01" },
        maxIterations: 1,
        outcomeId: "outc_03",
        processedAt: "2026-08-26T01:00:00.000Z",
      },
      historyEvents: [{
        id: "event_message_file_rubric",
        type: "agent.message",
        content: [{ type: "text", text: "Completed the file-rubric task." }],
        processedAt: "2026-08-26T01:01:00.000Z",
      }],
      iteration: 0,
      abortSignal: new AbortController().signal,
    });

    expect(result.result).toBe("satisfied");
    expect(reads).toEqual(["workspace_01/file_01"]);
    expect(prompts[0]).toContain("Rubric from the file");
  });

  it("verifies artifacts and real commands inside the parent LocalSubprocessSandbox without provisioning a second sandbox", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "oma-independent-eval-node-"));
    const sandbox = new LocalSubprocessSandbox({ workdir });
    let buildSandboxCalls = 0;
    let harnessRuns = 0;
    let evaluatorStep = 0;
    let nextEventId = 0;
    const output: Array<Record<string, unknown>> = [];
    const seenToolResults: string[] = [];

    try {
      // Seed a real verification script inside the parent session's original sandbox.
      await sandbox.writeFile(
        "/workspace/verify.mjs",
        [
          "import { readFileSync } from 'node:fs';",
          "const text = readFileSync('artifact.txt', 'utf8').trim();",
          "if (text !== 'verified-ok') { console.error('wrong content:', text); process.exit(1); }",
          "console.log('VERIFICATION_PASSED');",
        ].join("\n"),
      );

      const evaluator = new NodeManagedOutcomeEvaluator({
        buildModel: async () => ({ provider: "test", modelId: "independent-grader" }),
        limits: { maxModelRetries: 0 },
        modelStep: async (input) => {
          const lastMsg = input.messages.at(-1);
          if (lastMsg?.role === "tool") {
            for (const r of lastMsg.results) seenToolResults.push(r.output);
          }
          evaluatorStep += 1;
          if (evaluatorStep === 1) {
            // Iteration 0, step 1: independently inspect original sandbox despite executor's claim.
            return {
              text: "",
              toolCalls: [
                { id: "e_read_1", name: "read_file", input: { file_path: "/workspace/artifact.txt" } },
                { id: "e_cmd_1", name: "run_command", input: { command: "node verify.mjs" } },
              ],
              usage: { input_tokens: 120, output_tokens: 20, cache_read_input_tokens: 10 },
            };
          }
          if (evaluatorStep === 2) {
            // Iteration 0, step 2: file is missing and verify.mjs failed -> needs_revision.
            return {
              text: "",
              toolCalls: [
                {
                  id: "e_verdict_1",
                  name: "submit_verdict",
                  input: {
                    result: "needs_revision",
                    completeness: "complete",
                    explanation: "artifact.txt is missing and `node verify.mjs` exited non-zero.",
                    evidence: [
                      { kind: "file", target: "/workspace/artifact.txt", summary: "ENOENT" },
                      { kind: "command", target: "node verify.mjs", exit_code: 1, summary: "failed to read artifact.txt" },
                    ],
                  },
                },
              ],
              usage: { input_tokens: 180, output_tokens: 35, cache_read_input_tokens: 40 },
            };
          }
          if (evaluatorStep === 3) {
            // Iteration 1, step 1: re-verify same original sandbox via glob, grep, read, and command.
            return {
              text: "",
              toolCalls: [
                { id: "e_glob_2", name: "glob_files", input: { pattern: "*.txt" } },
                { id: "e_grep_2", name: "grep_files", input: { pattern: "verified-ok", path: "/workspace" } },
                { id: "e_read_2", name: "read_file", input: { file_path: "/workspace/artifact.txt" } },
                { id: "e_cmd_2", name: "run_command", input: { command: "node verify.mjs" } },
              ],
              usage: { input_tokens: 130, output_tokens: 22 },
            };
          }
          // Iteration 1, step 2: verify passed -> satisfied.
          return {
            text: "",
            toolCalls: [
              {
                id: "e_verdict_2",
                name: "submit_verdict",
                input: {
                  result: "satisfied",
                  completeness: "complete",
                  explanation: "artifact.txt contains 'verified-ok' and `node verify.mjs` exited 0.",
                  evidence: [
                    { kind: "file", target: "/workspace/artifact.txt", summary: "verified-ok" },
                    { kind: "command", target: "node verify.mjs", exit_code: 0, summary: "VERIFICATION_PASSED" },
                  ],
                },
              },
            ],
            usage: { input_tokens: 170, output_tokens: 28 },
          };
        },
      });

      const budgetedSession: Session = {
        ...structuredClone(session),
        budget: { type: "limit", amountMinor: "500", currency: "USD" },
      };

      const runner = new DefaultNodeManagedSessionRunner({
        sessionClocks: createSessionClockRegistry(),
        outcomes: evaluator,
        confirmedTools: {
          execute: async () => {
            throw new Error("unexpected confirmed tool");
          },
        },
        buildSandbox: async () => {
          buildSandboxCalls += 1;
          return sandbox;
        },
        buildModel: async () => ({} as HarnessContext["model"]),
        resolveModelPricing: async () => ({
          version: 1,
          currency: "USD",
          input_per_mtok: "1",
          output_per_mtok: "1",
          cache_read_per_mtok: "1",
        }),
        buildTools: async () => ({}),
        buildHarness: () => ({
          run: async (ctx) => {
            harnessRuns += 1;
            if (harnessRuns === 1) {
              // Turn 1: executor LIES without creating artifact.txt.
              ctx.runtime.broadcast({
                type: "agent.message",
                content: [{ type: "text", text: "I created /workspace/artifact.txt and `node verify.mjs` passed!" }],
              });
              return;
            }
            // Turn 2 (revision): executor creates the real artifact in the original sandbox.
            await ctx.runtime.sandbox.writeFile("/workspace/artifact.txt", "verified-ok\n");
            ctx.runtime.broadcast({
              type: "agent.message",
              content: [{ type: "text", text: "Created /workspace/artifact.txt with verified-ok." }],
            });
          },
        }),
        buildHarnessContext: async (ctx) => ctx as unknown as HarnessContext,
        clock: { now: () => new Date("2026-12-22T04:00:00.000Z") },
        ids: { nextEventId: () => `ev_${++nextEventId}` },
      });

      await runner.start({
        workspaceId: "workspace_01",
        sessionId: budgetedSession.id,
        session: budgetedSession,
        environment,
        initialEvents: [],
      });

      const outcomeEvent = {
        id: "event_outcome_real_sbx",
        type: "user.define_outcome" as const,
        description: "Write /workspace/artifact.txt with 'verified-ok' so `node verify.mjs` passes.",
        rubric: { type: "text" as const, content: "artifact.txt contains 'verified-ok' and `node verify.mjs` exits 0." },
        maxIterations: 3,
        outcomeId: "outc_real_01",
        processedAt: "2026-12-22T04:00:00.000Z",
      };

      await runner.accept({
        workspaceId: "workspace_01",
        sessionId: budgetedSession.id,
        session: budgetedSession,
        environment,
        events: [outcomeEvent],
        initialEvents: [],
        historyEvents: [outcomeEvent],
        output: async (frame) => {
          output.push(frame as Record<string, unknown>);
        },
      });

      // Exactly ONE sandbox ever built (original parent sandbox reused directly, no fork/clone).
      expect(buildSandboxCalls).toBe(1);
      expect(harnessRuns).toBe(2);

      // Independent evaluator actually observed missing file + failing exit code on iter 0,
      // then real glob, grep, file content + VERIFICATION_PASSED exit 0 on iter 1.
      expect(seenToolResults.some((s) => s.includes("Failed to read file"))).toBe(true);
      expect(seenToolResults.some((s) => s.includes("exit_code=1"))).toBe(true);
      expect(seenToolResults.some((s) => s.includes('kind="glob"') && s.includes("artifact.txt"))).toBe(true);
      expect(seenToolResults.some((s) => s.includes('kind="grep"') && s.includes("verified-ok"))).toBe(true);
      expect(seenToolResults.some((s) => s.includes('kind="file"') && s.includes("verified-ok"))).toBe(true);
      expect(seenToolResults.some((s) => s.includes("VERIFICATION_PASSED") && s.includes("exit_code=0"))).toBe(true);

      const evalEnds = output.filter((e) => e.type === "span.outcome_evaluation_end");
      expect(evalEnds).toHaveLength(2);
      expect(evalEnds[0]).toMatchObject({
        iteration: 0,
        result: "needs_revision",
        usage: {
          input_tokens: 300,
          output_tokens: 55,
          cache_read_input_tokens: 50,
          cache_creation_input_tokens: 0,
        },
      });
      expect(evalEnds[1]).toMatchObject({
        iteration: 1,
        result: "satisfied",
        usage: {
          input_tokens: 300,
          output_tokens: 50,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      });

      // Parent budget gate charged exactly once for total 600 input + 105 output + 50 cache_read
      // at $1/MTok = 755 * 1e6 = 755_000_000 pico (no double counting).
      expect(budgetedSession.usage?.list_cost_pico).toBe("755000000");
    } finally {
      await sandbox.destroy?.();
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("refuses to commit a stale outcome verdict when the execution fence is lost", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "oma-fenced-eval-node-"));
    const sandbox = new LocalSubprocessSandbox({ workdir });
    let fenceActive = true;
    let step = 0;
    let nextEventId = 0;
    const output: Array<Record<string, unknown>> = [];

    try {
      await sandbox.writeFile("/workspace/check.txt", "ok");
      const evaluator = new NodeManagedOutcomeEvaluator({
        buildModel: async () => ({ provider: "test", modelId: "grader" }),
        limits: { maxModelRetries: 0 },
        modelStep: async () => {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "r1", name: "read_file", input: { file_path: "/workspace/check.txt" } }],
            };
          }
          // Fence lost right before final verdict submission.
          fenceActive = false;
          return {
            text: "",
            toolCalls: [
              {
                id: "v1",
                name: "submit_verdict",
                input: {
                  result: "satisfied",
                  completeness: "complete",
                  explanation: "stale verdict",
                  evidence: [{ kind: "file", target: "/workspace/check.txt", summary: "ok" }],
                },
              },
            ],
          };
        },
      });

      const runner = new DefaultNodeManagedSessionRunner({
        sessionClocks: createSessionClockRegistry(),
        isExecutionFenceActive: async () => fenceActive,
        outcomes: evaluator,
        confirmedTools: { execute: async () => { throw new Error("unexpected"); } },
        buildSandbox: async () => sandbox,
        buildModel: async () => ({} as HarnessContext["model"]),
        buildTools: async () => ({}),
        buildHarness: () => ({ run: async () => undefined }),
        buildHarnessContext: async (ctx) => ctx as unknown as HarnessContext,
        clock: { now: () => new Date("2026-12-22T04:10:00.000Z") },
        ids: { nextEventId: () => `ef_${++nextEventId}` },
      });

      const executionFence = {
        executionId: "exec_1",
        attemptId: "att_1",
        generation: 1,
        ownerId: "owner_1",
        expiresAt: "2027-01-01T00:00:00.000Z",
      };

      await runner.start({
        workspaceId: "workspace_01",
        sessionId: session.id,
        session,
        environment,
        initialEvents: [],
        executionFence,
      });

      const outcomeEvent = {
        id: "event_outcome_fenced",
        type: "user.define_outcome" as const,
        description: "Verify check.txt",
        rubric: { type: "text" as const, content: "check.txt says ok" },
        maxIterations: 2,
        outcomeId: "outc_fenced_01",
        processedAt: "2026-12-22T04:10:00.000Z",
      };

      await expect(
        runner.accept({
          workspaceId: "workspace_01",
          sessionId: session.id,
          session,
          environment,
          executionFence,
          events: [outcomeEvent],
          initialEvents: [],
          historyEvents: [outcomeEvent],
          output: async (frame) => {
            output.push(frame as Record<string, unknown>);
          },
        }),
      ).rejects.toBeInstanceOf(SessionExecutionLostError);

      expect(output.filter((e) => e.type === "span.outcome_evaluation_end")).toEqual([]);
    } finally {
      await sandbox.destroy?.();
      rmSync(workdir, { recursive: true, force: true });
    }
  });
});

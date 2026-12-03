import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { PiModelRuntime } from "@open-managed-agents/agent-harness";
import {
  createLocalAgent,
  createLocalSqliteAgent,
} from "@open-managed-agents/control-plane-node/local-agent";

function makeFauxPi(responses: ReturnType<typeof fauxAssistantMessage>[]): PiModelRuntime {
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    models,
    model: faux.getModel(),
    thinkingLevel: "off",
    speed: "standard",
  };
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("OMA local agent mode (zero BoxLite / zero Docker / zero server)", () => {
  it("runs real built-in write + bash tools directly against a local workspace directory", async () => {
    const cwd = makeTempDir("oma-local-agent-");
    const pi = makeFauxPi([
      fauxAssistantMessage([
        fauxToolCall("write", { file_path: "hello.txt", content: "hello from oma local agent\n" }, { id: "tu_w1" }),
      ]),
      fauxAssistantMessage([
        fauxToolCall("bash", { command: "wc -w < hello.txt" }, { id: "tu_b1" }),
      ]),
      fauxAssistantMessage("Created hello.txt (5 words) directly in your local workspace."),
    ]);

    const local = createLocalAgent({
      cwd,
      sessionId: "sess_local_fs",
      pi,
    });

    try {
      const result = await local.session.prompt("Write hello.txt and count its words.");
      expect(result.status).toBe("idle");
      expect(result.stopReason).toBe("end_turn");
      expect(result.assistantText).toContain("hello.txt");
      expect(readFileSync(join(cwd, "hello.txt"), "utf8")).toBe("hello from oma local agent\n");

      const events = local.session.getEvents();
      const bashResult = events.find(
        (r) => r.event.type === "agent.tool_result" && (r.event as { tool_use_id?: string }).tool_use_id === "tu_b1",
      );
      expect(bashResult).toBeDefined();
      expect(JSON.stringify(bashResult?.event)).toContain("5");
    } finally {
      await local.dispose();
    }
  });

  it("persists local event log to disk and recovers a held long-running tool across process restart", async () => {
    const cwd = makeTempDir("oma-local-restart-");
    const stateFile = join(cwd, ".oma", "session.jsonl");

    // Process 1: starts a holdable background coding job and exits cleanly.
    const first = createLocalAgent({
      cwd,
      stateFile,
      sessionId: "sess_restart",
      pi: makeFauxPi([
        fauxAssistantMessage([
          fauxToolCall("background_job", { cmd: "pnpm test" }, { id: "tu_bg_1" }),
        ]),
      ]),
      hostTools: [
        {
          name: "background_job",
          description: "Start a background job",
          inputSchema: { type: "object", properties: { cmd: { type: "string" } } },
          mode: "holdable",
          execute: async (_args, ctx) => ctx.hold("bg_pid_9001", "Job running in background"),
        },
      ],
    });

    const parked = await first.session.prompt("Run tests in the background");
    expect(parked.status).toBe("parked_worker");
    expect(parked.openCalls[0]?.state).toBe("held");
    expect(parked.openCalls[0]?.externalHandle).toBe("bg_pid_9001");
    await first.dispose();

    // Process 2: fresh instance reopens the same JSONL event log and resumes cleanly!
    const second = createLocalAgent({
      cwd,
      stateFile,
      sessionId: "sess_restart",
      pi: makeFauxPi([
        fauxAssistantMessage("All 42 background tests passed!"),
      ]),
    });

    try {
      const recovered = await second.session.getProjection();
      expect(recovered.thread.phase).toBe("parked_worker");
      expect(recovered.openCalls.get("tu_bg_1")?.state).toBe("held");
      expect(recovered.openCalls.get("tu_bg_1")?.externalHandle).toBe("bg_pid_9001");

      await second.session.resolveHeldTool("tu_bg_1", { content: "42 passed, 0 failed" });
      const resumed = await second.session.runUntilSettled();
      expect(resumed.status).toBe("idle");
      expect(resumed.openCalls).toHaveLength(0);
      expect(resumed.assistantText).toContain("42 background tests passed");
    } finally {
      await second.dispose();
    }
  });

  it("runs createLocalSqliteAgent with real SQLite projection & open-call tables across restart", async () => {
    const cwd = makeTempDir("oma-local-sqlite-");
    const dbPath = join(cwd, ".oma", "agent.db");

    const first = await createLocalSqliteAgent({
      cwd,
      dbPath,
      sessionId: "sess_sqlite_1",
      pi: makeFauxPi([
        fauxAssistantMessage([fauxToolCall("ask_user", { prompt: "Confirm?" }, { id: "ct_sql_1" })]),
      ]),
      hostTools: [
        {
          name: "ask_user",
          description: "Ask user",
          inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
          mode: "client_callback",
        },
      ],
    });

    const paused = await first.session.prompt("Need confirmation");
    expect(paused.status).toBe("requires_action");
    expect(paused.openCalls[0]?.callId).toBe("ct_sql_1");
    await first.dispose();

    // Reopen brand-new SQLite agent instance -> exact projection + open call restored from SQLite!
    const second = await createLocalSqliteAgent({
      cwd,
      dbPath,
      sessionId: "sess_sqlite_1",
      pi: makeFauxPi([fauxAssistantMessage("Confirmed and completed!")]),
    });
    try {
      const openCalls = await second.ports.projectionStore.listOpenCalls({
        workspaceId: "ws_local",
        sessionId: "sess_sqlite_1",
      });
      expect(openCalls.map((c) => c.callId)).toEqual(["ct_sql_1"]);

      await second.session.submitCustomToolResult("ct_sql_1", "Yes, proceed.");
      const done = await second.session.runUntilSettled();
      expect(done.status).toBe("idle");
      expect(done.assistantText).toContain("Confirmed and completed!");
    } finally {
      await second.dispose();
    }
  });
});

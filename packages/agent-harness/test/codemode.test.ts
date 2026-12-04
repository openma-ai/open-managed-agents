import { describe, expect, it } from "vitest";
import { createNodeCodemodeRuntime } from "../src/codemode-node";
import { createCodemodeTool } from "../src/codemode";
import {
  bashToolExecutionCapability,
  filePathResourceKey,
  mcpToolExecutionCapability,
} from "../src/tool-capabilities";

type AiTool = {
  execute: (input: unknown, options?: { abortSignal?: AbortSignal; toolCallId?: string }) => Promise<unknown>;
};

describe("codemode tool", () => {
  it("runs QuickJS in the Node worker-thread adapter and batches parallel tools", async () => {
    const active = new Map<string, number>();
    const peak = new Map<string, number>();
    const hostTools = {
      read: {
        description: "Read a value",
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        executionCapability: { concurrency: "parallel_safe" as const, sideEffects: false },
        execute: async (input: { name: string }) => {
          const current = (active.get("read") ?? 0) + 1;
          active.set("read", current);
          peak.set("read", Math.max(peak.get("read") ?? 0, current));
          await new Promise((resolve) => setTimeout(resolve, 20));
          active.set("read", current - 1);
          return `value:${input.name}`;
        },
      },
      write: {
        description: "Write a value",
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        executionCapability: { concurrency: "resource_serial" as const, sideEffects: true },
        execute: async (input: { name: string }) => {
          const current = (active.get("write") ?? 0) + 1;
          active.set("write", current);
          peak.set("write", Math.max(peak.get("write") ?? 0, current));
          await new Promise((resolve) => setTimeout(resolve, 10));
          active.set("write", current - 1);
          return `written:${input.name}`;
        },
      },
      undeclared_read: {
        description: "Undeclared tool fails closed to sequential",
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        execute: async (input: { name: string }) => {
          const current = (active.get("undeclared_read") ?? 0) + 1;
          active.set("undeclared_read", current);
          peak.set("undeclared_read", Math.max(peak.get("undeclared_read") ?? 0, current));
          await new Promise((resolve) => setTimeout(resolve, 15));
          active.set("undeclared_read", current - 1);
          return `seq:${input.name}`;
        },
      },
    };
    const runtime = await createNodeCodemodeRuntime({ timeoutMs: 10_000 });
    const codemode = createCodemodeTool(hostTools, runtime) as unknown as AiTool;

    await expect(codemode.execute({
      code: "const values = await Promise.all([tools.read({name: 'a'}), tools.read({name: 'b'})]); text(values.join('|'));",
    })).resolves.toContain("value:a|value:b");
    await expect(codemode.execute({
      code: "const values = await Promise.all([tools.write({name: 'a'}), tools.write({name: 'b'})]); text(values.join('|'));",
    })).resolves.toContain("written:a|written:b");
    await expect(codemode.execute({
      code: "const values = await Promise.all([tools.undeclared_read({name: 'a'}), tools.undeclared_read({name: 'b'})]); text(values.join('|'));",
    })).resolves.toContain("seq:a|seq:b");

    expect(peak.get("read")).toBe(2);
    expect(peak.get("write")).toBe(1);
    expect(peak.get("undeclared_read")).toBe(1);
  });

  it("propagates an abort into the local QuickJS runtime", async () => {
    const runtime = await createNodeCodemodeRuntime({ timeoutMs: 10_000 });
    const codemode = createCodemodeTool({
      read: {
        description: "Read a value",
        inputSchema: { type: "object", properties: {} },
        execute: async () => "done",
      },
    }, runtime) as unknown as AiTool;
    const controller = new AbortController();
    controller.abort(new Error("cancelled by test"));

    await expect(codemode.execute({ code: "await tools.read({});" }, { abortSignal: controller.signal }))
      .resolves.toContain("cancelled by test");
  });

  it("keeps a checkpoint and resumes an interrupted nested call", async () => {
    const calls: string[] = [];
    const checkpoints = new Map<string, unknown>();
    const baseRuntime = await createNodeCodemodeRuntime({ timeoutMs: 10_000 });
    const runtime = {
      ...baseRuntime,
      checkpointStore: {
        load: async (key: string) => (checkpoints.get(key) as never) ?? null,
        save: async (key: string, checkpoint: unknown) => {
          checkpoints.set(key, checkpoint);
        },
        clear: async (key: string) => {
          checkpoints.delete(key);
        },
      },
      checkpointKey: (toolCallId: string) => toolCallId,
    };
    const codemode = createCodemodeTool({
      read: {
        description: "Read a value",
        inputSchema: { type: "object", properties: {} },
        execute: async () => {
          calls.push("read");
          await new Promise((resolve) => setTimeout(resolve, 25));
          return "resumed";
        },
      },
    }, runtime) as unknown as AiTool;

    const controller = new AbortController();
    const first = codemode.execute(
      { code: "const value = await tools.read({}); text(value);" },
      { abortSignal: controller.signal, toolCallId: "run-1" },
    );
    setTimeout(() => controller.abort(new Error("pause")), 10);
    const firstResult = await first;
    expect(firstResult).toContain("pause");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(checkpoints.has("run-1")).toBe(true);

    const secondResult = await codemode.execute(
      { code: "const value = await tools.read({}); text(value);" },
      { toolCallId: "run-1" },
    );
    expect(secondResult).toContain("resumed");
    expect(calls).toEqual(["read"]);
    expect(checkpoints.has("run-1")).toBe(false);
  });

  it("parallelizes read-only bash, readOnlyHint MCP, and disjoint resource_serial writes inside codemode", async () => {
    const active = new Map<string, number>();
    const peak = new Map<string, number>();
    const gates = new Map<string, { count: number; promise: Promise<void>; release: () => void }>();
    const pairGate = (key: string) => {
      let gate = gates.get(key);
      if (!gate) {
        let release!: () => void;
        const promise = new Promise<void>((r) => { release = r; });
        gate = { count: 0, promise, release };
        gates.set(key, gate);
      }
      return gate;
    };
    const track = async <T>(key: string, expectPair: boolean, value: T): Promise<T> => {
      const cur = (active.get(key) ?? 0) + 1;
      active.set(key, cur);
      peak.set(key, Math.max(peak.get(key) ?? 0, cur));
      if (expectPair) {
        const g = pairGate(key);
        g.count += 1;
        if (g.count >= 2) g.release();
        await Promise.race([g.promise, new Promise<void>((r) => setTimeout(r, 500))]);
      } else {
        await new Promise((r) => setTimeout(r, 15));
      }
      active.set(key, (active.get(key) ?? 1) - 1);
      return value;
    };

    const runtime = await createNodeCodemodeRuntime({ timeoutMs: 10_000 });
    const codemode = createCodemodeTool({
      bash: {
        description: "Run bash command",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        executionCapability: { concurrency: "exclusive", sideEffects: true, resolveCall: bashToolExecutionCapability },
        execute: async (input) => {
          const cmd = (input as { command: string }).command;
          const isWrite = cmd.startsWith("rm");
          return track(isWrite ? "bash_write" : "bash_ro", !isWrite, `ok:${cmd}`);
        },
      },
      mcp__gh__get_issue: {
        description: "Read-only MCP tool",
        inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
        executionCapability: mcpToolExecutionCapability({ annotations: { readOnlyHint: true } }),
        execute: async (input) => track("mcp_ro", true, `issue:${(input as { id: number }).id}`),
      },
      write_file: {
        description: "File-scoped write",
        inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
        executionCapability: { concurrency: "resource_serial", sideEffects: true, resourceKey: filePathResourceKey },
        execute: async (input) => {
          const p = (input as { file_path: string }).file_path;
          const isSame = p.includes("same");
          return track(isSame ? "write_same" : "write_disjoint", !isSame, `wrote:${p}`);
        },
      },
    }, runtime) as unknown as AiTool;

    await expect(codemode.execute({
      code: [
        "const a = await Promise.all([tools.bash({command: 'git status'}), tools.bash({command: 'ls -la'})]);",
        "const b = await Promise.all([tools.bash({command: 'rm -f a'}), tools.bash({command: 'rm -f b'})]);",
        "const c = await Promise.all([tools.mcp__gh__get_issue({id: 1}), tools.mcp__gh__get_issue({id: 2})]);",
        "const d = await Promise.all([tools.write_file({file_path: '/workspace/x.ts'}), tools.write_file({file_path: '/workspace/y.ts'})]);",
        "const e = await Promise.all([tools.write_file({file_path: '/workspace/same.ts'}), tools.write_file({file_path: '/workspace/same.ts'})]);",
        "text([...a, ...b, ...c, ...d, ...e].join('|'));",
      ].join("\n"),
    })).resolves.toContain("issue:1|issue:2");

    expect(peak.get("bash_ro")).toBe(2);
    expect(peak.get("bash_write")).toBe(1);
    expect(peak.get("mcp_ro")).toBe(2);
    expect(peak.get("write_disjoint")).toBe(2);
    expect(peak.get("write_same")).toBe(1);
  });
});

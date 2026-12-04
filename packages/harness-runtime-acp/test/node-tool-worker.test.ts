import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runNodeToolWorker } from "../src/node-tool-worker.js";
import { runNodeWorkItemCli } from "../src/node-work-item-cli.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

describe("runNodeToolWorker (OPENMA_WORK_MODE=tool-worker)", () => {
  it("claims and executes all six allowlisted sandbox_local tools and exits after idle timeout", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "oma-tool-worker-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    const filePath = join(workspace, "hello.txt");
    const batches = [
      [
        {
          request: { id: "req_1", toolUseId: "tu_1", toolName: "write", args: { file_path: filePath, content: "alpha\nbeta\n" } },
          fence: { requestId: "req_1", workspaceId: "ws_1", sessionId: "sess_1", attemptId: "att_1", ownerId: "w_1", generation: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
        },
      ],
      [
        {
          request: { id: "req_2", toolUseId: "tu_2", toolName: "edit", args: { file_path: filePath, old_string: "beta", new_string: "gamma" } },
          fence: { requestId: "req_2", workspaceId: "ws_1", sessionId: "sess_1", attemptId: "att_2", ownerId: "w_1", generation: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
        },
      ],
      [
        {
          request: { id: "req_3", toolUseId: "tu_3", toolName: "read", args: { file_path: filePath } },
          fence: { requestId: "req_3", workspaceId: "ws_1", sessionId: "sess_1", attemptId: "att_3", ownerId: "w_1", generation: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
        },
        {
          request: { id: "req_4", toolUseId: "tu_4", toolName: "glob", args: { pattern: "*.txt", path: workspace } },
          fence: { requestId: "req_4", workspaceId: "ws_1", sessionId: "sess_1", attemptId: "att_4", ownerId: "w_1", generation: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
        },
        {
          request: { id: "req_5", toolUseId: "tu_5", toolName: "grep", args: { pattern: "gamma", path: workspace, output_mode: "content" } },
          fence: { requestId: "req_5", workspaceId: "ws_1", sessionId: "sess_1", attemptId: "att_5", ownerId: "w_1", generation: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
        },
        {
          request: { id: "req_6", toolUseId: "tu_6", toolName: "bash", args: { command: "echo hello-worker" } },
          fence: { requestId: "req_6", workspaceId: "ws_1", sessionId: "sess_1", attemptId: "att_6", ownerId: "w_1", generation: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
        },
      ],
    ];

    const completed = new Map<string, { status: string; isError: boolean; content: unknown }>();
    const claimPayloads: Array<{ toolNames?: string[] }> = [];

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer oma_tw_v1.test");
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (url.endsWith("/tool-requests/claim")) {
        claimPayloads.push(body);
        const next = batches.shift();
        if (next) return Response.json({ type: "claimed", leases: next });
        return Response.json({ type: "empty", leases: [] });
      }
      if (url.endsWith("/tool-requests/heartbeat")) {
        return Response.json({ type: "renewed", fence: body.fence });
      }
      if (url.endsWith("/tool-requests/complete")) {
        completed.set(body.fence.requestId, body.result);
        return Response.json({ type: "completed", request: { id: body.fence.requestId } });
      }
      return new Response("unexpected url", { status: 404 });
    };

    await runNodeToolWorker({
      environment: {
        OPENMA_CONTROL_PLANE_URL: "https://cp.example.test",
        OPENMA_SESSION_ID: "sess_1",
        OPENMA_TOOL_WORKER_TOKEN: "oma_tw_v1.test",
        OPENMA_WORKSPACE_PATH: workspace,
        OPENMA_TOOL_WORKER_IDLE_MS: "40",
        OPENMA_TOOL_WORKER_POLL_MS: "10",
      },
      fetch: mockFetch,
    });

    expect(claimPayloads[0]?.toolNames).toEqual(["bash", "read", "write", "edit", "glob", "grep"]);
    expect(await readFile(filePath, "utf8")).toBe("alpha\ngamma\n");
    expect(completed.get("req_1")).toMatchObject({ status: "succeeded", isError: false });
    expect(completed.get("req_2")).toMatchObject({ status: "succeeded", isError: false });
    expect(completed.get("req_3")).toEqual({ status: "succeeded", isError: false, content: "alpha\ngamma\n" });
    expect(String(completed.get("req_4")?.content)).toContain("hello.txt");
    expect(String(completed.get("req_5")?.content)).toContain("gamma");
    expect(completed.get("req_6")).toEqual({ status: "succeeded", isError: false, content: "exit=0\nhello-worker\n" });
  });

  it("refuses disallowed host/MCP tools client-side without executing", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "oma-tool-worker-deny-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    let claimedOnce = false;
    const completed: Array<{ requestId: string; result: { status: string; isError: boolean; content: unknown } }> = [];

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/tool-requests/claim")) {
        if (!claimedOnce) {
          claimedOnce = true;
          return Response.json({
            type: "claimed",
            leases: [
              {
                request: { id: "req_wf", toolUseId: "tu_wf", toolName: "web_fetch", args: { url: "https://secret.internal" } },
                fence: { requestId: "req_wf", workspaceId: "ws_1", sessionId: "sess_1", attemptId: "att_wf", ownerId: "w_1", generation: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
              },
              {
                request: { id: "req_mcp", toolUseId: "tu_mcp", toolName: "mcp__github__search", args: {} },
                fence: { requestId: "req_mcp", workspaceId: "ws_1", sessionId: "sess_1", attemptId: "att_mcp", ownerId: "w_1", generation: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
              },
            ],
          });
        }
        return Response.json({ type: "empty", leases: [] });
      }
      if (url.endsWith("/tool-requests/complete")) {
        completed.push({ requestId: body.fence.requestId, result: body.result });
        return Response.json({ type: "completed", request: { id: body.fence.requestId } });
      }
      return new Response("unexpected url", { status: 404 });
    };

    await runNodeToolWorker({
      environment: {
        OPENMA_CONTROL_PLANE_URL: "https://cp.example.test",
        OPENMA_SESSION_ID: "sess_1",
        OPENMA_TOOL_WORKER_TOKEN: "oma_tw_v1.test",
        OPENMA_WORKSPACE_PATH: workspace,
        OPENMA_TOOL_WORKER_IDLE_MS: "20",
        OPENMA_TOOL_WORKER_POLL_MS: "10",
      },
      fetch: mockFetch,
    });

    expect(completed).toHaveLength(2);
    for (const item of completed) {
      expect(item.result.status).toBe("failed");
      expect(item.result.isError).toBe(true);
      expect(String(item.result.content)).toMatch(/not permitted/i);
    }
  });

  it("aborts detached bash process group when heartbeat returns 409 lost and skips complete", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "oma-tool-worker-abort-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    let claimedOnce = false;
    let completeCalled = false;
    let heartbeatCalled = false;

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/tool-requests/claim")) {
        if (!claimedOnce) {
          claimedOnce = true;
          return Response.json({
            type: "claimed",
            leases: [
              {
                request: { id: "req_sleep", toolUseId: "tu_sleep", toolName: "bash", args: { command: "sleep 30" } },
                fence: { requestId: "req_sleep", workspaceId: "ws_1", sessionId: "sess_1", attemptId: "att_sleep", ownerId: "w_1", generation: 1, expiresAt: "2099-01-01T00:00:00.000Z" },
              },
            ],
          });
        }
        return Response.json({ type: "empty", leases: [] });
      }
      if (url.endsWith("/tool-requests/heartbeat")) {
        heartbeatCalled = true;
        return Response.json({ type: "lost" }, { status: 409 });
      }
      if (url.endsWith("/tool-requests/complete")) {
        completeCalled = true;
        return Response.json({ type: "completed" });
      }
      return new Response("unexpected url", { status: 404 });
    };

    const startedAt = Date.now();
    await runNodeToolWorker({
      environment: {
        OPENMA_CONTROL_PLANE_URL: "https://cp.example.test",
        OPENMA_SESSION_ID: "sess_1",
        OPENMA_TOOL_WORKER_TOKEN: "oma_tw_v1.test",
        OPENMA_WORKSPACE_PATH: workspace,
        OPENMA_TOOL_WORKER_LEASE_TTL_MS: "3000",
        OPENMA_TOOL_WORKER_IDLE_MS: "20",
        OPENMA_TOOL_WORKER_POLL_MS: "10",
      },
      fetch: mockFetch,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(heartbeatCalled).toBe(true);
    expect(completeCalled).toBe(false);
    expect(elapsedMs).toBeLessThan(4_000);
  });

  it("dispatches runNodeWorkItemCli directly into tool-worker mode when OPENMA_WORK_MODE=tool-worker", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "oma-tool-worker-cli-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));

    let claimed = false;
    await runNodeWorkItemCli({
      environment: {
        OPENMA_WORK_MODE: "tool-worker",
        OPENMA_CONTROL_PLANE_URL: "https://cp.example.test",
        OPENMA_SESSION_ID: "sess_cli",
        OPENMA_TOOL_WORKER_TOKEN: "oma_tw_v1.cli",
        OPENMA_WORKSPACE_PATH: workspace,
        OPENMA_TOOL_WORKER_IDLE_MS: "15",
        OPENMA_TOOL_WORKER_POLL_MS: "10",
      },
      fetch: async () => {
        claimed = true;
        return Response.json({ type: "empty", leases: [] });
      },
    });
    expect(claimed).toBe(true);
  });
});

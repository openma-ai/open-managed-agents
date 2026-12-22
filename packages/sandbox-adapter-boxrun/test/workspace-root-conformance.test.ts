import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox-port-kit/workspace-root-conformance";
import { BOXRUN_DEFAULT_IMAGE } from "../src/boxrun";
import { createBoxRunV2Adapter } from "../src/v2";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const plan = {
  from: { image: BOXRUN_DEFAULT_IMAGE },
  egress: null,
  stores: [],
  outputs: { bindingId: "out", mountPath: "/mnt/session/outputs" as const },
  idleMs: 60_000,
  labels: { workspaceId: "ws", sessionId: "sess" },
};

function sse(stdout: string, exitCode = 0, stderr = ""): Response {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const blocks = [
    ...(stdout ? [`event: stdout\ndata: {"data":"${b64(stdout)}"}\n\n`] : []),
    ...(stderr ? [`event: stderr\ndata: {"data":"${b64(stderr)}"}\n\n`] : []),
    `event: exit\ndata: {"exit_code":${exitCode}}\n\n`,
  ];
  return new Response(blocks.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("BoxRun v2 ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "boxrun",
      async create({ observedWorkdir, probeExitCode }) {
        const execBodies: Array<{ args?: string[]; working_dir?: string }> = [];
        const files = new Map<string, Uint8Array>();
        let lastCmd = "";
        globalThis.fetch = vi.fn(async (input: URL | RequestInfo, init: RequestInit = {}) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith("/boxes") && init.method === "POST") {
            return Response.json({ box_id: "box-conf" });
          }
          if (url.pathname.endsWith("/exec") && init.method === "POST") {
            const body = JSON.parse(String(init.body)) as { args?: string[]; working_dir?: string };
            execBodies.push(body);
            lastCmd = body.args?.[1] ?? "";
            return Response.json({ execution_id: `exec-${execBodies.length}` });
          }
          if (url.pathname.endsWith("/output")) {
            if (lastCmd === "pwd") {
              return sse(observedWorkdir, probeExitCode ?? 0, probeExitCode ? "probe failed" : "");
            }
            return sse("", 0);
          }
          if (url.pathname.endsWith("/files") && init.method === "PUT") {
            const dir = url.searchParams.get("path") ?? "/";
            const tar = new Uint8Array(init.body as Uint8Array);
            const name = new TextDecoder().decode(tar.subarray(0, 100)).replace(/\0+$/u, "");
            const full = dir === "/" ? `/${name}` : `${dir}/${name}`;
            files.set(full, tar);
            return new Response(null, { status: 204 });
          }
          if (url.pathname.endsWith("/files")) {
            const target = url.searchParams.get("path") ?? "";
            const tar = files.get(target);
            return tar ? new Response(tar, { status: 200 }) : new Response("missing", { status: 404 });
          }
          if (init.method === "DELETE") return new Response(null, { status: 204 });
          return new Response("unexpected", { status: 404 });
        }) as typeof fetch;

        const adapter = createBoxRunV2Adapter({
          connection: { baseUrl: "http://boxrun/v1/default", executionTransport: "sse" },
        });
        const acquired = await adapter.lifecycle.acquire({
          scope,
          plan,
          signal: new AbortController().signal,
        });
        if (acquired === "gone") throw new Error("unexpected gone");
        return {
          sandbox: acquired.runtime,
          assertExecCwd(expectedRoot) {
            expect(execBodies.find((b) => b.args?.[1] === "true")?.working_dir).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(execBodies.some((b) => b.args?.[1]?.includes("'/oma'"))).toBe(true);
          },
        };
      },
    });
  });
});

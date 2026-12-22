import { InMemoryBlobStore } from "@open-managed-agents/blob-store/adapters/in-memory";
import { describe, expect, it, vi } from "vitest";
import { verifyWorkspaceRootConformance } from "@open-managed-agents/sandbox-port-kit/workspace-root-conformance";
import { createCloudflareBridgeV2Adapter } from "../src/v2";

const scope = { workspaceId: "ws", environmentId: "env", sessionId: "sess", workId: "work" };
const plan = {
  from: { image: "registry.example/runtime@sha256:fixed" },
  egress: null,
  stores: [],
  outputs: { bindingId: "out", mountPath: "/mnt/session/outputs" as const },
  idleMs: 60_000,
  labels: { workspaceId: "ws", sessionId: "sess" },
};

function sse(stdout: string, exitCode = 0, stderr = ""): Response {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  return new Response(
    `event: stdout\ndata: ${b64(stdout)}\n\nevent: stderr\ndata: ${b64(stderr)}\n\nevent: exit\ndata: {"exit_code":${exitCode}}\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("Cloudflare Bridge v2 ADR 0016 workspace-root conformance", () => {
  it("resolves WORKDIR, falls back to /workspace, initializes /oma, and rejects invalid probes", async () => {
    await verifyWorkspaceRootConformance({
      name: "cloudflare-sandbox-bridge",
      async create({ observedWorkdir, probeExitCode }) {
        const files = new Map<string, Uint8Array>();
        const execBodies: Array<{ argv?: string[]; cwd?: string }> = [];
        const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname === "/v1/sandbox" && method === "POST") {
            return Response.json({ id: "sb-conf" });
          }
          if (url.pathname.endsWith("/claim")) return new Response(null, { status: 204 });
          if (url.pathname.endsWith("/exec") && method === "POST") {
            const body = JSON.parse(String(init?.body)) as { argv?: string[]; cwd?: string };
            execBodies.push(body);
            if (body.argv?.[0] === "pwd") {
              return sse(observedWorkdir, probeExitCode ?? 0, probeExitCode ? "probe failed" : "");
            }
            return sse("", 0);
          }
          if (url.pathname.includes("/file/")) {
            const rel = decodeURIComponent(url.pathname.split("/file/")[1] ?? "");
            const full = `/${rel}`;
            if (method === "PUT") {
              files.set(full, new Uint8Array(init?.body as Uint8Array));
              return new Response(null, { status: 204 });
            }
            const value = files.get(full);
            return value ? new Response(value) : new Response("missing", { status: 404 });
          }
          if (method === "DELETE") return new Response(null, { status: 204 });
          return new Response("unexpected", { status: 404 });
        });

        const adapter = createCloudflareBridgeV2Adapter({
          baseUrl: "https://bridge.example.test",
          apiKey: "k",
          checkpointStore: new InMemoryBlobStore(),
          fetch,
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
            expect(execBodies.find((b) => b.argv?.[2] === "true")?.cwd).toBe(expectedRoot);
          },
          assertPlatformRootPrepared() {
            expect(execBodies.some((b) => b.argv?.[2]?.includes("'/oma'"))).toBe(true);
          },
        };
      },
    });
  });
});

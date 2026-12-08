// @ts-nocheck
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { buildTools, ToolFailureError } from "../../packages/agent-harness/src/tools";
import { resolvePinnedSubagent } from "../../packages/agent-harness/src/agent-snapshot";
import * as toolHttpFetch from "../../packages/agent-harness/src/tool-http-fetch";
import { TestSandbox } from "../../apps/agent/src/runtime/sandbox";
import type { AgentConfig } from "@open-managed-agents/shared";

function makeAgentConfig(overrides?: Partial<AgentConfig>): AgentConfig {
  return {
    id: "agent_test",
    name: "Test Agent",
    model: "claude-sonnet-4-6",
    system: "You are a test agent.",
    tools: [{ type: "agent_toolset_20260401" }],
    version: 1,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

const TOOL_EXEC_OPTS = {
  toolCallId: "tc_test",
  messages: [],
  abortSignal: undefined as any,
};

// Tool failures reject with ToolFailureError (#359) instead of resolving
// to a plain "Error: ..." result string, so harness loops can mark the
// tool result is_error. The model-facing text is unchanged; this helper
// unwraps it for the text assertions below.
async function failureText(promise: Promise<unknown>): Promise<string> {
  const err = await promise.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(ToolFailureError);
  return String(err);
}

function mockFetch(body = "<html>ok</html>", init?: Partial<ResponseInit>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status: 200, ...init })),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("web_fetch egress (rescoped #281)", () => {
  it("rejects disallowed host via guard before fetch", async () => {
    mockFetch();
    const tools = await buildTools(makeAgentConfig(), new TestSandbox(), {
      environmentConfig: {
        networking: { type: "limited", allowed_hosts: ["example.com"] },
      },
    });
    const result = await failureText(
      tools.web_fetch.execute({ url: "https://evil.com/page" }, TOOL_EXEC_OPTS),
    );
    expect(result).toMatch(/not allowed/i);
  });

  it("rejects redirect to disallowed host in limited mode", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.com/" },
        }),
      ),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox(), {
      environmentConfig: {
        networking: { type: "limited", allowed_hosts: ["example.com"] },
      },
    });
    const result = await failureText(
      tools.web_fetch.execute({ url: "https://example.com/redirect" }, TOOL_EXEC_OPTS),
    );
    expect(result).toMatch(/Error:.*not allowed/i);
  });

  it("fetches public URLs successfully via raw fallback", async () => {
    mockFetch("hello world");
    const tools = await buildTools(makeAgentConfig(), new TestSandbox());
    const result = await tools.web_fetch.execute(
      { url: "https://example.com/" },
      TOOL_EXEC_OPTS,
    );
    expect(result).toContain("hello world");
  });

  it("uses toMarkdown when configured", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("<html><body>Hi</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox(), {
      toMarkdown: async () => ({ format: "markdown", data: "# Hi\n\nConverted." }),
    });
    const result = await tools.web_fetch.execute(
      { url: "https://example.com/page" },
      TOOL_EXEC_OPTS,
    );
    expect(result).toContain("Converted.");
  });

  it("falls back to raw fetch when toMarkdown returns non-markdown", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("<html>raw</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox(), {
      toMarkdown: async () => ({ format: "text", data: "nope", error: "bad fmt" }),
    });
    const result = await tools.web_fetch.execute(
      { url: "https://example.com/bad-md" },
      TOOL_EXEC_OPTS,
    );
    expect(String(result)).toMatch(/markdown extraction unavailable/i);
    expect(String(result)).toContain("raw");
  });

  it("falls back when origin returns non-OK for toMarkdown path", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("gone", { status: 404 })),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox(), {
      toMarkdown: async () => ({ format: "markdown", data: "unused" }),
    });
    const result = await tools.web_fetch.execute(
      { url: "https://example.com/missing" },
      TOOL_EXEC_OPTS,
    );
    expect(String(result)).toMatch(/markdown extraction unavailable/i);
  });

  it("falls back when toMarkdown throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>x</html>", { status: 200 })),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox(), {
      toMarkdown: async () => {
        throw new Error("converter blew up");
      },
    });
    const result = await tools.web_fetch.execute(
      { url: "https://example.com/throw" },
      TOOL_EXEC_OPTS,
    );
    expect(String(result)).toMatch(/markdown extraction unavailable/i);
  });

  it("returns fetch error from raw fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("Timed out", "TimeoutError");
      }),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox());
    const result = await failureText(
      tools.web_fetch.execute({ url: "https://example.com/timeout" }, TOOL_EXEC_OPTS),
    );
    expect(result).toMatch(/^Error:/i);
    expect(String(result)).toMatch(/timed out/i);
  });

  it("respects max_length on markdown return", async () => {
    const long = "z".repeat(8000);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(long, { status: 200 })),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox());
    const result = await tools.web_fetch.execute(
      { url: "https://example.com/long", max_length: 500 },
      TOOL_EXEC_OPTS,
    );
    expect(String(result)).toContain("truncated to 500 chars");
  });

  it("summarizes large markdown with aux model", async () => {
    const auxModel = new MockLanguageModelV3({
      doGenerate: {
        content: [{ type: "text", text: "short summary" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 2, text: 2, reasoning: 0 },
        },
        warnings: [],
      },
    });
    const sandbox: any = {
      exec: async () => "exit=0\n",
      readFile: async () => "",
      writeFile: async () => "ok",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response("<html>big</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
      ),
    );
    const events: unknown[] = [];
    const tools = await buildTools(makeAgentConfig(), sandbox, {
      toMarkdown: async () => ({ format: "markdown", data: "x".repeat(6000) }),
      auxModel,
      auxModelInfo: { model_id: "aux-test" },
      broadcastEvent: (e) => events.push(e),
    });
    const result = await tools.web_fetch.execute(
      { url: "https://example.com/large" },
      TOOL_EXEC_OPTS,
    );
    const parsed = JSON.parse(String(result));
    expect(parsed.content).toBe("short summary");
    expect(parsed._meta.raw_at).toMatch(/^\/oma\/web\//);
    expect(events.some((e: any) => e.type === "aux.model_call" && e.status === "ok")).toBe(true);
  });

  it("returns truncated markdown when aux summarization fails", async () => {
    const auxModel = new MockLanguageModelV3({
      doGenerate: {
        content: [{ type: "text", text: "" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html></html>", { status: 200 })),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox(), {
      toMarkdown: async () => ({ format: "markdown", data: "y".repeat(6000) }),
      auxModel,
      auxModelInfo: { model_id: "aux-test" },
    });
    const result = await tools.web_fetch.execute(
      { url: "https://example.com/aux-fail" },
      TOOL_EXEC_OPTS,
    );
    const parsed = JSON.parse(String(result));
    expect(parsed._meta.summary_failed).toBe(true);
    expect(parsed.content.length).toBeGreaterThan(1000);
  });
});

describe("web_search timeouts and wiring", () => {
  it("returns timeout error when upstream hangs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return;
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => reject(signal.reason ?? new DOMException("Timed out", "TimeoutError")),
            { once: true },
          );
        }),
      ),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox());
    const result = await failureText(
      tools.web_search.execute(
        { query: "test query" },
        { ...TOOL_EXEC_OPTS, abortSignal: AbortSignal.timeout(80) },
      ),
    );
    expect(result).toMatch(/timed out/i);
  });

  it("DDG happy path parses results", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("duckduckgo.com/?")) {
          return new Response(`<html>vqd='99-88'</html>`, { status: 200 });
        }
        return new Response(
          "DDG.pageLayout.load('d',[{\"u\":\"https://r.example\",\"t\":\"Hit\",\"a\":\"<b>desc</b>\"}]);DDG.duckbar.load('x',[]);",
          { status: 200 },
        );
      }),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox());
    const result = await tools.web_search.execute({ query: "oma" }, TOOL_EXEC_OPTS);
    const parsed = JSON.parse(String(result));
    expect(parsed[0].url).toBe("https://r.example");
    expect(parsed[0].description).toBe("desc");
  });

  it("DDG reports missing VQD token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>no token</html>", { status: 200 })));
    const tools = await buildTools(makeAgentConfig(), new TestSandbox());
    const result = await failureText(tools.web_search.execute({ query: "x" }, TOOL_EXEC_OPTS));
    expect(result).toContain("failed to get search token");
  });

  it("DDG reports HTTP error on token fetch", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("err", { status: 503 })));
    const tools = await buildTools(makeAgentConfig(), new TestSandbox());
    const result = await failureText(tools.web_search.execute({ query: "x" }, TOOL_EXEC_OPTS));
    expect(result).toContain("DuckDuckGo error: 503");
  });

  it("DDG reports rate limiting", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("duckduckgo.com/?")) {
          return new Response(`vqd='1-2'`, { status: 200 });
        }
        return new Response("DDG.deep.anomalyDetectionBlock", { status: 200 });
      }),
    );
    const tools = await buildTools(makeAgentConfig(), new TestSandbox());
    const result = await failureText(tools.web_search.execute({ query: "x" }, TOOL_EXEC_OPTS));
    expect(result).toContain("rate limited");
  });

  it("Tavily returns error when API key missing", async () => {
    const tools = await buildTools(
      makeAgentConfig({ tools: [{ type: "web_search_tavily" }] }),
      new TestSandbox(),
    );
    const result = await tools.web_search.execute({ query: "q" }, TOOL_EXEC_OPTS);
    expect(result).toContain("TAVILY_API_KEY not configured");
  });

  it("Tavily maps API results", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            results: [{ title: "T", url: "https://t.example", content: "snippet" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const tools = await buildTools(
      makeAgentConfig({ tools: [{ type: "web_search_tavily" }] }),
      new TestSandbox(),
      { TAVILY_API_KEY: "tvly-test" },
    );
    const result = await tools.web_search.execute({ query: "find" }, TOOL_EXEC_OPTS);
    const parsed = JSON.parse(String(result));
    expect(parsed[0].snippet).toBe("snippet");
  });

  it("Tavily surfaces post errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const tools = await buildTools(
      makeAgentConfig({ tools: [{ type: "web_search_tavily" }] }),
      new TestSandbox(),
      { TAVILY_API_KEY: "tvly-test" },
    );
    const result = await failureText(tools.web_search.execute({ query: "q" }, TOOL_EXEC_OPTS));
    expect(result).toBe("Error: network down");
  });

  it("Tavily stringifies non-Error post failures", async () => {
    vi.spyOn(toolHttpFetch, "postTavilySearch").mockRejectedValueOnce("plain fail");
    const tools = await buildTools(
      makeAgentConfig({ tools: [{ type: "web_search_tavily" }] }),
      new TestSandbox(),
      { TAVILY_API_KEY: "tvly-test" },
    );
    const result = await failureText(tools.web_search.execute({ query: "q" }, TOOL_EXEC_OPTS));
    expect(result).toBe("Error: plain fail");
  });
});

describe("codemode wiring", () => {
  it("requires a configured QuickJS runtime", async () => {
    const agent = makeAgentConfig({
      tools: [{
        type: "agent_toolset_20260401",
        configs: [{ name: "codemode", enabled: true }],
      } as any],
    });
    await expect(buildTools(agent, new TestSandbox())).rejects.toThrow(
      "The codemode tool requires a configured remote QuickJS runtime",
    );
  });

  it("wires codemode with only executable host tools", async () => {
    let received: Array<{ name: string }> | undefined;
    const agent = makeAgentConfig({
      tools: [{
        type: "agent_toolset_20260401",
        configs: [
          { name: "codemode", enabled: true },
          { name: "bash", permission_policy: { type: "always_ask" } },
        ],
      } as any],
    });
    const tools = await buildTools(agent, new TestSandbox(), {
      codeMode: {
        createSandbox: (hostTools) => {
          received = hostTools as unknown as Array<{ name: string }>;
          return {
            execute: async () => ({ ok: true, output: [{ type: "text", text: "ok" }] }),
            close: async () => undefined,
          };
        },
      },
    });

    expect(tools.codemode).toBeDefined();
    await expect(tools.codemode.execute({ code: "text('ok')" }, TOOL_EXEC_OPTS)).resolves.toContain("ok");
    expect(received?.some((tool) => tool.name === "read")).toBe(true);
    expect(received?.some((tool) => tool.name === "bash")).toBe(false);
  });
});

describe("glob / grep default directory (ADR 0016)", () => {
  function recordingSandbox(root?: string) {
    const commands: string[] = [];
    const sandbox: any = {
      exec: async (cmd: string) => {
        commands.push(cmd);
        return "";
      },
      readFile: async () => "",
      writeFile: async () => "",
    };
    if (root) sandbox.resolveWorkspaceRoot = async () => root;
    return { sandbox, commands };
  }

  it("glob searches the sandbox working directory when no path is given", async () => {
    const { sandbox, commands } = recordingSandbox("/app");
    const tools = await buildTools(makeAgentConfig(), sandbox);
    await tools.glob.execute({ pattern: "*.ts" }, TOOL_EXEC_OPTS).catch(() => "");
    expect(commands.some((c) => c.includes("cd '/app'"))).toBe(true);
  });

  it("grep falls back to the default workspace root when the sandbox resolves none", async () => {
    const { sandbox, commands } = recordingSandbox();
    const tools = await buildTools(makeAgentConfig(), sandbox);
    await tools.grep.execute({ pattern: "needle" }, TOOL_EXEC_OPTS).catch(() => "");
    expect(commands.some((c) => c.includes("/workspace"))).toBe(true);
  });
});

describe("web_fetch & web_search domain restrictions and limited environment (#294 & #296)", () => {
  it("web_fetch enforces allowed_domains, blocked_domains, and fast-fails blocked redirects during toMarkdown", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://blocked.example.com/secret" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const tools = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [
              {
                name: "web_fetch",
                allowed_domains: ["docs.example.com"],
              },
            ],
          } as any,
        ],
      }),
      new TestSandbox(),
      {
        toMarkdown: async () => ({ format: "markdown", data: "unused" }),
        environmentConfig: {
          networking: { type: "limited", allowed_hosts: ["*.example.com"] },
        },
      },
    );

    // Disallowed before fetch
    const preErr = await failureText(
      tools.web_fetch.execute({ url: "https://other.example.com/a" }, TOOL_EXEC_OPTS),
    );
    expect(preErr).toMatch(/url_not_allowed/);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Allowed host redirects to disallowed host -> fast-fails without second raw fetch
    const redirectErr = await failureText(
      tools.web_fetch.execute({ url: "https://sub.docs.example.com/start" }, TOOL_EXEC_OPTS),
    );
    expect(redirectErr).toMatch(/url_not_allowed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("web_search (DDG) enforces limited allowed_hosts, tool allowed_domains (with path prefix), blocked_domains, and empty allowed_hosts", async () => {
    const ddgResults = [
      { t: "Docs API", u: "https://docs.example.com/api/v1", a: "ok" },
      { t: "Docs Evil Prefix", u: "https://docs.example.com/api-evil/x", a: "nope" },
      { t: "Apex", u: "https://example.com/api/v1", a: "apex not matched by *.example.com" },
      { t: "Blocked Sub", u: "https://secret.docs.example.com/api/x", a: "blocked" },
      { t: "Other Host", u: "https://other.org/api", a: "outside" },
    ];
    const fetchSpy = vi.spyOn(toolHttpFetch, "fetchWebSearchGet").mockImplementation(async (url) => {
      if (url.startsWith("https://duckduckgo.com/")) {
        return new Response(`vqd='4-123456'`, { status: 200 });
      }
      return new Response(
        `DDG.pageLayout.load('d',${JSON.stringify(ddgResults)});DDG.duckbar.load()`,
        { status: 200 },
      );
    });

    // Empty allowed_hosts yields [] without calling DDG
    const emptyEnvTools = await buildTools(makeAgentConfig(), new TestSandbox(), {
      environmentConfig: {
        networking: { type: "limited", allowed_hosts: [] },
      },
    });
    expect(await emptyEnvTools.web_search.execute({ query: "test" }, TOOL_EXEC_OPTS)).toBe("[]");
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // Combined limited allowed_hosts + tool allowed_domains with path prefix + blocked_domains
    const filteredTools = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [
              {
                name: "web_search",
                allowed_domains: ["docs.example.com/api"],
                blocked_domains: ["secret.docs.example.com"],
              },
            ],
          } as any,
        ],
      }),
      new TestSandbox(),
      {
        environmentConfig: {
          networking: { type: "limited", allowed_hosts: ["*.example.com"] },
        },
      },
    );
    const out = JSON.parse(
      String(await filteredTools.web_search.execute({ query: "docs", max_results: 5 }, TOOL_EXEC_OPTS)),
    );
    expect(out).toEqual([
      { title: "Docs API", url: "https://docs.example.com/api/v1", description: "ok" },
    ]);

    // Unrestricted environment does not filter by allowed_hosts
    const unrestrictedTools = await buildTools(makeAgentConfig(), new TestSandbox(), {
      environmentConfig: { networking: { type: "unrestricted" } },
    });
    const allOut = JSON.parse(
      String(await unrestrictedTools.web_search.execute({ query: "all", max_results: 10 }, TOOL_EXEC_OPTS)),
    );
    expect(allOut).toHaveLength(5);
  });

  it("web_search (Tavily) enforces limited allowed_hosts, empty allowed_hosts, and tool domain lists", async () => {
    const capturedPayloads: Array<Record<string, unknown>> = [];
    const postSpy = vi.spyOn(toolHttpFetch, "postTavilySearch").mockImplementation(async (body) => {
      capturedPayloads.push(JSON.parse(body));
      return new Response(
        JSON.stringify({
          results: [
            { title: "Allowed", url: "https://docs.example.com/guide/1", content: "yes" },
            { title: "Wrong Path", url: "https://docs.example.com/blog/1", content: "no" },
            { title: "Outside", url: "https://evil.org/guide/1", content: "no" },
          ],
        }),
        { status: 200 },
      );
    });

    // Empty allowed_hosts returns [] without contacting Tavily
    const emptyTools = await buildTools(
      makeAgentConfig({ tools: [{ type: "web_search_tavily" } as any] }),
      new TestSandbox(),
      {
        TAVILY_API_KEY: "tvly-test",
        environmentConfig: { networking: { type: "limited", allowed_hosts: [] } },
      },
    );
    expect(await emptyTools.web_search.execute({ query: "q" }, TOOL_EXEC_OPTS)).toBe("[]");
    expect(postSpy).toHaveBeenCalledTimes(0);

    // Tool allowed_domains with path suffix passes include_domains and filters strictly on response
    const tools = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [{ name: "web_search", allowed_domains: ["docs.example.com/guide"] }],
          } as any,
          { type: "web_search_tavily" } as any,
        ],
      }),
      new TestSandbox(),
      {
        TAVILY_API_KEY: "tvly-test",
        environmentConfig: { networking: { type: "limited", allowed_hosts: ["*.example.com"] } },
      },
    );
    const out = JSON.parse(
      String(await tools.web_search.execute({ query: "q" }, TOOL_EXEC_OPTS)),
    );
    expect(capturedPayloads[0]?.include_domains).toEqual(["docs.example.com"]);
    expect(out).toEqual([
      { title: "Allowed", url: "https://docs.example.com/guide/1", snippet: "yes" },
    ]);
  });

  it("web_search (Anthropic web_search_20250305) forwards allowedDomains / blockedDomains / userLocation and fails closed on empty allowed_hosts", async () => {
    // Empty allowed_hosts replaces server tool with local empty-results tool
    const emptyTools = await buildTools(
      makeAgentConfig({ tools: [{ type: "web_search_20250305" } as any] }),
      new TestSandbox(),
      {
        environmentConfig: { networking: { type: "limited", allowed_hosts: [] } },
      },
    );
    expect(await emptyTools.web_search.execute({ query: "anything" }, TOOL_EXEC_OPTS)).toBe("[]");

    // Limited environment without explicit tool allowed_domains derives allowedDomains from allowed_hosts
    const limitedDerived = await buildTools(
      makeAgentConfig({ tools: [{ type: "web_search_20250305" } as any] }),
      new TestSandbox(),
      {
        environmentConfig: {
          networking: { type: "limited", allowed_hosts: ["api.example.com", "*.docs.org"] },
        },
      },
    );
    expect((limitedDerived.web_search as any).args).toMatchObject({
      allowedDomains: ["api.example.com", "docs.org"],
    });

    // Tool allowed_domains + user_location forwarded to Anthropic provider tool
    const withAllowed = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [
              {
                name: "web_search",
                allowed_domains: ["docs.example.com/en"],
                user_location: { type: "approximate", country: "US", city: "SF" },
              },
            ],
          } as any,
          { type: "web_search_20250305" } as any,
        ],
      }),
      new TestSandbox(),
      {
        environmentConfig: {
          networking: { type: "limited", allowed_hosts: ["*.example.com"] },
        },
      },
    );
    expect((withAllowed.web_search as any).args).toMatchObject({
      allowedDomains: ["docs.example.com/en"],
      userLocation: { type: "approximate", country: "US", city: "SF" },
    });

    // Unrestricted environment forwards blockedDomains
    const withBlocked = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [{ name: "web_search", blocked_domains: ["spam.example.org"] }],
          } as any,
          { type: "web_search_20250305" } as any,
        ],
      }),
      new TestSandbox(),
      {
        environmentConfig: { networking: { type: "unrestricted" } },
      },
    );
    expect((withBlocked.web_search as any).args).toMatchObject({
      blockedDomains: ["spam.example.org"],
    });
  });

  it("CF resolvePinnedSubagent narrows child web_fetch/web_search allowed_domains (intersect) and blocked_domains (union)", () => {
    const parent = makeAgentConfig({
      id: "agent_parent",
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [
            { name: "web_fetch", allowed_domains: ["example.com", "other.org"] },
            { name: "web_search", blocked_domains: ["bad1.org"] },
          ],
        } as any,
      ],
      multiagent: {
        type: "multiagent_20261001",
        advisor: { type: "disabled" },
        workflows: { type: "disabled" },
        subagents: {
          type: "enabled",
          inline_agents: { type: "disabled" },
          predefined_agents: [
            {
              id: "agent_child",
              name: "Child",
              model: "claude-sonnet-4-6",
              system: "Child",
              version: 1,
              mcp_servers: [],
              skills: [],
              tools: [
                {
                  type: "agent_toolset_20260401",
                  configs: [
                    { name: "web_fetch", allowed_domains: ["docs.example.com", "third.net"] },
                    { name: "web_search", blocked_domains: ["bad2.org"] },
                  ],
                },
              ],
            } as any,
          ],
        },
      } as any,
    });

    const child = resolvePinnedSubagent(parent, "agent_child");
    const toolset = child.tools.find((t: any) => t.type === "agent_toolset_20260401") as any;
    expect(toolset.configs.find((c: any) => c.name === "web_fetch")).toMatchObject({
      allowed_domains: ["docs.example.com"],
    });
    expect(toolset.configs.find((c: any) => c.name === "web_search")).toMatchObject({
      blocked_domains: ["bad1.org", "bad2.org"],
    });
  });

  it("handles toolset enable/disable defaults, inline web_search config, empty allowed_domains, and user_location-only web_fetch", async () => {
    // Explicit enabled: false disables default tool; omitted enabled respects default_config.enabled
    const disabledTools = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            default_config: { enabled: false },
            configs: [
              { name: "web_fetch" },
              { name: "read", enabled: true },
              { name: "write", enabled: false },
            ],
          } as any,
        ],
      }),
      new TestSandbox(),
    );
    expect(disabledTools.read).toBeDefined();
    expect(disabledTools.web_fetch).toBeUndefined();
    expect(disabledTools.write).toBeUndefined();

    // web_fetch config with user_location only (no domain filters) & omitted enabled in default-enabled toolset
    mockFetch("plain ok");
    const locOnlyTools = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [
              { name: "web_fetch", user_location: { type: "approximate", country: "US" } },
              { name: "bash", enabled: false },
              { name: "browser" },
            ],
          } as any,
        ],
      }),
      new TestSandbox(),
    );
    expect(locOnlyTools.bash).toBeUndefined();
    expect(locOnlyTools.browser).toBeUndefined();
    expect(
      await locOnlyTools.web_fetch.execute({ url: "https://example.com/" }, TOOL_EXEC_OPTS),
    ).toContain("plain ok");

    // Inline web_search_20250305 config (no toolset config) with empty allowed_domains -> emptySearchTool
    const emptyInline = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [{ name: "web_search", enabled: true }],
          } as any,
          { type: "web_search_20250305", allowed_domains: [] } as any,
        ],
      }),
      new TestSandbox(),
    );
    expect(await emptyInline.web_search.execute({ query: "q" }, TOOL_EXEC_OPTS)).toBe("[]");

    // Unrestricted web_search_20250305 without domain filters or user_location
    const plainAnthropic = await buildTools(
      makeAgentConfig({
        tools: [{ type: "web_search_20250305" } as any],
      }),
      new TestSandbox(),
    );
    expect(plainAnthropic.web_search).toBeDefined();
  });

  it("web_search (Anthropic web_search_20250305) handles combined allowed+blocked domains and limited+blocked domains", async () => {
    // allowed_domains + blocked_domains: drops blocked & invalid entries; all filtered out -> emptySearchTool
    const allFiltered = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [
              {
                name: "web_search",
                allowed_domains: ["blocked.example.com", "not a valid domain!"],
                blocked_domains: ["blocked.example.com"],
              },
            ],
          } as any,
          { type: "web_search_20250305" } as any,
        ],
      }),
      new TestSandbox(),
    );
    expect(await allFiltered.web_search.execute({ query: "q" }, TOOL_EXEC_OPTS)).toBe("[]");

    // Limited environment allowed_hosts + tool blocked_domains (host-level blocked dropped, path-level blocked kept, invalid blocked ignored)
    const limitedWithBlocked = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [
              {
                name: "web_search",
                blocked_domains: [
                  "drop.example.com",
                  "keep.example.com/private",
                  "invalid domain!",
                ],
              },
            ],
          } as any,
          { type: "web_search_20250305" } as any,
        ],
      }),
      new TestSandbox(),
      {
        environmentConfig: {
          networking: {
            type: "limited",
            allowed_hosts: ["drop.example.com", "keep.example.com"],
          },
        },
      },
    );
    expect((limitedWithBlocked.web_search as any).args).toMatchObject({
      allowedDomains: ["keep.example.com"],
    });

    // Limited environment with undefined allowed_hosts fails closed
    const limitedUndefinedHosts = await buildTools(
      makeAgentConfig({ tools: [{ type: "web_search_20250305" } as any] }),
      new TestSandbox(),
      {
        environmentConfig: {
          networking: { type: "limited" },
        },
      },
    );
    expect(await limitedUndefinedHosts.web_search.execute({ query: "q" }, TOOL_EXEC_OPTS)).toBe("[]");
  });

  it("web_search (Tavily) handles limited allowed_hosts, blocked_domains, invalid allowed_domains, and non-array responses", async () => {
    const capturedPayloads: Array<Record<string, unknown>> = [];
    vi.spyOn(toolHttpFetch, "postTavilySearch").mockImplementation(async (body) => {
      capturedPayloads.push(JSON.parse(body));
      if (capturedPayloads.length === 1) {
        return new Response(JSON.stringify({ answer: "raw-no-results-array" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          results: [
            { title: "Keep", url: "https://api.example.com/ok", content: "ok" },
            { title: "Blocked", url: "https://deny.example.com/x", content: "no" },
          ],
        }),
        { status: 200 },
      );
    });

    // Limited allowed_hosts + blocked_domains (host-level + path-level) + non-array response
    const limitedTavily = await buildTools(
      makeAgentConfig({
        tools: [
          {
            type: "agent_toolset_20260401",
            configs: [
              {
                name: "web_search",
                blocked_domains: ["deny.example.com", "api.example.com/secret"],
              },
            ],
          } as any,
          { type: "web_search_tavily" } as any,
        ],
      }),
      new TestSandbox(),
      {
        TAVILY_API_KEY: "tvly-test",
        environmentConfig: {
          networking: {
            type: "limited",
            allowed_hosts: ["api.example.com", "deny.example.com"],
          },
        },
      },
    );
    const rawOut = await limitedTavily.web_search.execute({ query: "q1" }, TOOL_EXEC_OPTS);
    expect(JSON.parse(String(rawOut))).toEqual({ answer: "raw-no-results-array" });
    expect(capturedPayloads[0]).toMatchObject({
      include_domains: ["api.example.com", "deny.example.com"],
      exclude_domains: ["deny.example.com"],
    });

    // Invalid allowed_domains produces no include_domains, and response filtering still applies
    const invalidAllowedTavily = await buildTools(
      makeAgentConfig({
        tools: [
          { type: "web_search_tavily", allowed_domains: ["not a valid domain!"] } as any,
        ],
      }),
      new TestSandbox(),
      { TAVILY_API_KEY: "tvly-test" },
    );
    const filteredOut = await invalidAllowedTavily.web_search.execute({ query: "q2" }, TOOL_EXEC_OPTS);
    expect(capturedPayloads[1]?.include_domains).toBeUndefined();
    expect(JSON.parse(String(filteredOut))).toEqual([]);

    // Unparseable legacy allowed_hosts + path-only blocked_domains leaves both include_domains & exclude_domains unset
    const legacyPatternsTavily = await buildTools(
      makeAgentConfig({
        tools: [
          { type: "web_search_tavily", blocked_domains: ["api.example.com/secret"] } as any,
        ],
      }),
      new TestSandbox(),
      {
        TAVILY_API_KEY: "tvly-test",
        environmentConfig: {
          networking: { type: "limited", allowed_hosts: ["https://bad-legacy"] },
        },
      },
    );
    await legacyPatternsTavily.web_search.execute({ query: "q3" }, TOOL_EXEC_OPTS);
    expect(capturedPayloads[2]?.include_domains).toBeUndefined();
    expect(capturedPayloads[2]?.exclude_domains).toBeUndefined();
  });

  it("filters MCP servers by limited allowed_hosts while preserving stdio error and targeted MCP matching", async () => {
    // Stdio server passes host filter and still surfaces harness-in-sandbox error
    await expect(
      buildTools(
        makeAgentConfig({
          mcp_servers: [{ name: "local", type: "stdio", command: "echo" } as any],
        }),
        new TestSandbox(),
        {
          environmentConfig: {
            networking: { type: "limited", allowed_hosts: [], allow_mcp_servers: false },
          },
        },
      ),
    ).rejects.toThrow(/requires a harness-in-sandbox runtime/);

    // Under limited + allow_mcp_servers: false, only URL servers matching allowed_hosts are connected
    const seenServers: string[] = [];
    const fakeMcpBinding: any = {
      fetch: vi.fn(async (req: Request) => {
        seenServers.push(req.headers.get("x-oma-mcp-server") ?? "");
        return new Response("upstream unavailable", { status: 500 });
      }),
    };
    await buildTools(
      makeAgentConfig({
        mcp_servers: [
          { name: "allowed_srv", type: "url", url: "https://mcp.example.com/sse" },
          { name: "blocked_srv", type: "url", url: "https://evil.example.org/sse" },
        ],
      }),
      new TestSandbox(),
      {
        tenantId: "t1",
        sessionId: "s1",
        mcpBinding: fakeMcpBinding,
        environmentConfig: {
          networking: {
            type: "limited",
            allowed_hosts: ["mcp.example.com"],
            allow_mcp_servers: false,
          },
        },
      },
    );
    expect(seenServers.length).toBeGreaterThan(0);
    expect(seenServers.every((s) => s === "allowed_srv")).toBe(true);

    // Targeted MCP call matches allowed server only
    seenServers.length = 0;
    await buildTools(
      makeAgentConfig({
        mcp_servers: [
          { name: "allowed_srv", type: "url", url: "https://mcp.example.com/sse" },
          { name: "blocked_srv", type: "url", url: "https://evil.example.org/sse" },
        ],
      }),
      new TestSandbox(),
      {
        tenantId: "t1",
        sessionId: "s1",
        mcpBinding: fakeMcpBinding,
        environmentConfig: {
          networking: {
            type: "limited",
            allowed_hosts: ["mcp.example.com"],
            allow_mcp_servers: false,
          },
        },
      },
      { targetToolName: "mcp__allowed_srv__ping" },
    );
    expect(seenServers.length).toBeGreaterThan(0);
    expect(seenServers.every((s) => s === "allowed_srv")).toBe(true);
  });
});

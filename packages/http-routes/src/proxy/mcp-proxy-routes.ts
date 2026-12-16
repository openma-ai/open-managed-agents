import { selectMcpToolRequest } from "./mcp-tool-filter";
import { Hono, type Context, type Env } from "hono";
import { bindAccessLossHooks, mcpRequestBodyText } from "@open-managed-agents/mcp-access-loss";
import { bufferRequestBody, type ReplayableBody } from "./forward";
import { forwardMcpProxyTarget } from "./mcp-proxy-forward";
import type { McpProxyPorts } from "./mcp-proxy-ports";
import { resolveMcpProxyTarget, type McpProxyTargetRequest } from "./mcp-proxy-target";
import { captureMcpProxyCall } from "./mcp-receipt-capture";

export interface McpProxyRequest extends McpProxyTargetRequest {
  method: string;
  headers: Headers;
  /** Read only once the target resolves: a refused call is not buffered. */
  body: () => Promise<ReplayableBody>;
  /** The caller's lifecycle signal, if the host exposes one. */
  signal?: AbortSignal | null;
  callerKind: "http" | "rpc-mcp";
  /** Execution / work attribution when authenticated by a sandbox or Work token. */
  executionId?: string | null;
}

/**
 * The MCP gateway (design §0.7): validate (Session, server) and resolve its
 * credential, then forward with that credential injected. Every refusal is
 * the same 403, so a caller cannot tell a missing Session from an
 * undeclared server or a missing credential.
 */
export async function forwardMcpProxyRequest(
  ports: McpProxyPorts,
  request: McpProxyRequest,
): Promise<Response> {
  const target = await resolveMcpProxyTarget(ports, request);
  if (target === null) return Response.json({ error: "forbidden" }, { status: 403 });
  const body = await request.body();
  const toolset = target.toolSelection?.tools.find(tool => tool.type === "mcp_toolset" && tool.mcp_server_name === request.serverName);
  const selection = target.toolSelection !== undefined && toolset !== undefined
    && (toolset.default_config?.enabled === false || toolset.configs?.some(tool => tool.enabled === false))
    ? selectMcpToolRequest(body, target.toolSelection, request.serverName) : undefined;
  if (selection?.response !== undefined) return selection.response;
  const scope = { workspaceId: request.workspaceId, sessionId: request.sessionId, serverName: request.serverName };
  const hooks = ports.accessLoss === undefined
    ? undefined
    : await bindAccessLossHooks(ports.accessLoss, { ...scope, requestBody: mcpRequestBodyText(body) });
  const usedUpstreamTokens: string[] = [];
  if (target.upstreamToken) usedUpstreamTokens.push(target.upstreamToken);
  const requestBody = selection?.body ?? body;

  const executeForward = () => forwardMcpProxyTarget(ports, {
    workspaceId: request.workspaceId,
    target,
    method: request.method,
    headers: request.headers,
    body: requestBody,
    signal: request.signal,
    audit: { sessionId: request.sessionId, serverName: request.serverName, callerKind: request.callerKind },
    ...(hooks !== undefined && { onFinal: (result) => hooks.onFinal(result) }),
    onUpstreamToken: (token) => { usedUpstreamTokens.push(token); },
  });

  let adapterCallSeq = 0;
  const response = ports.receipts === undefined
    ? await executeForward()
    : await captureMcpProxyCall({
        store: ports.receipts,
        log: ports.log,
        workspaceId: request.workspaceId,
        sessionId: request.sessionId,
        executionId: request.executionId ?? null,
        serverName: request.serverName,
        callerKind: request.callerKind,
        method: request.method,
        requestHeaders: request.headers,
        requestBody,
        signal: request.signal,
        getUsedUpstreamTokens: () => usedUpstreamTokens,
        forward: executeForward,
        callUpstreamTool: async (toolInput, callSignal) => {
          const forwardHeaders = new Headers({
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          });
          const mcpSessionId = request.headers.get("mcp-session-id");
          if (mcpSessionId) forwardHeaders.set("mcp-session-id", mcpSessionId);
          const protocolVersion = request.headers.get("mcp-protocol-version");
          if (protocolVersion) forwardHeaders.set("mcp-protocol-version", protocolVersion);
          const subResponse = await forwardMcpProxyTarget(ports, {
            workspaceId: request.workspaceId,
            target,
            method: "POST",
            headers: forwardHeaders,
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: `oma-adapter-${++adapterCallSeq}`,
              method: "tools/call",
              params: { name: toolInput.name, arguments: toolInput.arguments },
            }),
            signal: callSignal ?? request.signal,
            audit: { sessionId: request.sessionId, serverName: request.serverName, callerKind: request.callerKind },
            onUpstreamToken: (token) => { usedUpstreamTokens.push(token); },
          });
          return {
            status: subResponse.status,
            bodyText: await subResponse.text(),
            contentType: subResponse.headers.get("content-type"),
          };
        },
      });
  return selection === undefined ? response : selection.filterResponse(response);
}

/**
 * `/:sessionId/:serverName`, mounted under `/v1/oma/mcp-proxy`. The parent
 * middleware authenticates the caller (workspace API key or the sandbox
 * bearer, through sandbox-gateway) and sets `tenant_id`; the workspace is
 * never taken from the request itself.
 */
export function createMcpProxyRoutes<E extends Env>(
  portsFor: (workspaceId: string, context: Context<E>) => McpProxyPorts | Promise<McpProxyPorts>,
) {
  const routes = new Hono<E>();
  routes.all("/:sessionId/:serverName", async (context) => {
    const vars = context.var as {
      tenant_id?: string;
      auth_credential?: { type?: string; workId?: string };
    };
    const workspaceId = vars.tenant_id;
    if (!workspaceId) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const request = context.req.raw;
    const executionId = vars.auth_credential?.type === "environment_work_session"
      && typeof vars.auth_credential.workId === "string"
      ? vars.auth_credential.workId
      : null;
    return forwardMcpProxyRequest(await portsFor(workspaceId, context), {
      workspaceId,
      sessionId: context.req.param("sessionId"),
      serverName: context.req.param("serverName"),
      method: request.method,
      headers: request.headers,
      body: () => bufferRequestBody(request),
      signal: request.signal,
      callerKind: "http",
      executionId,
    });
  });
  return routes;
}

export interface McpProxyBinding {
  fetch(request: Request): Promise<Response>;
}

/**
 * The in-process counterpart of the HTTP route, for a host-side harness:
 * the caller is the platform's own code (a service binding or a direct
 * call), so the workspace, Session and server ride on `x-oma-*` headers
 * instead of an authenticated path. Those headers never reach the upstream.
 */
export function createMcpProxyBinding(
  portsFor: (workspaceId: string) => McpProxyPorts | Promise<McpProxyPorts>,
): McpProxyBinding {
  return {
    async fetch(request) {
      const workspaceId = request.headers.get("x-oma-tenant");
      const sessionId = request.headers.get("x-oma-session");
      const serverName = request.headers.get("x-oma-mcp-server");
      const agent = rosterMemberHeaders(request.headers);
      if (!workspaceId || !sessionId || !serverName || agent === "invalid") {
        return Response.json({ error: "forbidden" }, { status: 403 });
      }
      return forwardMcpProxyRequest(await portsFor(workspaceId), {
        workspaceId,
        sessionId,
        serverName,
        ...(agent !== undefined && { agent }),
        method: request.method,
        headers: request.headers,
        body: () => bufferRequestBody(request),
        signal: request.signal,
        callerKind: "rpc-mcp",
        executionId: request.headers.get("x-oma-execution-id") ?? null,
      });
    },
  };
}

/** `x-oma-agent-id` and `x-oma-agent-version` name a pinned roster member;
 * they come together, and the version is a positive integer. */
function rosterMemberHeaders(headers: Headers): { id: string; version: number } | undefined | "invalid" {
  const id = headers.get("x-oma-agent-id");
  const version = headers.get("x-oma-agent-version");
  if (id === null && version === null) return undefined;
  if (id === null || version === null || !/^\d+$/.test(version) || Number(version) < 1) return "invalid";
  return { id, version: Number(version) };
}

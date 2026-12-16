import { Hono, type Context, type Env } from "hono";
import type { McpReceiptStore } from "./mcp-receipt-store";

export interface McpReceiptStorageAuthContext {
  readonly tenantId: string;
  readonly sessionId: string;
  readonly sandboxSession?: {
    readonly workspaceId: string;
    readonly sessionId: string;
  };
  readonly authCredential?: {
    readonly type: string;
    readonly sessionId?: string;
  };
}

export interface McpReceiptStorageHandlerOptions {
  /** Store backing session-scoped raw MCP receipts. */
  readonly store: McpReceiptStore;
  /** Verify workspace-level callers (API keys / user sessions) actually own
   * `sessionId` in `workspaceId`. Sandbox / Work tokens are already scoped to
   * one Session by `sandboxSession` / `authCredential`. */
  readonly verifyWorkspaceSession?: (input: {
    readonly workspaceId: string;
    readonly sessionId: string;
  }) => Promise<boolean>;
}

function decodeRelativeSegments(rawPath: string): string[] | null {
  const segments: string[] = [];
  for (const part of rawPath.split("/")) {
    if (part === "") continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\u0000")) {
      return null;
    }
    segments.push(decoded);
  }
  return segments;
}

function parseByteRange(header: string, size: number): { start: number; end: number; length: number } | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return "invalid";
  let start: number;
  let end: number;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return "invalid";
    end = Math.min(end, size - 1);
  }
  if (size === 0 || start >= size || end < start) return "invalid";
  return { start, end, length: end - start + 1 };
}

function fileResponseHeaders(meta: {
  readonly size: number;
  readonly modTime: string;
  readonly contentType: string;
  readonly sha256: string | null;
}): Headers {
  const headers = new Headers();
  headers.set("content-type", meta.contentType);
  headers.set("content-length", String(meta.size));
  headers.set("accept-ranges", "bytes");
  headers.set("x-oma-size", String(meta.size));
  headers.set("x-oma-mod-time", meta.modTime);
  if (meta.sha256) headers.set("x-oma-sha256", meta.sha256);
  headers.set("cache-control", "no-store");
  return headers;
}

async function authorizeReceiptStorage(
  auth: McpReceiptStorageAuthContext,
  verifyWorkspaceSession?: McpReceiptStorageHandlerOptions["verifyWorkspaceSession"],
): Promise<boolean> {
  if (!auth.tenantId || !auth.sessionId) return false;

  if (auth.sandboxSession !== undefined) {
    return auth.sandboxSession.sessionId === auth.sessionId
      && auth.sandboxSession.workspaceId === auth.tenantId;
  }

  if (auth.authCredential?.type === "environment_work_session") {
    return auth.authCredential.sessionId === auth.sessionId;
  }

  if (verifyWorkspaceSession !== undefined) {
    return verifyWorkspaceSession({ workspaceId: auth.tenantId, sessionId: auth.sessionId });
  }

  // Fail closed when neither a session-scoped token nor a session verifier is present.
  return false;
}

/**
 * Shared read-only Sandbox File API handler for `/v1/oma/storage/sessions/:sessionId/objects/mcp-receipts*`.
 *
 * Compatible with both `rclone-oma` (`?prefix=...`, `HEAD`, `GET`, HTTP `Range`)
 * and the in-sandbox `acp-sandbox` receipt mirror. Enforces strict tenant &
 * session isolation and rejects all write methods with 403.
 */
export async function handleMcpReceiptStorageRequest(
  input: {
    readonly method: string;
    readonly relativeParts: readonly string[];
    readonly prefixQuery?: string;
    readonly rangeHeader?: string | null;
    readonly auth: McpReceiptStorageAuthContext;
  },
  options: McpReceiptStorageHandlerOptions,
): Promise<Response> {
  const allowed = await authorizeReceiptStorage(input.auth, options.verifyWorkspaceSession);
  if (!allowed) return Response.json({ error: "Sandbox session scope mismatch" }, { status: 403 });

  const method = input.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return Response.json({ error: "Read-only storage" }, { status: 403 });
  }

  const scope = { workspaceId: input.auth.tenantId, sessionId: input.auth.sessionId };
  const relativePath = input.relativeParts.join("/");

  if (method === "GET" && input.prefixQuery !== undefined) {
    const prefixParts = decodeRelativeSegments(input.prefixQuery);
    if (prefixParts === null) return Response.json({ error: "Unsafe prefix" }, { status: 400 });
    const targetDir = [...input.relativeParts, ...prefixParts].join("/");
    const entries = await options.store.listDirectory(scope, targetDir);
    if (entries === null) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json({ entries });
  }

  if (relativePath === "") {
    const entries = await options.store.listDirectory(scope, "");
    return Response.json({ entries: entries ?? [] });
  }

  if (method === "HEAD") {
    const meta = await options.store.headFile(scope, relativePath);
    if (!meta) return Response.json({ error: "Not found" }, { status: 404 });
    return new Response(null, { status: 200, headers: fileResponseHeaders(meta) });
  }

  const file = await options.store.getFile(scope, relativePath);
  if (!file) return Response.json({ error: "Not found" }, { status: 404 });

  if (input.rangeHeader) {
    const range = parseByteRange(input.rangeHeader, file.size);
    if (range === "invalid") {
      const headers = fileResponseHeaders(file);
      headers.set("content-range", `bytes */${file.size}`);
      return new Response(null, { status: 416, headers });
    }
    const slice = file.bytes.subarray(range.start, range.end + 1);
    const headers = fileResponseHeaders(file);
    headers.set("content-range", `bytes ${range.start}-${range.end}/${file.size}`);
    headers.set("content-length", String(range.length));
    return new Response(slice as unknown as BodyInit, { status: 206, headers });
  }

  return new Response(file.bytes as unknown as BodyInit, {
    status: 200,
    headers: fileResponseHeaders(file),
  });
}

/**
 * Mountable Hono route bundle for `/v1/oma/storage` serving read-only
 * `mcp-receipts` objects (used by Node control plane; Cloudflare's
 * `sandbox-storage.ts` delegates its `mcp-receipts` root to
 * {@link handleMcpReceiptStorageRequest}).
 */
export function createMcpReceiptStorageRoutes<E extends Env>(
  optionsFor: (workspaceId: string, context: Context<E>) => McpReceiptStorageHandlerOptions | Promise<McpReceiptStorageHandlerOptions>,
) {
  const routes = new Hono<E>();
  const handler = async (c: Context<E>) => {
    const tenantId = (c.var as { tenant_id?: string }).tenant_id;
    if (!tenantId) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const sessionId = c.req.param("sessionId") ?? "";
    const marker = "/objects/";
    const markerIdx = c.req.path.indexOf(marker);
    const wildcard = markerIdx < 0 ? "" : c.req.path.slice(markerIdx + marker.length);
    const parts = decodeRelativeSegments(wildcard);
    if (parts === null || parts.length === 0) {
      return Response.json({ error: "Invalid storage path" }, { status: 400 });
    }

    // Read-only rejection for rclone directory ops under /objects/directories/mcp-receipts/...
    if (parts[0] === "directories" && parts[1] === "mcp-receipts") {
      return Response.json({ error: "Read-only storage" }, { status: 403 });
    }

    if (parts[0] !== "mcp-receipts") {
      return Response.json({ error: "Storage path denied" }, { status: 403 });
    }

    const vars = c.var as {
      sandbox_session?: { workspaceId: string; sessionId: string };
      auth_credential?: { type: string; sessionId?: string };
    };
    const options = await optionsFor(tenantId, c);
    return handleMcpReceiptStorageRequest(
      {
        method: c.req.method,
        relativeParts: parts.slice(1),
        prefixQuery: c.req.query("prefix"),
        rangeHeader: c.req.header("range") ?? null,
        auth: {
          tenantId,
          sessionId,
          ...(vars.sandbox_session !== undefined ? { sandboxSession: vars.sandbox_session } : {}),
          ...(vars.auth_credential !== undefined ? { authCredential: vars.auth_credential } : {}),
        },
      },
      options,
    );
  };

  routes.all("/sessions/:sessionId/objects/mcp-receipts", handler);
  routes.all("/sessions/:sessionId/objects/mcp-receipts/*", handler);
  routes.all("/sessions/:sessionId/objects/directories/*", handler);
  return routes;
}

// Sessions routes — runtime-agnostic mount over the SessionRouter.
//
// CF wires SessionRouter = CfSessionRouter (DO RPC); Node wires
// SessionRouter = NodeSessionRouter (in-process registry + SQL log +
// hub). Routes here never know about SessionDO bindings, R2, or
// node:fs — those concerns live in the runtime adapters and the
// optional CF-only callbacks in `deps`.
//
// The complex session-create flow (GitHub fast-path
// token mint, refreshProviderCredentialsForSession, R2 file copy on
// resource attach, R2 outputs cascade-delete) is plumbed through
// optional `deps.lifecycle` hooks so the package can stay environment-
// neutral while preserving CF wire shape.

import { Hono } from "hono";
import { nanoid } from "nanoid";
import type { Context } from "hono";
import {
  formatTrajectory,
  generateFileId,
  generateEventId,
  guessSessionOutputMime,
  parseTrajectoryFormat,
  TRAJECTORY_FORMATS,
} from "@open-managed-agents/shared";
import type {
  AgentConfig,
  ContentBlock,
  CredentialConfig,
  EnvironmentConfig,
  SessionEvent,
  SessionResource,
  Trajectory,
  UserMessageEvent,
} from "@open-managed-agents/shared";
import {
  SessionArchivedError,
  SessionMemoryStoreMaxExceededError,
  SessionNotFoundError,
  SessionResourceMaxExceededError,
  SessionResourceNotFoundError,
} from "@open-managed-agents/sessions-store";
import { loadRuntimeAgentSnapshot } from "@open-managed-agents/managed-agents-adapters-runtime";
import type { SessionRouter, SessionInitParams } from "@open-managed-agents/session-runtime";
import { settleOnlyBatchRejection, wireEventsFromPage } from "@open-managed-agents/session-runtime/settle-batch";
import type { RouteServicesArg } from "../types";
import { resolveServices } from "../types";
import { createSseStream } from "./sse-stream";

interface Vars {
  Variables: { tenant_id: string; user_id?: string };
}

const ALLOWED_EVENT_TYPES = new Set<string>([
  "user.message",
  "user.interrupt",
  "user.tool_confirmation",
  "user.custom_tool_result",
  "user.tool_result",
  "user.define_outcome",
]);

interface BlobObjectListing {
  filename: string;
  size_bytes: number;
  uploaded_at: string;
  media_type: string;
}

export interface OutputsAdapter {
  /** Listing for GET /v1/sessions/:id/outputs. */
  list(tenantId: string, sessionId: string): Promise<BlobObjectListing[] | null>;
  /** Streaming download for GET /v1/sessions/:id/outputs/:filename. */
  read(
    tenantId: string,
    sessionId: string,
    filename: string,
  ): Promise<{
    body: ReadableStream<Uint8Array> | ArrayBuffer;
    size: number;
    contentType: string;
  } | null>;
  /** Cascade-delete on session DELETE — best-effort. */
  deleteAll(tenantId: string, sessionId: string): Promise<void>;
}

export interface SessionCreateAdmissionDecisionLike {
  type: "admitted" | "invalid_request" | "rate_limited" | "payment_required" | "admission_denied";
  message?: string;
  balanceCents?: number;
  status?: number;
  body?: Record<string, unknown>;
}

/**
 * Convert a `SessionCreateAdmissionDecision` into an HTTP `{ status, body }`
 * rejection suitable for `SessionLifecycleHooks.preCreateGate` (or `null` when
 * admitted). Preserves custom status and JSON body for `admission_denied`.
 */
export function sessionCreateDecisionToHttpRejection(
  decision: SessionCreateAdmissionDecisionLike,
): { status: number; body: Record<string, unknown> } | null {
  if (decision.type === "admitted") return null;
  if (decision.type === "invalid_request") {
    return {
      status: 400,
      body: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: decision.message ?? "Invalid session create request",
        },
      },
    };
  }
  if (decision.type === "rate_limited") {
    return {
      status: 429,
      body: { error: decision.message ?? "Rate limit exceeded" },
    };
  }
  if (decision.type === "payment_required") {
    return {
      status: 402,
      body: {
        error: decision.message ?? "Session creation refused",
        balance_cents: decision.balanceCents ?? 0,
      },
    };
  }
  const status =
    typeof decision.status === "number"
    && Number.isInteger(decision.status)
    && decision.status >= 400
    && decision.status <= 599
      ? decision.status
      : 429;
  return {
    status,
    body: decision.body ?? {
      type: "error",
      error: {
        type: "admission_denied",
        message: decision.message ?? "Session creation denied",
      },
    },
  };
}

export interface SessionLifecycleHooks {
  /** Optional pre-create admission gate. Returns null to proceed;
   *  { status, body } to short-circuit. Hosted charging does not live
   *  here; generic admission ports arrive via #428 / #433. */
  preCreateGate?: (input: {
    tenantId: string;
    agentId: string;
    environmentId: string;
    isLocalRuntime: boolean;
  }) => Promise<{ status: number; body: unknown } | null>;
  /** Optional generic pre-turn admission hook for the legacy /v1/oma events
   *  route. Returns null to proceed; { status, body } to short-circuit with
   *  the hook's own response. The official /v1/sessions events route uses
   *  the SessionEventsApplicationService work-admission port instead. */
  preTurnGate?: (input: {
    tenantId: string;
    sessionId: string;
    agentId: string;
    environmentId: string;
    isLocalRuntime: boolean;
  }) => Promise<{ status: number; body: unknown } | null>;
  /** Refresh provider-tagged credentials for the given vault set + return
   *  any session.warning events to inject. CF: refreshProviderCredentialsForSession.
   *  Node: returns []. */
  refreshSessionCredentials?: (input: {
    tenantId: string;
    agentId: string;
    vaultIds: string[];
  }) => Promise<SessionEvent[]>;
  /** GitHub binding fast-path: per-repo, mint a fresh installation token
   *  + return the matching vault id to attach. */
  githubBindingFastPath?: (input: {
    tenantId: string;
    repoUrl: string;
  }) => Promise<{ token: string; vaultId: string } | null>;
  /** Per-session daily-cap + per-minute rate-limit on session create. */
  preCreateRateLimit?: (input: {
    tenantId: string;
  }) => Promise<{ status: number; body: unknown } | null>;
  /** Best-effort daemon dispose forward (CF RuntimeRoom). Called on DELETE. */
  notifyDaemonDispose?: (input: {
    runtimeId: string;
    sessionId: string;
  }) => Promise<void>;
  /** Resolve {file_id} ContentBlocks to inline base64 + return mount ids
   *  for the sandbox. CF: reads bytes from FILES_BUCKET. Node: returns
   *  blocks unchanged (file_id resolution lands in the Node port later). */
  resolveFileIds?: (input: {
    tenantId: string;
    blocks: ContentBlock[];
  }) => Promise<{ blocks: ContentBlock[]; mountFileIds: string[] }>;
  /** Copy a file from the global filesBlob into a per-session scope on
   *  POST /v1/sessions resources. CF: R2 copy. Node: filesystem copy
   *  or alias. */
  cloneSessionFile?: (input: {
    tenantId: string;
    sessionId: string;
    sourceFileId: string;
  }) => Promise<{
    fileId: string;
    filename: string;
    mediaType: string;
    sizeBytes: number;
  } | null>;
  fileExists?: (input: {
    tenantId: string;
    fileId: string;
  }) => Promise<boolean>;
  /** Delete a session's blob storage (R2 prefix or local files) on
   *  session DELETE. */
  cascadeDeleteFiles?: (input: {
    tenantId: string;
    sessionId: string;
  }) => Promise<void>;
  /** Promote a sandbox path to a first-class file_id (POST /sessions/:id/files). */
  promoteSandboxFile?: (input: {
    tenantId: string;
    sessionId: string;
    sandboxPath: string;
    filename: string;
    mediaType: string;
    downloadable: boolean;
    bytes: ArrayBuffer;
  }) => Promise<unknown>;
}

export interface SessionRoutesDeps {
  services: RouteServicesArg;
  /** Per-request SessionRouter — CF resolves per-tenant; Node returns
   *  the singleton router built at process start. */
  router: SessionRouter | ((c: Context) => SessionRouter);
  /** Environment lookup for session create. Returns the snapshot the
   *  runtime needs at /init. */
  loadEnvironment?: (input: {
    tenantId: string;
    environmentId: string;
  }) => Promise<EnvironmentConfig | null>;
  /** Local-runtime sentinel — cloud sessions require explicit env_id. */
  localRuntimeEnvId?: string;
  /** Vault credential bundling for /init. Both runtimes read from
   *  services.credentials but we keep it pluggable for future variants. */
  fetchVaultCredentials?: (input: {
    tenantId: string;
    vaultIds: string[];
  }) => Promise<Array<{ vault_id: string; credentials: CredentialConfig[] }>>;
  /** Outputs surface — CF wraps R2; Node wraps the local FS in
   *  outputsRoot. Null disables /outputs routes. */
  outputs?: OutputsAdapter | null;
  /** Optional debug-token gate for POST /v1/sessions/:id/__debug_recovery__.
   *  When unset the route 404s. */
  debugRecoveryToken?: string;
  /** CF lifecycle hooks (refresh, fast-path, etc.). All
   *  optional — Node leaves them undefined and the package degrades
   *  gracefully (no-op). */
  lifecycle?: SessionLifecycleHooks;
  /** Optional fallback for `/v1/oma/sessions/:id/trajectory` when the session
   *  lives in the official Managed Sessions store instead of legacy sessions. */
  loadManagedTrajectory?: (input: {
    tenantId: string;
    sessionId: string;
  }) => Promise<{ trajectory: Trajectory; totalCostUsd?: number } | null>;
}

function resolveRouter(
  arg: SessionRouter | ((c: Context) => SessionRouter),
  c: Context,
): SessionRouter {
  return typeof arg === "function" ? arg(c) : arg;
}

function mapSessionError(c: Context, err: unknown): Response {
  if (err instanceof SessionNotFoundError) return c.json({ error: "Session not found" }, 404);
  if (err instanceof SessionResourceNotFoundError) return c.json({ error: "Resource not found" }, 404);
  if (err instanceof SessionArchivedError) return c.json({ error: err.message }, 409);
  if (err instanceof SessionResourceMaxExceededError) return c.json({ error: err.message }, 400);
  if (err instanceof SessionMemoryStoreMaxExceededError) return c.json({ error: err.message }, 422);
  throw err;
}

function snapshotToSessionAgent(
  agentId: string,
  snapshot: AgentConfig | import("@open-managed-agents/shared").RuntimeAgentConfig | null,
): Record<string, unknown> {
  if (!snapshot) return { type: "agent", id: agentId, version: 1 };
  const multiagent = snapshot.multiagent;
  return {
    type: "agent",
    id: agentId,
    version: snapshot.version ?? 1,
    name: snapshot.name,
    model: snapshot.model,
    system: snapshot.system,
    description: snapshot.description,
    tools: snapshot.tools,
    skills: snapshot.skills ?? [],
    mcp_servers: snapshot.mcp_servers ?? [],
    multiagent: multiagent ? {
      type: multiagent.type,
      advisor: multiagent.advisor,
      workflows: multiagent.workflows,
      subagents: multiagent.subagents.type === "disabled" ? { type: "disabled" } : {
        type: "enabled",
        inline_agents: multiagent.subagents.inline_agents,
        predefined_agents: multiagent.subagents.predefined_agents.map((member) =>
          "model" in member ? snapshotToSessionAgent(member.id, member) : { type: "agent", id: member.id, version: member.version }),
      },
    } : null,
  };
}

function toApiSession(row: {
  id: string;
  tenant_id?: string;
  agent_id: string;
  agent_snapshot?: AgentConfig | null;
  environment_id?: string;
  environment_snapshot?: EnvironmentConfig | null;
  title?: string | null;
  vault_ids?: string[] | null;
  metadata?: Record<string, unknown> | null;
  status: string;
  created_at: string;
  updated_at?: string | null;
  archived_at?: string | null;
  terminated_at?: string | null;
}): Record<string, unknown> {
  const {
    tenant_id: _t,
    agent_id,
    agent_snapshot,
    environment_snapshot: _es,
    title,
    vault_ids,
    metadata,
    ...rest
  } = row;
  const createdMs = Date.parse(row.created_at);
  const terminatedMs = row.terminated_at ? Date.parse(row.terminated_at) : null;
  const refMs = terminatedMs ?? Date.now();
  const durationSeconds = Number.isFinite(createdMs)
    ? Math.max(0, Math.round((refMs - createdMs) / 1000))
    : undefined;
  return {
    ...rest,
    type: "session" as const,
    title: title ?? null,
    agent_id,
    agent: snapshotToSessionAgent(agent_id, agent_snapshot ?? null),
    vault_ids: vault_ids ?? [],
    metadata: metadata ?? {},
    resources: [] as unknown[],
    outcome_evaluations: [] as unknown[],
    usage: {} as Record<string, unknown>,
    stats: durationSeconds !== undefined ? { duration_seconds: durationSeconds } : {},
  };
}

export function buildSessionRoutes(deps: SessionRoutesDeps) {
  const app = new Hono<Vars>();

  // ── Create ────────────────────────────────────────────────────────────
  app.post("/", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const t = c.var.tenant_id;

    if (deps.lifecycle?.preCreateRateLimit) {
      const r = await deps.lifecycle.preCreateRateLimit({ tenantId: t });
      if (r) return c.json(r.body as object, r.status as 429);
    }

    const body = await c.req.json<{
      agent: string | { id: string; version?: number };
      environment_id?: string;
      environment?: string | { id: string };
      title?: string;
      vault_ids?: string[];
      resources?: Array<{
        type: "file" | "memory_store" | "github_repository" | "github_repo" | "env" | "env_secret";
        file_id?: string;
        memory_store_id?: string;
        mount_path?: string;
        local_path?: string;
        access?: "read_write" | "read_only";
        instructions?: string;
        url?: string;
        repo_url?: string;
        authorization_token?: string;
        checkout?: { type?: string; name?: string; sha?: string };
        name?: string;
        value?: string;
      }>;
    }>();

    const agentId = typeof body.agent === "string" ? body.agent : body.agent?.id;
    const wrappedEnv =
      typeof body.environment === "string" ? body.environment : body.environment?.id;
    if (!agentId) return c.json({ error: "agent is required" }, 400);

    const memCount = (body.resources ?? []).filter((r) => r.type === "memory_store").length;
    if (memCount > 8) {
      return c.json({ error: "Maximum 8 memory_store resources per session" }, 422);
    }

    for (const r of body.resources ?? []) {
      if (
        (r.type === "github_repository" || r.type === "github_repo") &&
        typeof r.local_path === "string" &&
        r.local_path.trim()
      ) {
        const localPath = r.local_path.trim();
        if (!isAbsoluteHostPath(localPath)) {
          return c.json({ error: "local_path must be an absolute filesystem path" }, 400);
        }
      }
    }

    const seenStores = new Set<string>();
    for (const r of body.resources ?? []) {
      if (r.type === "memory_store" && r.memory_store_id) {
        if (seenStores.has(r.memory_store_id)) {
          return c.json(
            { error: `Duplicate memory_store resource: ${r.memory_store_id}` },
            422,
          );
        }
        seenStores.add(r.memory_store_id);
      }
    }

    const agentSnapshot = await loadRuntimeAgentSnapshot(services.agents, t, agentId);
    if (!agentSnapshot) return c.json({ error: "Agent not found" }, 404);

    const agentIsLocalRuntime = !!agentSnapshot.runtime_binding;

    let envId = body.environment_id ?? wrappedEnv;
    if (!envId && agentIsLocalRuntime) {
      envId = deps.localRuntimeEnvId ?? "env_local_runtime";
    }

    if (deps.lifecycle?.preCreateGate) {
      const gate = await deps.lifecycle.preCreateGate({
        tenantId: t,
        agentId,
        environmentId: envId ?? "",
        isLocalRuntime: agentIsLocalRuntime,
      });
      if (gate) {
        const status =
          Number.isInteger(gate.status) && gate.status >= 400 && gate.status <= 599
            ? gate.status
            : 429;
        return c.json(gate.body as object, status as 429);
      }
    }

    if (!envId) {
      return c.json({ error: "environment_id is required for cloud agents" }, 400);
    }

    const envSnap = deps.loadEnvironment
      ? await deps.loadEnvironment({ tenantId: t, environmentId: envId })
      : null;
    if (!agentIsLocalRuntime && !envSnap) {
      return c.json({ error: "Environment not found" }, 404);
    }
    const vaultIds = body.vault_ids ?? [];

    // GitHub fast-path: pre-mint installation tokens for unbound repo refs.
    const fastPathTokens = new Map<string, string>();
    if (deps.lifecycle?.githubBindingFastPath && body.resources?.length) {
      for (const res of body.resources) {
        if (
          (res.type === "github_repository" || res.type === "github_repo") &&
          (res.url || res.repo_url) &&
          !res.authorization_token
        ) {
          const repoUrl = res.url || res.repo_url!;
          const fast = await deps.lifecycle.githubBindingFastPath({
            tenantId: t,
            repoUrl,
          });
          if (fast) {
            fastPathTokens.set(repoUrl, fast.token);
            if (!vaultIds.includes(fast.vaultId)) vaultIds.push(fast.vaultId);
          }
        }
      }
    }

    const refreshEvents = deps.lifecycle?.refreshSessionCredentials
      ? await deps.lifecycle.refreshSessionCredentials({
          tenantId: t,
          agentId,
          vaultIds,
        })
      : [];

    const vaultCreds = deps.fetchVaultCredentials
      ? await deps.fetchVaultCredentials({ tenantId: t, vaultIds })
      : [];

    // Build initial resource inputs (non-file).
    const nonFileInputs: Array<{
      type: "memory_store" | "github_repository" | "env";
      [k: string]: unknown;
    }> = [];
    for (const res of body.resources ?? []) {
      if (res.type === "memory_store" && res.memory_store_id) {
        nonFileInputs.push({
          type: "memory_store",
          memory_store_id: res.memory_store_id,
          mount_path: res.mount_path,
          access: res.access === "read_only" ? "read_only" : "read_write",
          instructions:
            typeof res.instructions === "string"
              ? res.instructions.slice(0, 4096)
              : undefined,
        });
      } else if (
        (res.type === "github_repository" || res.type === "github_repo") &&
        (res.url || res.repo_url)
      ) {
        const repoUrl = res.url || res.repo_url!;
        nonFileInputs.push({
          type: "github_repository",
          url: repoUrl,
          repo_url: repoUrl,
          mount_path: res.mount_path || "/workspace",
          ...(typeof res.local_path === "string" && res.local_path.trim()
            ? { local_path: res.local_path.trim() }
            : {}),
          checkout: res.checkout,
        });
      } else if ((res.type === "env" || res.type === "env_secret") && res.name && res.value) {
        nonFileInputs.push({ type: "env", name: res.name });
      }
    }

    let session;
    let createdResources: Array<{ id: string; type: string; resource: SessionResource }>;
    try {
      const result = await services.sessions.create({
        tenantId: t,
        agentId,
        environmentId: envId,
        title: body.title ?? "",
        vaultIds,
        agentSnapshot: agentSnapshot as AgentConfig,
        environmentSnapshot: envSnap ?? undefined,
        resources: nonFileInputs as never,
      });
      session = result.session;
      createdResources = result.resources as never;
    } catch (err) {
      return mapSessionError(c, err);
    }
    const sessionId = session.id;

    // Init the runtime layer (DO PUT /init or Node warm + init events).
    const initParams: SessionInitParams = {
      agentId,
      environmentId: envId,
      title: body.title ?? "",
      tenantId: t,
      vaultIds,
      agentSnapshot: agentSnapshot as AgentConfig,
      environmentSnapshot: envSnap ?? undefined,
      vaultCredentials: vaultCreds,
      initEvents: refreshEvents,
    };
    await router.init(sessionId, initParams).catch((err) => {
      console.warn(`[sessions] router.init failed for ${sessionId}:`, err);
    });

    // File resource cloning (per-session R2 copy / FS link).
    if (deps.lifecycle?.cloneSessionFile) {
      for (const res of body.resources ?? []) {
        if (res.type === "file" && res.file_id) {
          const cloned = await deps.lifecycle.cloneSessionFile({
            tenantId: t,
            sessionId,
            sourceFileId: res.file_id,
          });
          if (cloned) {
            try {
              const added = await services.sessions.addResource({
                tenantId: t,
                sessionId,
                resource: {
                  type: "file",
                  file_id: cloned.fileId,
                  mount_path: res.mount_path,
                } as never,
              });
              createdResources.push(added as never);
            } catch (err) {
              return mapSessionError(c, err);
            }
          }
        }
      }
    }

    const response: Record<string, unknown> = { ...toApiSession(session as never) };
    if (createdResources.length > 0) {
      response.resources = createdResources.map((r) => r.resource);
    }
    return c.json(response, 201);
  });

  // ── List / Get / Update / Archive / Delete ────────────────────────────
  app.get("/", async (c) => {
    const services = resolveServices(deps.services, c);
    const agentIdFilter = c.req.query("agent_id") || undefined;
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 50;
    const cursor = c.req.query("cursor") ?? c.req.query("page");
    const q = c.req.query("q") ?? undefined;
    const includeArchived = c.req.query("include_archived") === "true";

    // status: session lifecycle filter (idle | running | rescheduling |
    // terminated). Whitelist strictly — unknown value is a 400, NOT a
    // silent fallback. Mirrors the agents-route pattern; allowing arbitrary
    // strings here would mask client bugs.
    const statusRaw = c.req.query("status");
    let status: "idle" | "running" | "rescheduling" | "terminated" | undefined;
    if (statusRaw !== undefined) {
      if (
        statusRaw === "idle" ||
        statusRaw === "running" ||
        statusRaw === "rescheduling" ||
        statusRaw === "terminated"
      ) {
        status = statusRaw;
      } else {
        return c.json(
          {
            error: {
              type: "invalid_request_error",
              code: "invalid_status",
              message: `Invalid status '${statusRaw}'; expected one of idle|running|rescheduling|terminated.`,
            },
          },
          400,
        );
      }
    }

    const page = await services.sessions.listPage({
      tenantId: c.var.tenant_id,
      agentId: agentIdFilter,
      limit,
      cursor: cursor ?? undefined,
      includeArchived,
      ...(status ? { status } : {}),
      ...(q ? { q } : {}),
    });
    return c.json({
      data: page.items.map((row) => toApiSession(row as never)),
      ...(page.nextCursor ? { next_page: page.nextCursor, next_cursor: page.nextCursor } : {}),
    });
  });

  app.get("/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const response: Record<string, unknown> = { ...toApiSession(sess as never) };
    const live = await router.getFullStatus(id);
    if (live) {
      response.status = live.status;
      response.usage = live.usage;
      if (live.outcome_evaluations) response.outcome_evaluations = live.outcome_evaluations;
      if (live.resources) response.resources = live.resources;
    }
    return c.json(response);
  });

  app.post("/:id/archive", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      const sess = await services.sessions.archive({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
      });
      return c.json(toApiSession(sess as never));
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.post("/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    const body = await c.req.json<{
      title?: string;
      metadata?: Record<string, unknown>;
    }>();
    try {
      const updated = await services.sessions.update({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
        title: body.title,
        metadata: body.metadata,
      });
      return c.json(toApiSession(updated as never));
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.delete("/:id", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);

    // Best-effort runtime teardown — never blocks the row delete.
    await router.destroy(id).catch(() => undefined);

    // Local-runtime daemon dispose.
    const rid = (sess as unknown as { agent_snapshot?: { runtime_binding?: { runtime_id?: string } } })
      .agent_snapshot?.runtime_binding?.runtime_id;
    if (rid && deps.lifecycle?.notifyDaemonDispose) {
      await deps.lifecycle
        .notifyDaemonDispose({ runtimeId: rid, sessionId: id })
        .catch(() => undefined);
    }

    try {
      await services.sessions.delete({ tenantId: t, sessionId: id });
    } catch (err) {
      return mapSessionError(c, err);
    }

    if (deps.lifecycle?.cascadeDeleteFiles) {
      await deps.lifecycle
        .cascadeDeleteFiles({ tenantId: t, sessionId: id })
        .catch((err) => console.warn("[sessions] cascade-delete failed:", err));
    }

    return c.json({ type: "session_deleted", id });
  });

  // ── Events ────────────────────────────────────────────────────────────
  app.post("/:id/events", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    if ((sess as unknown as { archived_at?: string | null }).archived_at) {
      return c.json({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Session is archived and cannot receive new events",
        },
      }, 409);
    }
    if ((sess as unknown as { terminated_at?: string | null }).terminated_at
      || (sess as unknown as { status?: string }).status === "terminated") {
      return c.json({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "Session is terminated and cannot receive new events",
        },
      }, 409);
    }
    const body = await c.req.json<{ events: SessionEvent[] }>();
    if (!Array.isArray(body.events) || body.events.length === 0) {
      return c.json({ error: "events array is required" }, 400);
    }
    for (const ev of body.events) {
      if (!ALLOWED_EVENT_TYPES.has(ev.type)) {
        return c.json({ error: `Unsupported event type: ${ev.type}` }, 400);
      }
    }

    // Official CMA settle-only window is enforced by SessionDO / Node managed
    // accept (requires_action / budget_reached → 400 for user.message, t307u).
    // Events are appended one by one below, so validate the whole batch first:
    // a mixed batch (e.g. [user.interrupt, user.message]) during
    // requires_action must not persist the interrupt and only then 400 the
    // message. This also keeps the settle-only 400 ahead of the admission hook.
    const needsBatchSettleCheck =
      (body.events.length > 1 &&
        body.events.some((ev) => ev.type === "user.message") &&
        body.events.some((ev) => ev.type !== "user.message")) ||
      // The admission hook below must not pre-empt the settle-only 400 for a
      // lone user.message on CF (where preTurnGate is wired).
      (deps.lifecycle?.preTurnGate !== undefined &&
        body.events.some((ev) => ev.type === "user.message"));
    if (needsBatchSettleCheck) {
      const recent = await router.getEvents(id, { order: "desc", limit: 200 });
      const reject = settleOnlyBatchRejection(
        wireEventsFromPage([...recent.data].reverse()),
        body.events as unknown as Array<{ type?: string }>,
      );
      if (reject !== null) {
        return c.json({ type: "error", error: { type: "invalid_request_error", message: reject } }, 400);
      }
    }

    // Optional host admission hook for existing-session turns on the legacy
    // /v1/oma route. Anything but a pure interrupt can wake or continue
    // runtime work. Official /v1/sessions events use the SessionEvents
    // application work-admission port.
    if (deps.lifecycle?.preTurnGate && body.events.some((ev) => ev.type !== "user.interrupt")) {
      const sessionRow = sess as unknown as {
        agent_id?: string;
        environment_id?: string;
        agent_snapshot?: { runtime_binding?: unknown };
      };
      const environment = deps.loadEnvironment && sessionRow.environment_id
        ? await deps.loadEnvironment({ tenantId: t, environmentId: sessionRow.environment_id })
        : null;
      const gate = await deps.lifecycle.preTurnGate({
        tenantId: t,
        sessionId: id,
        agentId: sessionRow.agent_id ?? "",
        environmentId: sessionRow.environment_id ?? "",
        isLocalRuntime:
          sessionRow.agent_snapshot?.runtime_binding != null ||
          environment?.config?.type === "self_hosted",
      });
      if (gate) return c.json(gate.body as object, gate.status as 400);
    }

    for (const ev of body.events) {
      let outgoing: SessionEvent = ev;
      if (
        (ev.type === "user.message" || ev.type === "user.custom_tool_result") &&
        deps.lifecycle?.resolveFileIds
      ) {
        const e = ev as { content?: ContentBlock[] };
        if (Array.isArray(e.content)) {
          try {
            const { blocks, mountFileIds } = await deps.lifecycle.resolveFileIds({
              tenantId: t,
              blocks: e.content,
            });
            outgoing = {
              ...ev,
              content: blocks,
              ...(mountFileIds.length > 0 ? { _mount_file_ids: mountFileIds } : {}),
            } as SessionEvent;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return c.json({ error: `file_id resolution failed: ${msg}` }, 400);
          }
        }
      }
      const result = await router.appendEvent(id, outgoing);
      if (result.status >= 400) {
        return new Response(result.body, {
          status: result.status,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return c.body(null, 202);
  });

  // ── Messages convenience (one-shot user.message + stream) ─────────────
  app.post("/:id/messages", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const body = await c.req
      .json<{ content: string | ContentBlock[] }>()
      .catch(() => ({ content: "" as string | ContentBlock[] }));
    const content: ContentBlock[] = typeof body.content === "string"
      ? [{ type: "text", text: body.content } as ContentBlock]
      : Array.isArray(body.content) ? body.content : [];
    if (content.length === 0) {
      return c.json({ error: "content is required (string or ContentBlock[])" }, 400);
    }
    const userMessageId = generateEventId();
    const ev = {
      type: "user.message",
      id: userMessageId,
      content,
    } as unknown as UserMessageEvent;

    // /messages is OMA-only sugar (Anthropic spec doesn't have it). Always
    // open the underlying stream with chunks admitted so the in-turn matcher
    // below sees the full chunk lifecycle and the SDK's onText/onThinking
    // hooks fire. **Open the stream BEFORE appending the user.message** —
    // post-stream-split the default streamEvents doesn't replay history,
    // so a user.message broadcast before the stream attaches would be
    // lost and inTurn would never trigger.
    const handle = await router.streamEvents(id, { include: ["chunks"] });
    const append = await router.appendEvent(id, ev);
    if (append.status >= 400) {
      handle.close();
      return new Response(append.body, {
        status: append.status,
        headers: { "content-type": "application/json" },
      });
    }
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let inTurn = false;
        let closed = false;
        const closeOnce = () => {
          if (closed) return;
          closed = true;
          handle.close();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
        try {
          for await (const frame of handle) {
            let parsed: { type?: string; id?: string } | null = null;
            try {
              parsed = JSON.parse(frame.data) as { type?: string; id?: string };
            } catch {
              /* ignore */
            }
            // Same SSE-named-event format as openSse() — Anthropic SDKs
            // discriminate on the SSE event name field, not on data.type.
            const eventLine = parsed?.type ? `event: ${parsed.type}\n` : "";
            if (!inTurn) {
              if (parsed?.type === "user.message" && parsed.id === userMessageId) {
                inTurn = true;
                controller.enqueue(enc.encode(`${eventLine}data: ${frame.data}\n\n`));
              }
              continue;
            }
            controller.enqueue(enc.encode(`${eventLine}data: ${frame.data}\n\n`));
            if (parsed?.type === "session.status_idle") {
              closeOnce();
              return;
            }
          }
        } finally {
          closeOnce();
        }
      },
      cancel: () => handle.close(),
    });
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  });

  app.get("/:id/events", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const accept = c.req.header("Accept") || "";
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    if (accept.includes("text/event-stream")) {
      return openSse(c, router, id);
    }
    const after = c.req.query("after_seq");
    const limit = c.req.query("limit");
    const order = c.req.query("order") as "asc" | "desc" | undefined;
    const page = await router.getEvents(id, {
      afterSeq: after !== undefined ? Number(after) : undefined,
      limit: limit !== undefined ? Number(limit) : undefined,
      order,
    });
    return c.json(page);
  });

  app.get("/:id/stream", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    return openSse(c, router, id);
  });

  app.get("/:id/events/stream", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    return openSse(c, router, id);
  });

  // ── Trajectory ────────────────────────────────────────────────────────
  app.get("/:id/trajectory", async (c) => {
    const rawFormat = c.req.query("format");
    const format = parseTrajectoryFormat(rawFormat);
    if (format === null) {
      return c.json(
        {
          error: `Invalid format '${rawFormat}'; expected one of ${TRAJECTORY_FORMATS.join("|")}.`,
        },
        400,
      );
    }

    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    try {
      let trajectory: Trajectory | null = null;
      let totalCostUsd: number | undefined;
      if (sess) {
        trajectory = (await router.getTrajectory(sess as never, {
          fetchEnvironmentConfig: () =>
            deps.loadEnvironment
              ? deps.loadEnvironment({
                  tenantId: c.var.tenant_id,
                  environmentId: (sess as unknown as { environment_id: string }).environment_id,
                })
              : Promise.resolve(null),
        })) as Trajectory;
      } else if (deps.loadManagedTrajectory) {
        const loaded = await deps.loadManagedTrajectory({
          tenantId: c.var.tenant_id,
          sessionId: id,
        });
        if (loaded) {
          trajectory = loaded.trajectory;
          totalCostUsd = loaded.totalCostUsd;
        }
      }
      if (!trajectory) return c.json({ error: "Session not found" }, 404);
      return c.json(
        formatTrajectory(
          trajectory,
          format,
          totalCostUsd !== undefined ? { totalCostUsd } : undefined,
        ),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  // ── LLM call body fetch ───────────────────────────────────────────────
  // GET /v1/sessions/:id/llm-calls/:event_id — read the persisted full
  // LLM request/response body for one span.model_request_end event.
  // CF reads from R2 (FILES_BUCKET); other runtimes return 501.
  app.get("/:id/llm-calls/:event_id", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const tenantId = c.var.tenant_id;
    const sessionId = c.req.param("id");
    const eventId = c.req.param("event_id");
    const sess = await services.sessions.get({ tenantId, sessionId });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const result = await router.getLlmCallBody(tenantId, sessionId, eventId);
    return new Response(result.body, {
      status: result.status,
      headers: {
        "content-type": result.contentType,
        ...(("contentLength" in result && result.contentLength != null)
          ? { "content-length": String(result.contentLength) }
          : {}),
      },
    });
  });

  // ── Debug recovery ────────────────────────────────────────────────────
  app.post("/:id/__debug_recovery__", async (c) => {
    if (!deps.debugRecoveryToken) return c.json({ error: "not found" }, 404);
    const provided =
      c.req.header("x-debug-token") ??
      (c.req.header("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (provided !== deps.debugRecoveryToken) {
      return c.json({ error: "Forbidden" }, 403);
    }
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const r = await router.triggerDebugRecovery(id, provided);
    return new Response(r.body, {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  });

  // ── Exec ──────────────────────────────────────────────────────────────
  app.post("/:id/exec", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const body = await c.req
      .json<{ command: string; timeout_ms?: number }>()
      .catch(() => ({ command: "" }));
    if (!body.command) return c.json({ error: "command is required" }, 400);
    try {
      const r = await router.exec(id, body);
      return c.json(r);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  // ── Files (sandbox path → file_id promotion) ──────────────────────────
  app.post("/:id/files", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const body = await c.req.json<{
      path: string;
      filename?: string;
      media_type?: string;
      downloadable?: boolean;
    }>();
    if (!body.path) return c.json({ error: "path is required" }, 400);
    if (!deps.lifecycle?.promoteSandboxFile) {
      return c.json({ error: "filesBlob not configured on this server" }, 500);
    }
    const buf = await router.readSandboxFile(id, body.path);
    if (!buf) return c.json({ error: "Cannot read sandbox path" }, 400);
    const filename = body.filename || body.path.split("/").pop() || "file";
    const ext = filename.toLowerCase().split(".").pop() || "";
    const guess: Record<string, string> = {
      pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
      gif: "image/gif", webp: "image/webp", txt: "text/plain", md: "text/markdown",
      csv: "text/csv", json: "application/json",
    };
    const mediaType = body.media_type || guess[ext] || "application/octet-stream";
    const downloadable = body.downloadable === undefined ? true : body.downloadable === true;
    const row = await deps.lifecycle.promoteSandboxFile({
      tenantId: t,
      sessionId: id,
      sandboxPath: body.path,
      filename,
      mediaType,
      downloadable,
      bytes: buf,
    });
    return c.json(row, 201);
  });

  // ── Resources ─────────────────────────────────────────────────────────
  app.post("/:id/resources", async (c) => {
    const services = resolveServices(deps.services, c);
    const sessionId = c.req.param("id");
    const t = c.var.tenant_id;
    const body = await c.req.json<{
      type: "file" | "memory_store";
      file_id?: string;
      memory_store_id?: string;
      mount_path?: string;
      access?: "read_write" | "read_only";
      instructions?: string;
    }>();
    if (!body.type) return c.json({ error: "type is required" }, 400);
    if (body.type === "file") {
      if (!body.file_id) return c.json({ error: "file_id is required for file resources" }, 400);
    }
    if (body.type === "memory_store" && !body.memory_store_id) {
      return c.json({ error: "memory_store_id is required for memory_store resources" }, 400);
    }
    try {
      let fileId = body.file_id;
      if (body.type === "file" && body.file_id && deps.lifecycle?.fileExists) {
        const exists = await deps.lifecycle.fileExists({
          tenantId: t,
          fileId: body.file_id,
        });
        if (!exists) return c.json({ error: "File not found" }, 404);
      }
      const added = await services.sessions.addResource({
        tenantId: t,
        sessionId,
        resource: {
          type: body.type,
          file_id: fileId,
          memory_store_id: body.memory_store_id,
          mount_path: body.mount_path,
          access:
            body.type === "memory_store"
              ? body.access === "read_only"
                ? "read_only"
                : "read_write"
              : undefined,
          instructions:
            body.type === "memory_store" && typeof body.instructions === "string"
              ? body.instructions.slice(0, 4096)
              : undefined,
        } as never,
      });
      return c.json(added.resource, 201);
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.get("/:id/resources", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      const rs = await services.sessions.listResources({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
      });
      return c.json({ data: rs.map((r) => r.resource) });
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.get("/:id/resources/:resource_id", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      const row = await services.sessions.getResource({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
        resourceId: c.req.param("resource_id"),
      });
      if (!row) return c.json({ error: "Resource not found" }, 404);
      return c.json(row.resource);
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.post("/:id/resources/:resource_id", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      const body = await c.req.json<SessionResource>();
      if (!body || typeof body !== "object" || !body.type) {
        return c.json({ error: "resource body with `type` field is required" }, 400);
      }
      const row = await services.sessions.updateResource({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
        resourceId: c.req.param("resource_id"),
        resource: body,
      });
      return c.json(row.resource);
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  app.delete("/:id/resources/:resource_id", async (c) => {
    const services = resolveServices(deps.services, c);
    try {
      await services.sessions.deleteResource({
        tenantId: c.var.tenant_id,
        sessionId: c.req.param("id"),
        resourceId: c.req.param("resource_id"),
      });
      return c.json({ type: "resource_deleted", id: c.req.param("resource_id") });
    } catch (err) {
      return mapSessionError(c, err);
    }
  });

  // ── Threads ───────────────────────────────────────────────────────────
  app.get("/:id/threads", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const list = await router.listThreads(id);
    return c.json(list);
  });

  app.get("/:id/threads/:thread_id", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const r = await router.getThread(id, c.req.param("thread_id"));
    return new Response(r.body, {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  });

  app.post("/:id/threads/:thread_id/archive", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const r = await router.archiveThread(id, c.req.param("thread_id"));
    return new Response(r.body, {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  });

  app.get("/:id/threads/:thread_id/events", async (c) => {
    const services = resolveServices(deps.services, c);
    const router = resolveRouter(deps.router, c);
    const id = c.req.param("id");
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const after = c.req.query("after_seq");
    const limit = c.req.query("limit");
    const page = await router.getThreadEvents(id, c.req.param("thread_id"), {
      afterSeq: after !== undefined ? Number(after) : undefined,
      limit: limit !== undefined ? Number(limit) : undefined,
    });
    return c.json(page);
  });

  app.get("/:id/threads/:thread_id/stream", (c) =>
    openSse(c, resolveRouter(deps.router, c), c.req.param("id"), c.req.param("thread_id")),
  );
  app.get("/:id/threads/:thread_id/events/stream", (c) =>
    openSse(c, resolveRouter(deps.router, c), c.req.param("id"), c.req.param("thread_id")),
  );

  // ── Outputs (R2 / local FS — adapter-driven) ──────────────────────────
  app.get("/:id/outputs", async (c) => {
    if (!deps.outputs) return c.json({ data: [], has_more: false });
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    const t = c.var.tenant_id;
    const sess = await services.sessions.get({ tenantId: t, sessionId: id });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const data = await deps.outputs.list(t, id);
    return c.json({ data: data ?? [], has_more: false });
  });

  app.get("/:id/outputs/:filename", async (c) => {
    if (!deps.outputs) return c.json({ error: "outputs not configured" }, 404);
    const services = resolveServices(deps.services, c);
    const id = c.req.param("id");
    const filename = c.req.param("filename");
    if (filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
      return c.json({ error: "Invalid filename" }, 400);
    }
    const sess = await services.sessions.get({
      tenantId: c.var.tenant_id,
      sessionId: id,
    });
    if (!sess) return c.json({ error: "Session not found" }, 404);
    const obj = await deps.outputs.read(c.var.tenant_id, id, filename);
    if (!obj) return c.json({ error: "Output file not found" }, 404);
    return new Response(obj.body, {
      headers: {
        "Content-Type": obj.contentType,
        "Content-Length": String(obj.size),
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  });

  // Re-export utility imports referenced only when no path hits — keeps
  // the bundler from tree-shaking shared/file-storage symbols that
  // CF callers expect at runtime.
  void generateFileId;
  void guessSessionOutputMime;
  void nanoid;

  return app;
}

async function openSse(
  c: Context<Vars>,
  router: SessionRouter,
  sessionId: string,
  threadId?: string,
): Promise<Response> {
  const lastEventId = parseInt(c.req.header("Last-Event-ID") ?? "", 10);
  // Spec-vs-extension opt-in (default = Anthropic-spec wire behavior):
  //   ?include=chunks  → admit OMA extension events (chunks, lifecycle,
  //                      system.*, session.warning, extra spans)
  //   ?replay=1        → replay full persisted history before tailing
  //                      (Last-Event-ID also implies replay-from-seq, so
  //                      callers can resume cleanly without flag awareness)
  // See SPEC_EVENT_TYPES in @open-managed-agents/api-types for the spec set.
  const include = (c.req.query("include") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const replay = c.req.query("replay") === "1";
  const handle = await router.streamEvents(sessionId, {
    threadId,
    lastEventId: Number.isFinite(lastEventId) ? lastEventId : undefined,
    replay,
    include,
  });
  // SSE comments keep intermediary idle timers from terminating a healthy
  // stream while a model request, sandbox restore, or tool call is silent.
  // The official SDK parser ignores comments and continues parsing events.
  const stream = createSseStream(handle, { signal: c.req.raw.signal });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}

/** Host path for local runtime repo roots (POSIX or Windows drive). */
function isAbsoluteHostPath(path: string): boolean {
  if (path.startsWith("/")) return true;
  return /^[A-Za-z]:[\\/]/.test(path);
}

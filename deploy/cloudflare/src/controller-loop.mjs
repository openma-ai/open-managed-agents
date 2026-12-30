/**
 * Open Managed Agents v2 — Unified Cloud ILVM Episode Step Controller (`deploy/shared/controller-loop.mjs`).
 *
 * Single Ring 3 Cloud Execution Plane driven online by the formally verified ILVM
 * `episode_step_v1` state machine (`spec/protocols/kernel/episode_step.ilvm`,
 * `episode-step-fsm.mjs`, `driveAsync(..., { policy: "FailFast" })`).
 *
 * Shared byte-for-byte between:
 *  - Vercel Serverless (`deploy/vercel/src/controller.mjs` -> Neon PG + Vercel Blob)
 *  - Cloudflare Workers (`deploy/cloudflare/src/worker.mjs` -> SessionDO SQLite / D1 + R2)
 *
 * Zero handwritten control-flow transitions: every stage ordering, lease fence,
 * Fail-Closed `Ambiguous` fallback, and Cold-Hibernation branch is enforced by ILVM.
 */

import {
  decodeStoredEventPayload,
  externalizeEventPayloads,
  readColdThreadEvents,
  resolveBlobPort,
  resolveClaimCheckThreshold,
} from "./blob-port.mjs";
import { driveAsync, initialMachine } from "./episode-step-fsm.mjs";

const SUPPORTED_WIRE_PROVIDERS = new Set([
  "anthropic",
  "openai",
  "openai-compat",
  "openai-responses",
  "gemini",
  "google",
]);

function nextId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
}

export function parseStoredEventRow(row, dispatchWasm) {
  let payload = {};
  try {
    payload = decodeStoredEventPayload(row.payload_json, { dispatchWasm });
  } catch {
    payload = { raw: row.payload_json };
  }
  return {
    workspace_id: row.workspace_id,
    session_id: row.session_id,
    thread_id: row.thread_id,
    thread_seq: Number(row.thread_seq),
    event_id: row.event_id,
    event_type: row.event_type,
    dedupe_key: row.dedupe_key ?? null,
    payload,
    created_at_ms: Number(row.created_at_ms),
  };
}

export function resolveProviderCredentials(provider, env = {}, spec = {}) {
  const norm = String(provider || "local-demo").trim().toLowerCase();
  if (!SUPPORTED_WIRE_PROVIDERS.has(norm)) return null;
  if (norm === "anthropic") {
    const apiKey = env.ANTHROPIC_API_KEY?.trim();
    return apiKey
      ? {
          provider: "anthropic",
          apiKey,
          baseUrl: spec?.base_url || env.ANTHROPIC_BASE_URL?.trim() || null,
        }
      : null;
  }
  if (norm === "openai" || norm === "openai-responses") {
    const apiKey = env.OPENAI_API_KEY?.trim();
    return apiKey
      ? {
          provider: norm,
          apiKey,
          baseUrl: spec?.base_url || env.OPENAI_BASE_URL?.trim() || null,
        }
      : null;
  }
  if (norm === "openai-compat") {
    const apiKey = (env.OPENAI_COMPAT_API_KEY || env.OPENAI_API_KEY)?.trim();
    return apiKey
      ? {
          provider: "openai-compat",
          apiKey,
          baseUrl:
            spec?.base_url ||
            env.OPENAI_COMPAT_BASE_URL?.trim() ||
            env.OPENAI_BASE_URL?.trim() ||
            null,
        }
      : null;
  }
  const apiKey = (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)?.trim();
  return apiKey
    ? {
        provider: "gemini",
        apiKey,
        baseUrl: spec?.base_url || env.GEMINI_BASE_URL?.trim() || null,
      }
    : null;
}

export function buildProjectedBelief(threadId, events, promptText, budget, spec = {}) {
  const latestCompaction = [...events].reverse().find((e) => e.event_type === "session.compaction");
  const activeEvents = events.filter((e) => e.event_type !== "session.compaction");
  let windowEvents = activeEvents;
  if (activeEvents.length > 180) {
    const firstUser = activeEvents.find((e) => e.event_type === "user.message");
    let startIdx = activeEvents.length - 178;
    // Never slice in the middle of an agent.tool_use -> agent.tool_result pair.
    while (
      startIdx < activeEvents.length &&
      (activeEvents[startIdx].event_type === "agent.tool_result" ||
        activeEvents[startIdx].event_type === "agent.mcp_tool_result")
    ) {
      startIdx += 1;
    }
    const tail = activeEvents.slice(startIdx);
    windowEvents =
      firstUser && !tail.some((e) => e.event_id === firstUser.event_id)
        ? [firstUser, ...tail]
        : tail;
  }
  const projectedContext = {
    last_user_prompt: promptText,
    events: windowEvents.map((e) => ({ type: e.event_type, payload: e.payload })),
  };
  if (typeof latestCompaction?.payload?.summary === "string" && latestCompaction.payload.summary) {
    projectedContext.compaction_summary = latestCompaction.payload.summary;
  }
  if (latestCompaction?.payload?.checkpoint) {
    projectedContext.compaction_checkpoint = latestCompaction.payload.checkpoint;
  }
  const sysPrompt =
    (typeof spec?.system_prompt === "string" && spec.system_prompt.trim()) ||
    (typeof spec?.system === "string" && spec.system.trim()) ||
    "";
  if (sysPrompt) {
    projectedContext.system_prompt = sysPrompt;
  }
  return {
    thread_id: threadId,
    history_watermark: events.length > 0 ? events[events.length - 1].thread_seq : 0,
    active_options: [],
    ambiguous_unreconciled: false,
    projected_context: projectedContext,
    remaining_budget: budget,
  };
}

function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ""));
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function isSsrfBlockedUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return true;
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      h === "localhost" ||
      h.endsWith(".localhost") ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      h === "::1" ||
      h === "0.0.0.0" ||
      h.startsWith("127.") ||
      h.startsWith("10.") ||
      h.startsWith("169.254.") ||
      h.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) ||
      h.startsWith("fc") ||
      h.startsWith("fd") ||
      h.startsWith("fe80:")
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function resolveEnvBondOpUrl(env = {}, runtimeOpts = {}) {
  const raw = (
    runtimeOpts.envBondUrl ||
    env.OPENMA_ENV_BOND_URL ||
    env.ENV_BOND_URL ||
    ""
  ).trim();
  if (!raw) return null;
  if (raw.endsWith("/v1/env-bond")) return raw;
  return `${raw.replace(/\/+$/, "")}/v1/env-bond`;
}

function resolveMaboxTarget(env = {}, runtimeOpts = {}, sessionConfig = {}) {
  const sandboxId = String(sessionConfig?.mabox_sandbox_id || "").trim();
  if (!sandboxId) return null;
  const baseUrl = String(
    runtimeOpts.maboxEndpoint ||
      env.OPENMA_MABOX_ENDPOINT ||
      env.MABOX_ENDPOINT ||
      "",
  )
    .trim()
    .replace(/\/+$/, "");
  if (!baseUrl) return null;
  const token = String(
    runtimeOpts.maboxToken ||
      env.OPENMA_MABOX_TOKEN ||
      env.MABOX_CONTROL_API_TOKEN ||
      "",
  ).trim();
  const tenant = String(sessionConfig?.mabox_tenant || env.OPENMA_MABOX_TENANT || "default").trim();
  const workdir = String(sessionConfig?.workdir || "/app").trim() || "/app";
  return { baseUrl, token, sandboxId, tenant, workdir };
}

function truncateToolText(text, maxChars = 24_000) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  return `${s.slice(0, head)}\n... [truncated ${s.length - maxChars} chars] ...\n${s.slice(-tail)}`;
}

function decodeByteArrayUtf8(val) {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return new TextDecoder().decode(Uint8Array.from(val));
  return "";
}

function resolveMaboxPath(workdir, rawPath) {
  const p = String(rawPath || ".").trim();
  if (!p || p === ".") return workdir;
  if (p.startsWith("/")) return p;
  const base = workdir.endsWith("/") ? workdir.slice(0, -1) : workdir;
  return `${base}/${p}`;
}

async function maboxJsonFetch(fetchImpl, target, method, path, body, signal) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (target.token) headers.authorization = `Bearer ${target.token}`;
  const resp = await fetchImpl(`${target.baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
  const text = await resp.text();
  let parsed = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text };
  }
  if (!resp.ok) {
    const err = new Error(`mabox ${method} ${path} HTTP ${resp.status}: ${parsed?.error || text.slice(0, 256)}`);
    err.status = resp.status;
    throw err;
  }
  return parsed;
}

async function execMaboxCommand(fetchImpl, target, command, timeoutMs, signal) {
  const cappedTimeout = Math.max(1_000, Math.min(Number(timeoutMs || 60_000), 120_000));
  const latest = await maboxJsonFetch(
    fetchImpl,
    target,
    "POST",
    "/v1/command",
    { op: "get", tenant: target.tenant, sandbox: target.sandboxId },
    signal,
  );
  const res = await maboxJsonFetch(
    fetchImpl,
    target,
    "POST",
    "/v1/exec",
    {
      tenant: target.tenant,
      sandbox: target.sandboxId,
      expected_revision: Number(latest.revision ?? 0),
      idempotency_key: nextId("mbx"),
      request_id: Math.floor(Date.now() % 2_000_000_000),
      program: "/bin/sh",
      args: ["-lc", String(command)],
      cwd: target.workdir,
      timeout_ms: cappedTimeout,
      wait_ms: Math.min(cappedTimeout, 20_000),
    },
    signal,
  );
  let settled = res;
  const deadline = Date.now() + cappedTimeout + 10_000;
  while (settled.phase !== "Succeeded" && settled.phase !== "Failed") {
    if (Date.now() >= deadline) {
      return { exit_code: -1, stdout: "", stderr: `command timed out after ${cappedTimeout}ms`, timed_out: true };
    }
    const pollWait = Math.min(15_000, Math.max(1_000, deadline - Date.now()));
    settled = await maboxJsonFetch(
      fetchImpl,
      target,
      "GET",
      `/v1/exec/${encodeURIComponent(settled.operation_id)}?wait_ms=${pollWait}`,
      undefined,
      signal,
    );
  }
  if (settled.phase === "Failed") {
    return {
      exit_code: 1,
      stdout: truncateToolText(decodeByteArrayUtf8(settled.result?.stdout)),
      stderr: truncateToolText(decodeByteArrayUtf8(settled.result?.stderr) || settled.error || "exec failed"),
      timed_out: /timed out/i.test(String(settled.error || "")),
    };
  }
  return {
    exit_code: Number(settled.result?.exit_code ?? 0),
    stdout: truncateToolText(decodeByteArrayUtf8(settled.result?.stdout)),
    stderr: truncateToolText(decodeByteArrayUtf8(settled.result?.stderr)),
    timed_out: false,
  };
}

async function execMaboxInlineTool(fetchImpl, target, action, signal) {
  const k = action.kind;
  if (k === "bash") {
    return execMaboxCommand(
      fetchImpl,
      target,
      String(action.params?.command || ""),
      Number(action.params?.timeout_ms || 60_000),
      signal,
    );
  }
  if (k === "list_dir") {
    const absDir = resolveMaboxPath(target.workdir, action.params?.path || ".");
    return execMaboxCommand(fetchImpl, target, `ls -la -- ${JSON.stringify(absDir)}`, 15_000, signal);
  }
  if (k === "read_file") {
    const absPath = resolveMaboxPath(target.workdir, action.params?.path || "");
    const headers = { accept: "application/octet-stream" };
    if (target.token) headers.authorization = `Bearer ${target.token}`;
    const qs = new URLSearchParams({ tenant: target.tenant, path: absPath });
    const resp = await fetchImpl(
      `${target.baseUrl}/v1/sandboxes/${encodeURIComponent(target.sandboxId)}/fs?${qs.toString()}`,
      { method: "GET", headers, signal },
    );
    if (resp.ok) {
      const content = new TextDecoder().decode(new Uint8Array(await resp.arrayBuffer()));
      return { ok: true, path: absPath, content: truncateToolText(content, 48_000) };
    }
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
      const sh = await execMaboxCommand(fetchImpl, target, `cat -- ${JSON.stringify(absPath)}`, 15_000, signal);
      if (sh.exit_code === 0) return { ok: true, path: absPath, content: sh.stdout };
      return { ok: false, path: absPath, error: sh.stderr || `exit ${sh.exit_code}` };
    }
    return { ok: false, path: absPath, error: `HTTP ${resp.status}: ${(await resp.text()).slice(0, 256)}` };
  }
  if (k === "write_file") {
    const absPath = resolveMaboxPath(target.workdir, action.params?.path || "");
    const contentStr = String(action.params?.content ?? "");
    const bytes = new TextEncoder().encode(contentStr);
    const headers = { "content-type": "application/octet-stream", accept: "application/json" };
    if (target.token) headers.authorization = `Bearer ${target.token}`;
    const qs = new URLSearchParams({ tenant: target.tenant, path: absPath, create_parents: "true" });
    const resp = await fetchImpl(
      `${target.baseUrl}/v1/sandboxes/${encodeURIComponent(target.sandboxId)}/fs?${qs.toString()}`,
      { method: "PUT", headers, body: bytes, signal },
    );
    if (resp.ok) {
      return { ok: true, path: absPath, bytes_written: bytes.byteLength };
    }
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
      const b64 = utf8ToBase64(contentStr);
      const sh = await execMaboxCommand(
        fetchImpl,
        target,
        `mkdir -p "$(dirname ${JSON.stringify(absPath)})" && printf '%s' ${JSON.stringify(b64)} | base64 -d > ${JSON.stringify(absPath)}`,
        15_000,
        signal,
      );
      if (sh.exit_code === 0) return { ok: true, path: absPath, bytes_written: bytes.byteLength };
      return { ok: false, path: absPath, error: sh.stderr || `exit ${sh.exit_code}` };
    }
    return { ok: false, path: absPath, error: `HTTP ${resp.status}: ${(await resp.text()).slice(0, 256)}` };
  }
  throw new Error(`unsupported mabox tool: ${k}`);
}

function extractTransitionActions(transition) {
  if (!transition || typeof transition !== "object") return [];
  if (transition.kind === "dispatch_action" && transition.action) return [transition.action];
  if (transition.kind === "dispatch_bundle" && Array.isArray(transition.actions)) {
    return transition.actions;
  }
  return [];
}

function canExecuteActionInline(action, env, runtimeOpts, backend, sessionConfig) {
  if (!action || typeof action.kind !== "string") return false;
  const k = action.kind;
  if (k === "bash" || k === "read_file" || k === "write_file" || k === "list_dir") {
    return Boolean(
      resolveMaboxTarget(env, runtimeOpts, sessionConfig) ||
        resolveEnvBondOpUrl(env, runtimeOpts),
    );
  }
  if (k === "web_fetch") {
    return env.OPENMA_CLOUD_SERVER_TOOLS !== "0" && runtimeOpts.enableCloudServerTools !== false;
  }
  if (k === "memory_list" || k === "memory_read" || k === "memory_write") {
    return typeof backend.execMemoryAction === "function";
  }
  return false;
}

function classifyTransitionRoute(transition, env, runtimeOpts, backend, sessionConfig) {
  if (!transition || typeof transition !== "object") return "Complete";
  if (transition.kind === "dispatch_action" || transition.kind === "dispatch_bundle") {
    const actions = extractTransitionActions(transition);
    if (
      actions.length > 0 &&
      actions.every((a) => canExecuteActionInline(a, env, runtimeOpts, backend, sessionConfig))
    ) {
      return "DispatchInlineTools";
    }
    return "DispatchActions";
  }
  if (transition.kind === "suspend") return "Suspend";
  if (transition.kind === "halt") return "Halt";
  return "Complete";
}

async function postCloudEnvOp(fetchImpl, opUrl, body, signal) {
  const resp = await fetchImpl(opUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const text = await resp.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { status: "rejected", code: "BAD_JSON", message: text.slice(0, 256) };
  }
  return { httpStatus: resp.status, body: parsed };
}

async function executeCloudInlineTools({
  key,
  ctx,
  actions,
  backend,
  fetchImpl,
  env,
  runtimeOpts,
  signal,
}) {
  const maboxTarget = resolveMaboxTarget(env, runtimeOpts, ctx.sessionConfig);
  const opUrl = resolveEnvBondOpUrl(env, runtimeOpts);
  let envInstanceId = null;
  let envLeaseEpoch = 0;
  const executed = [];

  const ensureEnv = async () => {
    if (envInstanceId) return { instanceId: envInstanceId, epoch: envLeaseEpoch };
    const prov = await postCloudEnvOp(
      fetchImpl,
      opUrl,
      {
        op: "provision",
        template_id: ctx.sessionConfig?.environment_id || "default",
        workspace_id: key.workspaceId,
        session_id: key.sessionId,
        mount_memory_stores: [],
      },
      signal,
    );
    if (prov.body?.status !== "ok" || !prov.body?.instance_id) {
      throw new Error(`env provision failed: ${JSON.stringify(prov.body)}`);
    }
    const provisionedId = prov.body.instance_id;
    const claim = await postCloudEnvOp(
      fetchImpl,
      opUrl,
      {
        op: "claim_lease",
        instance_id: provisionedId,
        expected_epoch: Number(prov.body.epoch ?? 0),
        owner_id: ctx.ownerId,
        ttl_ms: 30_000,
      },
      signal,
    );
    if (claim.body?.status !== "ok") {
      await postCloudEnvOp(
        fetchImpl,
        opUrl,
        { op: "tombstone", instance_id: provisionedId },
        undefined,
      ).catch(() => {});
      throw new Error(`env claim_lease failed: ${JSON.stringify(claim.body)}`);
    }
    envInstanceId = provisionedId;
    envLeaseEpoch = Number(claim.body.epoch ?? 1);
    return { instanceId: envInstanceId, epoch: envLeaseEpoch };
  };

  try {
    for (const action of actions) {
      const k = action.kind;
      let observation;

      if (k === "memory_list" || k === "memory_read" || k === "memory_write") {
        const res = await backend.execMemoryAction(action);
        observation = {
          Deterministic: {
            action_id: action.id,
            payload: res,
            cost_picodollars: 0,
          },
        };
      } else if (k === "web_fetch") {
        const targetUrl = String(action.params?.url || "");
        if (!runtimeOpts.allowLoopbackWebFetch && isSsrfBlockedUrl(targetUrl)) {
          observation = {
            Deterministic: {
              action_id: action.id,
              payload: { ok: false, code: "ssrf_blocked", error: `Blocked URL: ${targetUrl}` },
              cost_picodollars: 0,
            },
          };
        } else {
          const resp = await fetchImpl(targetUrl, {
            method: "GET",
            headers: { accept: "text/markdown, text/plain, text/html, application/json;q=0.9" },
            signal,
          });
          const bodyText = (await resp.text()).slice(0, 65536);
          observation = {
            Deterministic: {
              action_id: action.id,
              payload: {
                ok: resp.ok,
                status: resp.status,
                url: targetUrl,
                content: bodyText,
              },
              cost_picodollars: 0,
            },
          };
        }
      } else if (k === "bash" || k === "read_file" || k === "write_file" || k === "list_dir") {
        if (maboxTarget) {
          const payload = await execMaboxInlineTool(fetchImpl, maboxTarget, action, signal);
          observation = {
            Deterministic: {
              action_id: action.id,
              payload,
              cost_picodollars: 0,
            },
          };
        } else {
          const { instanceId, epoch } = await ensureEnv();
          let reqBody;
          if (k === "bash") {
            reqBody = {
              op: "exec_command",
              instance_id: instanceId,
              lease_epoch: epoch,
              command: String(action.params?.command || ""),
              timeout_ms: Number(action.params?.timeout_ms || 30_000),
            };
          } else if (k === "list_dir") {
            const dir = String(action.params?.path || ".");
            reqBody = {
              op: "exec_command",
              instance_id: instanceId,
              lease_epoch: epoch,
              command: `ls -la -- ${JSON.stringify(dir)}`,
              timeout_ms: 10_000,
            };
          } else if (k === "read_file") {
            reqBody = {
              op: "read_file",
              instance_id: instanceId,
              lease_epoch: epoch,
              path: String(action.params?.path || ""),
            };
          } else {
            reqBody = {
              op: "write_file",
              instance_id: instanceId,
              lease_epoch: epoch,
              path: String(action.params?.path || ""),
              content_base64: utf8ToBase64(action.params?.content ?? ""),
            };
          }
          const opRes = await postCloudEnvOp(fetchImpl, opUrl, reqBody, signal);
          if (opRes.body?.status === "ambiguous") {
            return { ambiguous: true, reason: opRes.body.reason || "env_bond_ambiguous" };
          }
          if (opRes.body?.status !== "ok") {
            observation = {
              Deterministic: {
                action_id: action.id,
                payload: {
                  ok: false,
                  code: opRes.body?.code || "env_error",
                  error: opRes.body?.message || "env bond error",
                },
                cost_picodollars: 0,
              },
            };
          } else {
            observation = {
              Deterministic: {
                action_id: action.id,
                payload: opRes.body.payload ?? { ok: true },
                cost_picodollars: 0,
              },
            };
          }
        }
      } else {
        throw new Error(`unsupported inline cloud tool: ${k}`);
      }

      executed.push({ action, observation });
    }
    return { ambiguous: false, executed };
  } finally {
    if (envInstanceId && opUrl) {
      await postCloudEnvOp(
        fetchImpl,
        opUrl,
        { op: "tombstone", instance_id: envInstanceId },
        undefined,
      ).catch(() => {});
    }
  }
}

/**
 * Executes ONE stateless POMDP episode step driven strictly by ILVM `episode_step_v1::driveAsync`
 * (`OnViolation = "FailFast"`). Every stage transition and opaque payload flows through the
 * formally verified ILVM state machine; the `backend` object contains ONLY thin I/O primitives.
 */
export async function executeIlvmEpisodeStep({
  key,
  backend,
  dispatchWasm,
  httpPort,
  fetchImpl = globalThis.fetch,
  env = {},
  runtimeOpts = {},
  runtimeLabel = "openma-cloud-controller",
  ownerPrefix = "cloud_ctrl",
  demoLabel = "OpenMA Cloud",
  hotStoreMode = null,
  signal,
  onTransition,
}) {
  let skipReason = null;
  let skipPhase = null;
  let hardError = null;
  let activeSessionConfig = null;

  const port = {
    async execute(effect) {
      try {
        switch (effect.kind) {
        case "AcquireFencedLease": {
          const nowMs = Date.now();
          await backend.ensureThread(nowMs);
          const { head, lease } = await backend.readThreadHeadAndLease();
          if (!head || !lease) {
            skipReason = "missing_thread";
            return { kind: "AcquireFencedLeaseRejected", error: "Quiescent" };
          }
          if (
            head.phase !== "idle" ||
            (head.ready_kind === "none" &&
              Number(head.last_input_seq) <= Number(head.consumed_input_seq))
          ) {
            skipReason = "quiescent";
            skipPhase = head.phase;
            return { kind: "AcquireFencedLeaseRejected", error: "Quiescent" };
          }
          const ownerId = `${ownerPrefix}_${crypto.randomUUID().slice(0, 8)}`;
          const leaseTtlMs = Math.max(
            30_000,
            Number(runtimeOpts.leaseTtlMs || env.OPENMA_LEASE_TTL_MS || 180_000),
          );
          const acquired = await backend.acquireLease(
            Number(lease.epoch),
            ownerId,
            nowMs,
            leaseTtlMs,
          );
          if (!acquired) {
            skipReason = "lease_busy";
            return { kind: "AcquireFencedLeaseRejected", error: "LeaseBusy" };
          }
          const metaRow = await backend.readSessionMeta();
          const agentProvider = metaRow?.provider || "local-demo";
          const agentModel = metaRow?.model || "local-demo-v2";
          let agentSpec = {};
          let sessionConfig = {};
          try {
            agentSpec = JSON.parse(metaRow?.spec_json || "{}");
          } catch {
            agentSpec = {};
          }
          try {
            sessionConfig = JSON.parse(metaRow?.config_json || "{}");
          } catch {
            sessionConfig = {};
          }
          activeSessionConfig = sessionConfig;
          const shieldLevel = ["ReadOnly", "AskBeforeMutate", "Standard"].includes(
            sessionConfig.shield_level,
          )
            ? sessionConfig.shield_level
            : "AskBeforeMutate";
          return {
            kind: "AcquireFencedLeaseOk",
            value: {
              head,
              acquired,
              ownerId,
              agentProvider,
              agentModel,
              agentSpec,
              sessionConfig,
              shieldLevel,
            },
          };
        }

        case "LoadBeliefWindow": {
          const ctx = effect.ctx;
          const baseSeq = Number(ctx.head.base_seq || 0);
          const archivedSeq = Number(ctx.head.archived_seq || 0);
          const blobPort = resolveBlobPort(env, runtimeOpts);
          const bySeq = new Map();
          let coldHydratedSegments = 0;
          let hotAfterSeq = baseSeq;
          if (blobPort && archivedSeq > baseSeq && ctx.head.archive_manifest_key) {
            const cold = await readColdThreadEvents({
              blobPort,
              head: ctx.head,
              afterSeq: baseSeq,
              dispatchWasm,
            });
            coldHydratedSegments = cold.coldSegmentsFetched;
            for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
            hotAfterSeq = Math.max(baseSeq, archivedSeq);
          }
          const hotEvents = await backend.listHotEvents(hotAfterSeq, 2000);
          for (const ev of hotEvents) bySeq.set(Number(ev.thread_seq), ev);
          const events = [...bySeq.values()].sort((a, b) => a.thread_seq - b.thread_seq);
          const lastUserMsg = [...events].reverse().find((e) => e.event_type === "user.message");
          const promptText =
            typeof lastUserMsg?.payload?.text === "string"
              ? lastUserMsg.payload.text
              : JSON.stringify(lastUserMsg?.payload ?? {});
          const spentSteps = events.filter((e) => e.event_type === "session.status_running").length;
          const seenUsageTurns = new Set();
          let spentCost = 0;
          for (const e of events) {
            const cost = Number(e.payload?.usage?.cost_picodollars || 0);
            if (cost <= 0) continue;
            const tid = e.payload?.turn_id || e.event_id;
            if (seenUsageTurns.has(tid)) continue;
            seenUsageTurns.add(tid);
            spentCost += cost;
          }
          const budget = {
            max_steps: Number(ctx.sessionConfig.max_steps || ctx.sessionConfig.max_session_steps || 32),
            spent_steps: spentSteps,
            max_cost_picodollars: Number(ctx.sessionConfig.max_cost_picodollars || 5_000_000_000_000),
            spent_cost_picodollars: spentCost,
          };
          const belief = buildProjectedBelief(
            key.threadId,
            events,
            promptText,
            budget,
            ctx.agentSpec,
          );
          return {
            kind: "LoadBeliefWindowOk",
            value: {
              blobPort,
              events,
              promptText,
              budget,
              belief,
              coldHydratedSegments,
            },
          };
        }

        case "ProposeLlmTurn": {
          const { ctx, win } = effect;
          const creds = resolveProviderCredentials(ctx.agentProvider, env, ctx.agentSpec);
          let proposal;
          let usageProvider = ctx.agentProvider;
          let usageModel = ctx.agentModel;
          let inputTokens = Math.max(1, Math.ceil(win.promptText.length / 4));
          let outputTokens = 16;
          let cacheReadTokens = 0;
          let cacheCreationTokens = 0;
          let costPicodollars = 0;
          let llmMode = "local_demo_fallback";
          let wasmCodecMs = 0;

          if (creds) {
            const turn = await httpPort.executeWasmHttpCall({
              dispatchWasm,
              fetchImpl,
              buildRequest: {
                op: "build_llm_request",
                config: {
                  provider: creds.provider,
                  model: ctx.agentModel,
                  api_key: creds.apiKey,
                  base_url: creds.baseUrl,
                  stream: ctx.agentSpec.stream !== false,
                  max_tokens: Number(ctx.agentSpec.max_tokens || 16384),
                  ...(Number(ctx.agentSpec.thinking_budget_tokens) >= 1024
                    ? { thinking_budget_tokens: Number(ctx.agentSpec.thinking_budget_tokens) }
                    : {}),
                },
                belief: win.belief,
              },
              parseRequest: ({ contentType, body }) => ({
                op: "parse_llm_response",
                provider: creds.provider,
                model: ctx.agentModel,
                step_index: 0,
                belief: win.belief,
                content_type: contentType,
                body,
              }),
            });
            proposal = turn.proposal;
            usageProvider = creds.provider;
            usageModel = ctx.agentModel;
            inputTokens = Number(turn.input_tokens || 0);
            outputTokens = Number(turn.output_tokens || 0);
            cacheReadTokens = Number(turn.cache_read_input_tokens || 0);
            cacheCreationTokens = Number(turn.cache_creation_input_tokens || 0);
            costPicodollars = Number(turn.cost_picodollars || 0);
            wasmCodecMs = Number(turn.wasm_codec_ms || 0);
            llmMode = "wasm_wire_provider";
          } else {
            const demoText = `${demoLabel} (openma_wasm.wasm, epoch=${ctx.acquired.epoch}) processed: ${win.promptText}`;
            outputTokens = Math.max(1, Math.ceil(demoText.length / 4));
            proposal = {
              Terminate: {
                output: { text: demoText },
              },
            };
          }

          return {
            kind: "ProposeLlmTurnOk",
            value: {
              proposal,
              usageProvider,
              usageModel,
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheCreationTokens,
              costPicodollars,
              llmMode,
              wasmCodecMs,
            },
          };
        }

        case "EvaluateShield": {
          const { ctx, win, turn } = effect;
          const { parsed: wasmStep, elapsedMs: wasmStepMs } = dispatchWasm({
            op: "reduce_stateless_step",
            episode_id: `${key.sessionId}:${key.threadId}`,
            lease_epoch: ctx.acquired.epoch,
            shield_level: ctx.shieldLevel,
            budget: win.budget,
            history: {
              thread_id: key.threadId,
              entries: win.events.slice(-16).map((e) => ({
                seq: e.thread_seq,
                action: null,
                observation: {
                  Deterministic: {
                    action_id: e.event_id,
                    payload: e.payload,
                    cost_picodollars: 0,
                  },
                },
              })),
            },
            priors: {
              memory_mounts: [],
              available_options: [],
            },
            proposal: turn.proposal,
          });
          if (!wasmStep.ok) {
            hardError = new Error(`WASM reduce_stateless_step failed: ${wasmStep.error}`);
            return { kind: "Rejected" };
          }
          return {
            kind: "EvaluateShieldOk",
            value: {
              transition: wasmStep.result || {},
              wasmStepMs,
            },
          };
        }

        case "ClassifyShieldRoute": {
          return {
            kind: "ClassifyShieldRouteOk",
            value: classifyTransitionRoute(
              effect.verdict?.transition,
              env,
              runtimeOpts,
              backend,
              activeSessionConfig,
            ),
          };
        }

        case "ExecuteInlineTools": {
          const { ctx, verdict } = effect;
          const actions = extractTransitionActions(verdict?.transition);
          if (actions.length === 0) return { kind: "Rejected" };
          const res = await executeCloudInlineTools({
            key,
            ctx,
            actions,
            backend,
            fetchImpl,
            env,
            runtimeOpts,
            signal,
          });
          if (res.ambiguous) {
            return { kind: "Ambiguous" };
          }
          return {
            kind: "ExecuteInlineToolsOk",
            value: { executed: res.executed },
          };
        }

        case "CommitInlineToolTurn": {
          const { ctx, win, turn, verdict, results } = effect;
          const transition = verdict.transition || {};
          const wasmStepMs = verdict.wasmStepMs;
          const turnId = nextId("turn");
          const commitNow = Date.now();

          await backend.insertUsageEvent({
            usage_event_id: nextId("uevt"),
            provider: turn.usageProvider,
            model: turn.usageModel,
            input_tokens: turn.inputTokens,
            output_tokens: turn.outputTokens,
            cost_picodollars: turn.costPicodollars,
            created_at_ms: commitNow,
          });

          const usageBlock = {
            input_tokens: turn.inputTokens,
            output_tokens: turn.outputTokens,
            cache_read_input_tokens: turn.cacheReadTokens,
            cache_creation_input_tokens: turn.cacheCreationTokens,
            cost_picodollars: turn.costPicodollars,
          };

          let runnerEvents = [
            {
              event_id: nextId("sevt"),
              event_type: "session.status_running",
              payload: {
                epoch: ctx.acquired.epoch,
                owner_id: ctx.ownerId,
                runtime: runtimeLabel,
                llm_mode: turn.llmMode,
                provider: turn.usageProvider,
                model: turn.usageModel,
                turn_id: turnId,
              },
              created_at_ms: commitNow,
            },
          ];

          const executedList = results.executed || [];
          for (let idx = 0; idx < executedList.length; idx += 1) {
            const { action } = executedList[idx];
            runnerEvents.push({
              event_id: nextId("tu"),
              event_type: "agent.tool_use",
              payload: {
                call_id: action.id,
                name: action.kind,
                tool_name: action.kind,
                effect_class: action.effect_class,
                input: action.params,
                params: action.params,
                llm_mode: turn.llmMode,
                provider: turn.usageProvider,
                model: turn.usageModel,
                ...(idx === 0 ? { usage: usageBlock } : {}),
                turn_id: turnId,
                lease_epoch: ctx.acquired.epoch,
                owner_id: ctx.ownerId,
              },
              created_at_ms: commitNow,
            });
          }
          for (const { action, observation } of executedList) {
            runnerEvents.push({
              event_id: nextId("tr"),
              event_type: "agent.tool_result",
              dedupe_key: `res:${action.id}`,
              payload: {
                call_id: action.id,
                name: action.kind,
                observation,
                turn_id: turnId,
                lease_epoch: ctx.acquired.epoch,
                owner_id: ctx.ownerId,
              },
              created_at_ms: commitNow,
            });
          }

          const claimCheckBytes = win.blobPort
            ? resolveClaimCheckThreshold(env, runtimeOpts.claimCheckThresholdBytes)
            : null;
          if (win.blobPort && claimCheckBytes) {
            const ext = await externalizeEventPayloads({
              blobPort: win.blobPort,
              workspaceId: key.workspaceId,
              sessionId: key.sessionId,
              threadId: key.threadId,
              events: runnerEvents,
              thresholdBytes: claimCheckBytes,
              dispatchWasm,
            });
            runnerEvents = ext.events;
          }

          const { head: afterCommit, events: committedEvents } = await backend.commitRunnerEvents(
            ctx.ownerId,
            ctx.acquired.epoch,
            runnerEvents,
            {
              expectedAppliedSeq: Number(ctx.head.applied_seq),
              nextConsumedInputSeq: Number(ctx.head.consumed_input_seq),
              nextPhase: "running",
              nextReadyKind: "none",
              nextWakeAtMs: null,
              nextOpenCallsCount: 0,
              nextActiveTurnId: turnId,
              nowMs: commitNow,
            },
          );

          return {
            kind: "CommitInlineToolTurnOk",
            value: {
              afterCommit,
              committedCount: committedEvents.length,
              openCallsCount: 0,
              inlineToolsExecuted: (results.executed || []).length,
              finalizeTs: Date.now(),
              route: "DispatchInlineTools",
              transition,
              turn,
              win,
              wasmStepMs,
            },
          };
        }

        case "CommitRunnerTurn": {
          const { ctx, win, turn, verdict, route } = effect;
          const transition = verdict.transition || {};
          const wasmStepMs = verdict.wasmStepMs;
          const turnId = nextId("turn");
          const commitNow = Date.now();

          await backend.insertUsageEvent({
            usage_event_id: nextId("uevt"),
            provider: turn.usageProvider,
            model: turn.usageModel,
            input_tokens: turn.inputTokens,
            output_tokens: turn.outputTokens,
            cost_picodollars: turn.costPicodollars,
            created_at_ms: commitNow + 1,
          });

          const usageBlock = {
            input_tokens: turn.inputTokens,
            output_tokens: turn.outputTokens,
            cache_read_input_tokens: turn.cacheReadTokens,
            cache_creation_input_tokens: turn.cacheCreationTokens,
            cost_picodollars: turn.costPicodollars,
          };

          let runnerEvents;
          let openCallsCount = 0;
          let commitTs = commitNow + 2;

          if (route === "DispatchActions") {
            const actions =
              transition.kind === "dispatch_action"
                ? [transition.action]
                : transition.actions || [];
            openCallsCount = actions.length;
            commitTs = commitNow + actions.length + 1;
            runnerEvents = [
              {
                event_id: nextId("sevt"),
                event_type: "session.status_running",
                payload: {
                  epoch: ctx.acquired.epoch,
                  owner_id: ctx.ownerId,
                  runtime: runtimeLabel,
                  llm_mode: turn.llmMode,
                  provider: turn.usageProvider,
                  model: turn.usageModel,
                  turn_id: turnId,
                },
                created_at_ms: commitNow,
              },
              ...actions.map((act, idx) => ({
                event_id: nextId("sevt"),
                event_type: act.kind === "mcp_call" ? "agent.mcp_tool_use" : "agent.tool_use",
                payload: {
                  call_id: act.id,
                  name: act.kind,
                  tool_name: act.kind,
                  effect_class: act.effect_class,
                  input: act.params,
                  params: act.params,
                  llm_mode: turn.llmMode,
                  provider: turn.usageProvider,
                  model: turn.usageModel,
                  cold_hydrated_segments: win.coldHydratedSegments,
                  usage: usageBlock,
                  turn_id: turnId,
                  lease_epoch: ctx.acquired.epoch,
                  owner_id: ctx.ownerId,
                },
                created_at_ms: commitNow + 1 + idx,
              })),
            ];
          } else if (route === "Suspend") {
            openCallsCount = 1;
            commitTs = commitNow + 2;
            runnerEvents = [
              {
                event_id: nextId("sevt"),
                event_type: "session.status_running",
                payload: {
                  epoch: ctx.acquired.epoch,
                  owner_id: ctx.ownerId,
                  runtime: runtimeLabel,
                  llm_mode: turn.llmMode,
                  turn_id: turnId,
                },
                created_at_ms: commitNow,
              },
              {
                event_id: nextId("sevt"),
                event_type: "agent.tool_confirmation_requested",
                payload: {
                  reason: transition.reason,
                  proposal: turn.proposal,
                  turn_id: turnId,
                  lease_epoch: ctx.acquired.epoch,
                },
                created_at_ms: commitNow + 1,
              },
            ];
          } else {
            const completedText =
              route === "Halt"
                ? `Shield halted step: ${JSON.stringify(transition.violation)}`
                : transition.output?.text ||
                  transition.Completed?.output?.text ||
                  `${demoLabel} WASM processed: ${win.promptText}`;
            const renderedText =
              turn.llmMode === "wasm_wire_provider"
                ? completedText
                : `${completedText} [wasm=${wasmStepMs}ms]`;
            runnerEvents = [
              {
                event_id: nextId("sevt"),
                event_type: "session.status_running",
                payload: {
                  epoch: ctx.acquired.epoch,
                  owner_id: ctx.ownerId,
                  runtime: runtimeLabel,
                  llm_mode: turn.llmMode,
                  provider: turn.usageProvider,
                  model: turn.usageModel,
                  turn_id: turnId,
                },
                created_at_ms: commitNow,
              },
              {
                event_id: nextId("sevt"),
                event_type: "agent.message",
                payload: {
                  content: { text: renderedText },
                  llm_mode: turn.llmMode,
                  provider: turn.usageProvider,
                  model: turn.usageModel,
                  cold_hydrated_segments: win.coldHydratedSegments,
                  usage: usageBlock,
                  wasm_codec_ms: turn.wasmCodecMs,
                  wasm_dispatch_ms: wasmStepMs,
                  wasm_verdict: transition,
                  lease_epoch: ctx.acquired.epoch,
                  owner_id: ctx.ownerId,
                },
                created_at_ms: commitNow + 1,
              },
              {
                event_id: nextId("sevt"),
                event_type: "session.status_idle",
                payload: {
                  epoch: ctx.acquired.epoch,
                  owner_id: ctx.ownerId,
                  turn_id: turnId,
                },
                created_at_ms: commitNow + 2,
              },
            ];
            const claimCheckBytes = win.blobPort
              ? resolveClaimCheckThreshold(env, runtimeOpts.claimCheckThresholdBytes)
              : null;
            if (win.blobPort && claimCheckBytes) {
              const ext = await externalizeEventPayloads({
                blobPort: win.blobPort,
                workspaceId: key.workspaceId,
                sessionId: key.sessionId,
                threadId: key.threadId,
                events: runnerEvents,
                thresholdBytes: claimCheckBytes,
                dispatchWasm,
              });
              runnerEvents = ext.events;
            }
          }

          const { head: afterCommit, events: committedEvents } = await backend.commitRunnerEvents(
            ctx.ownerId,
            ctx.acquired.epoch,
            runnerEvents,
            {
              expectedAppliedSeq: Number(ctx.head.applied_seq),
              nextConsumedInputSeq: Number(ctx.head.last_input_seq),
              nextPhase: "running",
              nextReadyKind: "none",
              nextWakeAtMs: null,
              nextOpenCallsCount: openCallsCount,
              nextActiveTurnId: turnId,
              nowMs: commitTs,
            },
          );

          return {
            kind: "CommitRunnerTurnOk",
            value: {
              afterCommit,
              committedCount: committedEvents.length,
              openCallsCount,
              finalizeTs: commitTs + 1,
              route,
              transition,
              turn,
              win,
              wasmStepMs,
            },
          };
        }

        case "FinalizePark": {
          const { ctx, bundle } = effect;
          const parked = await backend.parkThreadForCalls(
            ctx.ownerId,
            ctx.acquired.epoch,
            Number(bundle.afterCommit.applied_seq),
            Number(ctx.head.last_input_seq),
            bundle.openCallsCount,
            bundle.finalizeTs,
          );
          return {
            kind: "FinalizeParkOk",
            value: {
              committed: bundle.committedCount,
              epoch: ctx.acquired.epoch,
              ...(hotStoreMode ? { hot_store_mode: hotStoreMode } : {}),
              cold_hydrated_segments: bundle.win.coldHydratedSegments,
              llm_mode: bundle.turn.llmMode,
              provider: bundle.turn.usageProvider,
              model: bundle.turn.usageModel,
              ...(bundle.route === "Suspend" ? { suspended: bundle.transition.reason } : {}),
              parked_for_calls: bundle.openCallsCount,
              phase: parked.phase,
              ready_kind: parked.ready_kind,
              cost_picodollars: bundle.turn.costPicodollars,
              wasm_codec_ms: bundle.turn.wasmCodecMs,
              wasm_dispatch_ms: bundle.wasmStepMs,
              applied_seq: Number(parked.applied_seq),
              ilvm_protocol: "episode_step_v1",
            },
          };
        }

        case "FinalizeSettle": {
          const { ctx, bundle } = effect;
          const nextConsumedInputSeq =
            bundle.route === "DispatchInlineTools"
              ? Number(ctx.head.consumed_input_seq)
              : Number(ctx.head.last_input_seq);
          const settled = await backend.settleThread(
            ctx.ownerId,
            ctx.acquired.epoch,
            Number(bundle.afterCommit.applied_seq),
            nextConsumedInputSeq,
            Date.now(),
          );
          return {
            kind: "FinalizeSettleOk",
            value: {
              committed: bundle.committedCount,
              epoch: ctx.acquired.epoch,
              ...(hotStoreMode ? { hot_store_mode: hotStoreMode } : {}),
              cold_hydrated_segments: bundle.win.coldHydratedSegments,
              llm_mode: bundle.turn.llmMode,
              provider: bundle.turn.usageProvider,
              model: bundle.turn.usageModel,
              ...(bundle.inlineToolsExecuted ? { inline_tools_executed: bundle.inlineToolsExecuted } : {}),
              phase: settled.phase,
              ready_kind: settled.ready_kind,
              cost_picodollars: bundle.turn.costPicodollars,
              wasm_codec_ms: bundle.turn.wasmCodecMs,
              wasm_dispatch_ms: bundle.wasmStepMs,
              applied_seq: Number(settled.applied_seq),
              ilvm_protocol: "episode_step_v1",
            },
          };
        }

        case "ReleaseFencedLease": {
          const ctx = effect.ctx;
          if (!ctx || typeof backend.releaseLease !== "function") {
            return { kind: "ReleaseFencedLeaseOk", value: false };
          }
          try {
            const released = await backend.releaseLease(
              ctx.ownerId,
              ctx.acquired.epoch,
              Date.now(),
            );
            return { kind: "ReleaseFencedLeaseOk", value: Boolean(released) };
          } catch {
            return { kind: "Ambiguous" };
          }
        }

        default:
          return { kind: "Ambiguous" };
        }
      } catch (err) {
        hardError ||= err;
        return { kind: "Ambiguous" };
      }
    },
  };

  let { machine, finished } = await driveAsync(
    initialMachine(),
    { kind: "StartExecuteStep" },
    port,
    { policy: "FailFast", maxSteps: 24, signal, onTransition },
  );

  // If any pre-commit error or `user_interrupt` transitioned into `ReleasingLease`, ILVM
  // enforces explicit `ReleaseFencedLease` before entering `Interrupted` / `NeedsReconcile` (`INV-S17`).
  if (machine.state.phase === "ReleasingLease") {
    const finRel = await driveAsync(
      machine,
      { kind: "StartReleaseAbortedLease" },
      port,
      { policy: "FailFast", maxSteps: 8, onTransition },
    );
    machine = finRel.machine;
    finished = finRel.finished;
  }

  if (hardError) {
    throw hardError;
  }

  const st = machine.state;
  if (st.phase === "Skipped") {
    if (st.outcome === "SkippedLeaseBusy") {
      return { skipped: "lease_busy", ilvm_protocol: "episode_step_v1" };
    }
    return {
      skipped: skipReason || "quiescent",
      ...(skipPhase ? { phase: skipPhase } : {}),
      ilvm_protocol: "episode_step_v1",
    };
  }
  if (st.receipt) {
    return st.receipt;
  }
  if (st.phase === "Interrupted") {
    return {
      interrupted: true,
      phase: "interrupted",
      ilvm_protocol: "episode_step_v1",
    };
  }
  throw new Error(
    `ILVM episode_step_v1 ended in ${st.phase} (${finished && !finished.ok ? finished.error : st.outcome})`,
  );
}

/**
 * Bounded self-draining steering loop shared across Vercel & Cloudflare:
 * if concurrent user inputs arrive while a step executes, `casSettleThread` preserves
 * `ready_kind === "immediate"` (INV-S1), so we drain follow-up turns immediately.
 */
export async function drainIlvmControllerSteps(stepFn, maxSteps = 4) {
  const cap = Math.max(1, Math.min(8, Number(maxSteps || 4)));
  let lastOutcome = null;
  let stepsExecuted = 0;

  for (let i = 0; i < cap; i += 1) {
    const outcome = await stepFn();
    lastOutcome = outcome;
    if (outcome?.skipped) {
      break;
    }
    stepsExecuted += 1;
    if (outcome?.phase !== "idle" || outcome?.ready_kind !== "immediate") {
      break;
    }
  }

  return {
    ...(lastOutcome || { skipped: "no_steps" }),
    steps_executed: stepsExecuted,
  };
}

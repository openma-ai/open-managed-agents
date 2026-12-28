/**
 * Open Managed Agents v2 — Unified Ring 3 Cloud HTTP Server Port (`Hono` + Web Fetch).
 *
 * Single source of truth (`deploy/shared/kernel-app.mjs`, synced zero-drift into both
 * `deploy/vercel/src/kernel-app.mjs` and `deploy/cloudflare/src/kernel-app.mjs`).
 *
 * 100% Web Standard (`Hono` + `globalThis.crypto.subtle` + Fetch `Request -> Response`),
 * zero `node:*` imports, executing byte-for-byte identically on Vercel Serverless (Node 20+)
 * and Cloudflare Workers (`wrangler`):
 *  - Public probes: `GET /healthz`, `GET /internal/wasm-bench`
 *  - Adversarial 6-CAS probe: `POST /internal/cas-test`
 *  - Full 16-table Pure Kernel API:
 *      `/v1/agents`, `/v1/sessions`, `/v1/sessions/:id/events`, `/v1/sessions/:id/events/stream`,
 *      `/v1/sessions/:id/compact` (`INV-S11`), `/v1/sessions/:id/threads/:tid/offload` (`INV-S14`),
 *      `/v1/sessions/:id/threads/:tid`, `/v1/bonds`, `/v1/usage` (fixed-point picodollar totals),
 *      `/v1/vaults` & `/v1/vaults/:id/credentials` (`INV-SEC3` AES-256-GCM zero-echo),
 *      `/v1/skills` & `/v1/skills/:id/versions`,
 *      `/v1/files` & `/v1/files/:id?include_content=true`,
 *      `/v1/memory-stores`, `/v1/memory-stores/:id/memories`, `/versions`, & `/redact` (`INV-S12`)
 *
 * All persistence delegates strictly through narrow injected ports (`storage`, `blobPort`, `dispatchWasm`).
 */

import { Hono } from "hono";
import {
  externalizeEventPayloads,
  hydrateEventPayloads,
  offloadThreadEvents,
  readColdThreadEvents,
  resolveClaimCheckThreshold,
} from "./blob-port.mjs";

export const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  "access-control-allow-headers":
    "content-type,x-api-key,authorization,idempotency-key,x-openma-workspace",
  "access-control-expose-headers": "server-timing",
};

function formatServerTiming(metrics) {
  const parts = [];
  for (const [name, dur] of Object.entries(metrics)) {
    if (typeof dur === "number" && Number.isFinite(dur)) {
      parts.push(`${name};dur=${dur.toFixed(1)}`);
    }
  }
  return parts.join(", ");
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const VALID_CMA_EVENT_DELTAS = new Set(["agent.message", "agent.thinking"]);

export class KernelHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function jsonResp(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export function errorResp(status, code, message) {
  return jsonResp({ error: { code, message } }, status);
}

export function nextId(prefix) {
  return `${prefix}_${Date.now()}_${globalThis.crypto.randomUUID().slice(0, 8)}`;
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return globalThis.btoa(bin);
}

export async function sha256Hex(input) {
  const bytes = input instanceof Uint8Array ? input : TEXT_ENCODER.encode(String(input ?? ""));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Pure Web Crypto AES-256-GCM credential envelope sealing (`INV-SEC3`).
 * Runs identically on Node 20+ (Vercel) and Cloudflare Workers with zero `node:crypto` imports.
 */
export async function sealCredentialSecret(secret, env = {}) {
  const seed = String(env.OPENMA_VAULT_KEK || env.OPENMA_API_KEY || "openma-v2-dev-vault-kek").trim();
  const keyHash = await globalThis.crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(seed));
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    keyHash,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const plaintext = typeof secret === "string" ? secret : JSON.stringify(secret ?? {});
  const encrypted = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      cryptoKey,
      TEXT_ENCODER.encode(plaintext),
    ),
  );
  return `v1:${bytesToBase64(iv)}:${bytesToBase64(encrypted)}`;
}

export function normalizeMemoryPath(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) throw new Error("memory path cannot be empty");
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    throw new Error(`invalid memory path '${raw}': forbidden character`);
  }
  const segments = trimmed.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) throw new Error("memory path cannot be empty");
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error(`invalid memory path '${raw}': traversal segment '${seg}' forbidden`);
    }
  }
  return segments.join("/");
}

export function compareSessionEvents(a, b) {
  if (a.created_at_ms !== b.created_at_ms) return a.created_at_ms - b.created_at_ms;
  if (a.thread_id !== b.thread_id) return a.thread_id < b.thread_id ? -1 : 1;
  if (a.thread_seq !== b.thread_seq) return a.thread_seq - b.thread_seq;
  return a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0;
}

export function requireAuth(request, env = {}, subjectId = "cloud-operator") {
  const configuredKey = env.OPENMA_API_KEY || "oma_dev_local";
  const provided =
    request.headers.get("x-api-key")?.trim() ||
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ||
    "";
  if (!provided || provided !== configuredKey) {
    return null;
  }
  return {
    workspaceId:
      request.headers.get("x-openma-workspace")?.trim() ||
      env.OPENMA_WORKSPACE_ID?.trim() ||
      "default",
    subjectId,
  };
}

/**
 * Validates optional official CMA `event_deltas[]` stream query parameter
 * (`managed-agents-2026-04-01`, Issue #585), matching Rust `openma-host` 1:1.
 */
function parseCmaEventDeltas(url) {
  const deltas = new Set();
  for (const [key, val] of url.searchParams.entries()) {
    if (key !== "event_deltas[]" && key !== "event_deltas") continue;
    for (const item of val.split(",").map((s) => s.trim()).filter(Boolean)) {
      if (!VALID_CMA_EVENT_DELTAS.has(item)) {
        throw new KernelHttpError(
          400,
          "invalid_request",
          `Invalid request field event_deltas: unsupported delta type '${item}' (expected 'agent.message' or 'agent.thinking')`,
        );
      }
      deltas.add(item);
    }
  }
  return deltas;
}

/**
 * Head-table-driven O(K * limit) cross-thread session event reader with transparent cold-tiering:
 * - Uses single-RPC `hotStore.readSessionHotSnapshot` when available (1 DO RPC for ALL heads + hot tails!)
 * - Runs cold Seekable Zstd Range reads concurrently across threads (and concurrently with hot SQL on PG/D1)
 * - Performs ZERO object reads when `after_seq >= archived_seq` and ZERO hot SQL reads when frozen.
 */
async function readSessionEventsViaHotStore(
  hotStore,
  watermarks,
  perThreadCap,
  { blobPort = null, typeSet = null, dispatchWasm = null, onlyThreadId = null, timings = null } = {},
) {
  let threads;
  let preloadedHotByThread = null;

  const tDb0 = performance.now();
  if (typeof hotStore.readSessionHotSnapshot === "function") {
    const snap = await hotStore.readSessionHotSnapshot(watermarks, perThreadCap, onlyThreadId);
    threads = snap?.heads ?? [];
    preloadedHotByThread = snap?.hot_events_by_thread ?? {};
  } else if (onlyThreadId) {
    const h = await hotStore.readThreadHead(onlyThreadId);
    threads = h ? [h] : [];
  } else {
    threads = await hotStore.listSessionHeads();
  }
  if (timings) timings.dbMs = (timings.dbMs || 0) + (performance.now() - tDb0);

  if ((!threads || threads.length === 0) && !onlyThreadId && hotStore.listAllSessionEventsFallback) {
    const tFb0 = performance.now();
    const all = await hotStore.listAllSessionEventsFallback();
    if (timings) timings.dbMs = (timings.dbMs || 0) + (performance.now() - tFb0);
    return all.filter((ev) => ev.thread_seq > Number(watermarks[ev.thread_id] ?? 0));
  }
  if (!threads || threads.length === 0) return [];

  const threadChunks = await Promise.all(
    threads.map(async (t) => {
      const tid = t.thread_id;
      const appliedSeq = Number(t.applied_seq ?? 0);
      const archivedSeq = Number(t.archived_seq ?? 0);
      const afterSeq = Number(watermarks[tid] ?? 0);
      if (afterSeq >= appliedSeq) {
        return [];
      }
      const needsCold = Boolean(blobPort && archivedSeq > afterSeq && t.archive_manifest_key);
      const hotAfterSeq = needsCold ? Math.max(afterSeq, archivedSeq) : afterSeq;
      const needsHotFetch = preloadedHotByThread === null && hotAfterSeq < appliedSeq;

      const coldPromise = needsCold
        ? (async () => {
            const tOss0 = performance.now();
            const cold = await readColdThreadEvents({
              blobPort,
              head: t,
              afterSeq,
              typeSet,
              dispatchWasm,
            });
            if (timings) timings.ossMs = (timings.ossMs || 0) + (performance.now() - tOss0);
            return cold.events;
          })()
        : Promise.resolve([]);

      const hotPromise = needsHotFetch
        ? (async () => {
            const tH0 = performance.now();
            const rows = await hotStore.listThreadEvents(tid, hotAfterSeq, perThreadCap);
            if (timings) timings.dbMs = (timings.dbMs || 0) + (performance.now() - tH0);
            return rows;
          })()
        : Promise.resolve(preloadedHotByThread ? (preloadedHotByThread[tid] ?? []) : []);

      const [coldEvents, hotRows] = await Promise.all([coldPromise, hotPromise]);
      const bySeq = new Map();
      for (const ev of coldEvents) bySeq.set(Number(ev.thread_seq), ev);
      for (const ev of hotRows) bySeq.set(Number(ev.thread_seq), ev);
      return [...bySeq.values()];
    }),
  );

  const merged = [];
  for (const chunk of threadChunks) {
    for (const ev of chunk) merged.push(ev);
  }
  if (onlyThreadId) {
    merged.sort((a, b) => a.thread_seq - b.thread_seq);
  } else {
    merged.sort(compareSessionEvents);
  }
  return merged;
}

async function putKernelBlob(storage, blobPort, workspaceId, kind, blobKey, sha, content, nowMs) {
  const bytes = TEXT_ENCODER.encode(content);
  if (blobPort) {
    await blobPort.put(blobKey, bytes, sha);
    return bytes.byteLength;
  }
  await storage.putKvBlob(workspaceId, kind, sha, content, nowMs);
  return bytes.byteLength;
}

async function getKernelBlobUtf8(storage, blobPort, workspaceId, kind, blobKey, sha) {
  if (blobPort) {
    try {
      const bytes = await blobPort.get(blobKey);
      if (bytes) return TEXT_DECODER.decode(bytes);
    } catch {
      // Fall back to kv_entries when object was stored prior to BlobPort enablement
    }
  }
  return storage.getKvBlob(workspaceId, kind, sha);
}

/**
 * Builds the unified Hono HTTP Server Port (`app.fetch`) for any Fetch-based cloud runtime
 * (Vercel Serverless, Cloudflare Workers, Bun, Deno, or local Node test harness).
 */
export function createKernelApp(adapter) {
  const {
    runtimeName,
    subjectId = "cloud-operator",
    compactOwnerPrefix = "cloud_compact",
    env = {},
    dispatchWasm,
    getWasmStats,
    getHealth,
    getBenchMeta = () => ({}),
    ensureReady = null,
    getStorage,
    getBlobPort = () => null,
    getClaimCheckThreshold = () => resolveClaimCheckThreshold(env),
    afterUserEventsAppend = null,
    healthAliases = [],
    blobMissingMessage = "Configure a BlobPort backend (R2 / S3 / Vercel Blob) to enable cold offloading",
    registerExtraRoutes = null,
  } = adapter;

  const app = new Hono();

  // Global CORS preflight
  app.options("*", () => new Response(null, { status: 204, headers: CORS_HEADERS }));

  // Unified error handler translating `KernelHttpError` cleanly with CORS headers
  app.onError((err) => {
    if (err instanceof KernelHttpError) {
      return errorResp(err.status, err.code, err.message);
    }
    const status = Number(err?.status) || 500;
    const code = err?.code || (status === 409 ? "conflict" : "internal_error");
    return errorResp(status, code, String(err?.message || err));
  });

  // 1. Public health + WASM ILVM parity probe (never leaks credentials)
  const healthHandler = async (c) => {
    const { parsed: parity, elapsedMs: parityMs } = dispatchWasm({
      op: "run_kernel_ilvm_parity_suite",
    });
    const stats = getWasmStats();
    const payload = await getHealth(c, { parity, parityMs, stats });
    return jsonResp(payload);
  };
  app.get("/healthz", healthHandler);
  for (const alias of healthAliases) {
    app.get(alias, healthHandler);
  }

  // 2. Live WASM overhead benchmark (apples-to-apples across Vercel & Cloudflare)
  app.get("/internal/wasm-bench", (c) => {
    const url = new URL(c.req.url);
    const iters = Math.min(500, Math.max(1, Number(url.searchParams.get("iters") || "50")));
    const historyLen = Math.min(200, Math.max(1, Number(url.searchParams.get("history") || "1")));
    const sampleEntries = Array.from({ length: historyLen }, (_, idx) => ({
      seq: idx + 1,
      action: null,
      observation: {
        Deterministic: {
          action_id: `evt_${idx + 1}`,
          payload: {
            text: `benchmark history entry #${idx + 1} with representative metadata payload`,
          },
          cost_picodollars: 0,
        },
      },
    }));
    const sampleBytes = TEXT_ENCODER.encode(JSON.stringify(sampleEntries)).length;
    const times = [];
    let lastStepKind = null;
    for (let i = 0; i < iters; i += 1) {
      const { parsed: stepRes, elapsedMs } = dispatchWasm({
        op: "reduce_stateless_step",
        episode_id: `bench_${i}`,
        lease_epoch: 1,
        shield_level: "AskBeforeMutate",
        budget: {
          max_steps: 10,
          spent_steps: 1,
          max_cost_picodollars: 1_000_000,
          spent_cost_picodollars: 0,
        },
        history: { thread_id: "main", entries: sampleEntries },
        priors: { memory_mounts: [], available_options: [] },
        proposal: { Terminate: { output: { text: "ok" } } },
      });
      if (!stepRes.ok) {
        return errorResp(500, "wasm_bench_error", stepRes.error || "WASM step failed");
      }
      times.push(elapsedMs);
      lastStepKind = Object.keys(stepRes.result || {})[0] ?? null;
    }
    const { parsed: parityRes, elapsedMs: parityMs } = dispatchWasm({
      op: "run_kernel_ilvm_parity_suite",
    });

    const sorted = [...times].sort((a, b) => a - b);
    const sum = times.reduce((a, b) => a + b, 0);
    return jsonResp({
      runtime: runtimeName,
      ...getBenchMeta(),
      iters,
      history_entries: historyLen,
      history_payload_bytes: sampleBytes,
      ...getWasmStats(),
      avg_dispatch_ms: Number((sum / times.length).toFixed(4)),
      p50_dispatch_ms: sorted[Math.floor(sorted.length * 0.5)] ?? 0,
      p95_dispatch_ms: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
      max_dispatch_ms: sorted[sorted.length - 1] ?? 0,
      total_cpu_ms: Number(sum.toFixed(3)),
      ilvm_parity_ms: parityMs,
      ilvm_anti_vacuity_rejected: parityRes.result?.anti_vacuity_rejected ?? null,
      speculative_prefetch_anti_vacuity_rejected:
        parityRes.result?.speculative_prefetch_anti_vacuity_rejected ?? null,
      last_step_kind: lastStepKind,
    });
  });

  // Optional platform-specific routes (e.g., Vercel `/internal/vercel/cron-tick`)
  if (registerExtraRoutes) {
    registerExtraRoutes(app, { ensureReady, requireAuth: (req) => requireAuth(req, env, subjectId) });
  }

  // Readiness + Auth middleware for `/internal/cas-test` and all `/v1/*` routes
  const guardedMiddleware = async (c, next) => {
    if (ensureReady) {
      const notReady = await ensureReady(c);
      if (notReady) return notReady;
    }
    const principal = requireAuth(c.req.raw, env, subjectId);
    if (!principal) {
      return errorResp(401, "unauthorized", "Missing or invalid x-api-key");
    }
    c.set("principal", principal);
    return next();
  };
  app.use("/internal/cas-test", guardedMiddleware);
  app.use("/v1/*", guardedMiddleware);

  // 3. Adversarial 6-CAS + Cold Hibernation + Compaction/Archive verification endpoint
  app.post("/internal/cas-test", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const testSession = nextId("sess_cas");
    const hotStore = storage.forSession(principal.workspaceId, testSession);
    const report = await hotStore.runCasTest();
    const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    return jsonResp({ ...report, session_id: testSession, ...extra });
  });

  // 4. Agents CRUD
  app.post("/v1/agents", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json();
    const now = Date.now();
    const record = await storage.createAgent({
      workspace_id: principal.workspaceId,
      agent_id: req.agent_id || nextId("agt"),
      name: req.name || "Agent",
      version: 1,
      provider: req.provider || "local-demo",
      model: req.model || "local-demo-v2",
      harness: req.harness || "pomdp-shielded",
      spec: req.spec ?? {},
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(record, 201);
  });

  app.get("/v1/agents", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listAgents(principal.workspaceId);
    return jsonResp({ data });
  });

  // 5. Sessions CRUD
  app.post("/v1/sessions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json();
    const now = Date.now();
    const sessionId = req.session_id || nextId("sess");
    const created = await storage.createSession({
      workspace_id: principal.workspaceId,
      session_id: sessionId,
      agent_id: req.agent_id,
      agent_version: req.agent_version,
      config: req.config ?? {},
      now_ms: now,
    });
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    await hotStore.ensureThread("main", now);
    const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    return jsonResp({ ...created, ...extra }, 201);
  });

  app.get("/v1/sessions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listSessions(principal.workspaceId);
    return jsonResp({ data });
  });

  // 6. Session Events append & read
  app.post("/v1/sessions/:sessionId/events", async (c) => {
    const tTotal0 = performance.now();
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const req = await c.req.json();
    const threadId = req.thread_id || "main";
    const rawEvents = Array.isArray(req.events) ? req.events : [];
    if (rawEvents.length === 0) {
      return errorResp(400, "invalid_request", "events array cannot be empty");
    }

    const now = Date.now();
    const inputs = rawEvents.map((ev) => {
      const eventType = ev.type || ev.event_type || "user.message";
      return {
        event_id: ev.event_id || nextId("sevt"),
        event_type: eventType,
        dedupe_key: ev.dedupe_key ?? null,
        payload: ev.payload ?? {},
        is_user_input: eventType.startsWith("user."),
        created_at_ms: now,
      };
    });

    // Overlap session existence check (D1/PG) with optional Northbound OSS-First Zstd Claim-Check
    // upload (R2/Blob) in parallel — eliminates 1 full RTT on oversized payloads, and archived-thread
    // validation runs directly inside `appendUserEvents` (eliminating a separate `readThreadHead` hop!).
    const blobPort = getBlobPort(c);
    const claimCheckBytes = blobPort ? getClaimCheckThreshold(c) : null;
    let dbMs = 0;
    let ossMs = 0;

    const [exists, extResult] = await Promise.all([
      (async () => {
        const t0 = performance.now();
        const ok = await storage.sessionExists(principal.workspaceId, sessionId);
        dbMs += performance.now() - t0;
        return ok;
      })(),
      blobPort && claimCheckBytes
        ? (async () => {
            const t0 = performance.now();
            const r = await externalizeEventPayloads({
              blobPort,
              workspaceId: principal.workspaceId,
              sessionId,
              threadId,
              events: inputs,
              thresholdBytes: claimCheckBytes,
              dispatchWasm,
            });
            ossMs += performance.now() - t0;
            return r;
          })()
        : Promise.resolve({ events: inputs, externalizedCount: 0 }),
    ]);
    if (!exists) return errorResp(404, "not_found", "session not found");

    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const southboundInputs = extResult.events;

    let appendResult;
    try {
      const tApp0 = performance.now();
      appendResult = await hotStore.appendUserEvents(
        threadId,
        southboundInputs,
        now,
        "user_events_ingress",
      );
      dbMs += performance.now() - tApp0;
    } catch (err) {
      if (err instanceof KernelHttpError) throw err;
      const status = Number(err?.status) || 409;
      const code = err?.code || "conflict";
      return errorResp(status, code, String(err?.message || err));
    }

    const wakeupMeta = afterUserEventsAppend
      ? await afterUserEventsAppend({
          c,
          url: new URL(c.req.url),
          workspaceId: principal.workspaceId,
          sessionId,
          threadId,
          hotStore,
          appendResult,
        })
      : {};

    const modeMeta = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    const timingHeader = formatServerTiming({
      db: dbMs,
      oss: ossMs,
      total: performance.now() - tTotal0,
    });
    return jsonResp(
      {
        head: appendResult.head,
        events: appendResult.events,
        ...modeMeta,
        ...wakeupMeta,
      },
      201,
      { "server-timing": timingHeader },
    );
  });

  app.get("/v1/sessions/:sessionId/events", async (c) => {
    const tTotal0 = performance.now();
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const url = new URL(c.req.url);
    const threadId = url.searchParams.get("thread_id");
    const rawLimit = Number(url.searchParams.get("limit") || "1000");
    const limit = Number.isFinite(rawLimit) ? Math.min(1000, Math.max(1, rawLimit)) : 1000;
    const order = (url.searchParams.get("order") || "asc").toLowerCase();
    const rawTypes = url.searchParams.get("types") || "";
    const typeSet = new Set(
      rawTypes
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    );

    let wasmMs = 0;
    let watermarks = {};
    const rawPage = url.searchParams.get("page");
    if (rawPage) {
      const decOut = dispatchWasm({ op: "decode_opaque_page", page: rawPage });
      wasmMs += Number(decOut.elapsedMs || 0);
      if (!decOut.parsed.ok) {
        return errorResp(400, "invalid_page", decOut.parsed.error || "invalid opaque page cursor");
      }
      watermarks = decOut.parsed.result?.threads || {};
    }

    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const blobPort = getBlobPort(c);
    const rawHydrate = (url.searchParams.get("hydrate_blobs") || "true").trim().toLowerCase();
    const hydrateBlobs = !["0", "false", "no", "off"].includes(rawHydrate);
    const timings = { dbMs: 0, ossMs: 0 };

    if (threadId) {
      const afterSeq = Number(url.searchParams.get("after_seq") ?? watermarks[threadId] ?? 0);
      if (afterSeq > 0) watermarks = { ...watermarks, [threadId]: afterSeq };
    }
    const perThreadCap = typeSet.size === 0 && order === "asc" ? limit + 1 : 2000;
    let rows = await readSessionEventsViaHotStore(hotStore, watermarks, perThreadCap, {
      blobPort,
      typeSet,
      dispatchWasm,
      onlyThreadId: threadId || null,
      timings,
    });

    if (typeSet.size > 0) {
      rows = rows.filter((ev) => typeSet.has(ev.event_type));
    }
    if (order === "desc") {
      rows.reverse();
    }
    const hasMore = rows.length > limit;
    let pageData = hasMore ? rows.slice(0, limit) : rows;
    let hydrateMs = 0;
    if (blobPort && hydrateBlobs) {
      const tHyd0 = performance.now();
      pageData = (
        await hydrateEventPayloads({ blobPort, events: pageData, dispatchWasm })
      ).events;
      hydrateMs = performance.now() - tHyd0;
    }
    const nextWm = { ...watermarks };
    for (const ev of pageData) {
      nextWm[ev.thread_id] = Math.max(Number(nextWm[ev.thread_id] ?? 0), ev.thread_seq);
    }
    const encOut = dispatchWasm({
      op: "encode_opaque_page",
      watermarks: { threads: nextWm },
    });
    wasmMs += Number(encOut.elapsedMs || 0);
    const encoded = encOut.parsed;
    const cursor = encoded.ok ? encoded.result.page : undefined;
    const body = { data: pageData, has_more: hasMore, cursor };
    if (hasMore && cursor) body.next_page = cursor;
    const timingHeader = formatServerTiming({
      db: timings.dbMs,
      oss: timings.ossMs,
      hydrate: hydrateMs,
      wasm: wasmMs,
      total: performance.now() - tTotal0,
    });
    return jsonResp(body, 200, { "server-timing": timingHeader });
  });

  // 7. CMA SSE Events Stream Drain (`GET /v1/sessions/:id/events/stream` & `/stream`, zero WebSocket)
  const sseStreamHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const url = new URL(c.req.url);
    parseCmaEventDeltas(url);

    let watermarks = {};
    const rawPage = url.searchParams.get("page");
    if (rawPage) {
      const decoded = dispatchWasm({ op: "decode_opaque_page", page: rawPage }).parsed;
      if (!decoded.ok) {
        return errorResp(400, "invalid_page", decoded.error || "invalid opaque page cursor");
      }
      watermarks = decoded.result?.threads || {};
    }
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const blobPort = getBlobPort(c);
    let events = await readSessionEventsViaHotStore(hotStore, watermarks, 1000, {
      blobPort,
      dispatchWasm,
    });
    if (blobPort) {
      events = (await hydrateEventPayloads({ blobPort, events, dispatchWasm })).events;
    }
    const sseBody = events
      .map((ev) => `id: ${ev.event_id}\nevent: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`)
      .join("");
    return new Response(sseBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        ...CORS_HEADERS,
      },
    });
  };
  app.get("/v1/sessions/:sessionId/events/stream", sseStreamHandler);
  app.get("/v1/sessions/:sessionId/stream", sseStreamHandler);

  // 7b. Per-thread AMA SSE stream (`GET /v1/sessions/:id/threads/:tid/events/stream` & `/stream`)
  const threadSseStreamHandler = async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const threadId = c.req.param("threadId");
    const url = new URL(c.req.url);
    parseCmaEventDeltas(url);

    let afterSeq = Number(url.searchParams.get("after_seq") || "0");
    const rawPage = url.searchParams.get("page");
    if (rawPage) {
      const decoded = dispatchWasm({ op: "decode_opaque_page", page: rawPage }).parsed;
      if (!decoded.ok) {
        return errorResp(400, "invalid_page", decoded.error || "invalid opaque page cursor");
      }
      const wm = decoded.result?.threads || {};
      afterSeq = Math.max(afterSeq, Number(wm[threadId] ?? 0));
    }
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const blobPort = getBlobPort(c);
    const head = await hotStore.readThreadHead(threadId);
    const bySeq = new Map();
    let hotAfterSeq = afterSeq;
    if (blobPort && head && Number(head.archived_seq ?? 0) > afterSeq && head.archive_manifest_key) {
      const cold = await readColdThreadEvents({ blobPort, head, afterSeq, dispatchWasm });
      for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
      hotAfterSeq = Math.max(afterSeq, Number(head.archived_seq));
    }
    if (!head || hotAfterSeq < Number(head.applied_seq ?? 0)) {
      for (const ev of await hotStore.listThreadEvents(threadId, hotAfterSeq, 1000)) {
        bySeq.set(Number(ev.thread_seq), ev);
      }
    }
    let events = [...bySeq.values()].sort((a, b) => a.thread_seq - b.thread_seq);
    if (blobPort) {
      events = (await hydrateEventPayloads({ blobPort, events, dispatchWasm })).events;
    }
    const sseBody = events
      .map((ev) => `id: ${ev.event_id}\nevent: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`)
      .join("");
    return new Response(sseBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        ...CORS_HEADERS,
      },
    });
  };
  app.get("/v1/sessions/:sessionId/threads/:threadId/events/stream", threadSseStreamHandler);
  app.get("/v1/sessions/:sessionId/threads/:threadId/stream", threadSseStreamHandler);

  // 7c. AMA Session Threads list & archive (`GET /v1/sessions/:id/threads`, `POST .../archive`)
  app.get("/v1/sessions/:sessionId/threads", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    if (!(await storage.sessionExists(principal.workspaceId, sessionId))) {
      return errorResp(404, "not_found", "session not found");
    }
    const inc = (new URL(c.req.url).searchParams.get("include_archived") || "").toLowerCase();
    const includeArchived = inc === "true" || inc === "1";
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const all = (await hotStore.listSessionHeads()) ?? [];
    const data = includeArchived ? all : all.filter((h) => h.phase !== "archived");
    return jsonResp({ data });
  });

  app.post("/v1/sessions/:sessionId/threads/:threadId/archive", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const threadId = c.req.param("threadId");
    if (!threadId || threadId === "main" || threadId === "sthr_primary") {
      return errorResp(400, "invalid_request", "primary thread cannot be archived");
    }
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const head = await hotStore.archiveThread(threadId, Date.now());
    const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    return jsonResp({ ...head, ...extra });
  });

  // 7d. AMA Session Outcomes summary (`GET /v1/sessions/:id/outcomes`, event-sourced SSoT)
  app.get("/v1/sessions/:sessionId/outcomes", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    if (!(await storage.sessionExists(principal.workspaceId, sessionId))) {
      return errorResp(404, "not_found", "session not found");
    }
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const blobPort = getBlobPort(c);
    const events = await readSessionEventsViaHotStore(hotStore, {}, 2000, {
      blobPort,
      dispatchWasm,
    });
    let activeOutcome = null;
    const evaluations = [];
    for (const ev of events) {
      if (ev.thread_id !== "main" && ev.thread_id !== "sthr_primary") continue;
      const p = ev.payload || {};
      if (ev.event_type === "user.define_outcome") {
        const oid = String(p.outcome_id || p.id || ev.event_id).trim();
        const maxIter = Math.min(
          20,
          Math.max(1, Number(p.max_iterations ?? p.maxIterations ?? 3) || 3),
        );
        activeOutcome = {
          outcome_id: oid,
          outcome_seq: Number(ev.thread_seq),
          description: String(p.description || p.text || "").trim(),
          rubric: p.rubric ?? null,
          max_iterations: maxIter,
          current_iteration: 0,
        };
      } else if (ev.event_type === "span.outcome_evaluation_end") {
        const oid = String(p.outcome_id || "");
        const result = String(p.result || "failed");
        const iteration = Number(p.iteration ?? 0);
        evaluations.push({
          outcome_id: oid,
          result,
          iteration,
          explanation: String(p.explanation || p.feedback || ""),
          grader_thread_id: p.grader_thread_id ?? null,
          evidence: Array.isArray(p.evidence) ? p.evidence : [],
          completeness: p.completeness || "complete",
          usage: p.usage || null,
        });
        if (activeOutcome && (!oid || activeOutcome.outcome_id === oid)) {
          if (result === "needs_revision") {
            activeOutcome.current_iteration = iteration + 1;
          } else {
            activeOutcome = null;
          }
        }
      }
    }
    return jsonResp({ active_outcome: activeOutcome, evaluations });
  });

  // 8. Explicit Compaction Cutover (`POST /v1/sessions/:id/compact`, INV-S11)
  app.post("/v1/sessions/:sessionId/compact", async (c) => {
    const tTotal0 = performance.now();
    let dbMs = 0;
    let ossMs = 0;
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const req = await c.req.json().catch(() => ({}));
    const threadId = req?.thread_id || "main";
    const now = Date.now();
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const ownerId = `${compactOwnerPrefix}_${globalThis.crypto.randomUUID().slice(0, 8)}`;

    let head;
    let acquired;
    let preloadedHotEvents = null;

    // Collapsed 1-RPC compaction preparation on SessionDO (head + lease + acquire + hot window!)
    if (typeof hotStore.prepareCompaction === "function") {
      try {
        const tPrep0 = performance.now();
        const prep = await hotStore.prepareCompaction(threadId, ownerId, now, 15_000);
        dbMs += performance.now() - tPrep0;
        head = prep.head;
        acquired = prep.lease;
        preloadedHotEvents = prep.hot_events ?? [];
      } catch (err) {
        const status = Number(err?.status) || 409;
        const code = err?.code || "compaction_conflict";
        return errorResp(status, code, String(err?.message || err));
      }
    } else {
      const tHead0 = performance.now();
      const { head: h, lease } = await hotStore.readThreadHeadAndLease(threadId);
      dbMs += performance.now() - tHead0;
      if (!h || !lease) return errorResp(404, "not_found", "thread not found");
      head = h;
      const baseSeqCheck = Number(head.base_seq ?? 0);
      const settledSeqCheck = Math.min(Number(head.settled_seq ?? 0), Number(head.calls_settled_seq ?? 0));
      if (Number(head.open_calls_count ?? 0) > 0 || settledSeqCheck <= baseSeqCheck) {
        return errorResp(
          409,
          "compaction_refused",
          "thread must be settled with open_calls_count=0 and settled_seq > base_seq",
        );
      }
      const tAcq0 = performance.now();
      acquired = await hotStore.acquireLease(threadId, Number(lease.epoch), ownerId, now, 15_000);
      dbMs += performance.now() - tAcq0;
      if (!acquired) return errorResp(409, "lease_busy", "thread lease currently held");
    }

    const baseSeq = Number(head.base_seq ?? 0);
    const settledSeq = Math.min(Number(head.settled_seq ?? 0), Number(head.calls_settled_seq ?? 0));
    const archivedSeqBefore = Number(head.archived_seq ?? 0);

    const blobPort = getBlobPort(c);
    const bySeq = new Map();
    const needsCold = Boolean(blobPort && archivedSeqBefore > baseSeq && head.archive_manifest_key);
    const hotAfter = Math.max(baseSeq, archivedSeqBefore);

    const [coldEvents, hotEvents] = await Promise.all([
      needsCold
        ? (async () => {
            const tOss0 = performance.now();
            const cold = await readColdThreadEvents({ blobPort, head, afterSeq: baseSeq, dispatchWasm });
            ossMs += performance.now() - tOss0;
            return cold.events;
          })()
        : Promise.resolve([]),
      preloadedHotEvents !== null
        ? Promise.resolve(preloadedHotEvents)
        : (async () => {
            const tList0 = performance.now();
            const rows = await hotStore.listThreadEvents(threadId, hotAfter, 2000);
            dbMs += performance.now() - tList0;
            return rows;
          })(),
    ]);
    for (const ev of coldEvents) bySeq.set(Number(ev.thread_seq), ev);
    for (const ev of hotEvents) bySeq.set(Number(ev.thread_seq), ev);

    const slice = [...bySeq.values()]
      .filter((e) => e.thread_seq > baseSeq && e.thread_seq <= settledSeq)
      .sort((a, b) => a.thread_seq - b.thread_seq);

    const summaryParts = [];
    for (const ev of slice) {
      if (ev.event_type === "user.message" && ev.payload?.text) {
        summaryParts.push(`User: ${String(ev.payload.text).slice(0, 160)}`);
      } else if (ev.event_type === "agent.message") {
        const t = ev.payload?.content?.text || ev.payload?.text;
        if (t) summaryParts.push(`Assistant: ${String(t).slice(0, 200)}`);
      } else if (
        ev.event_type === "user.custom_tool_result" ||
        ev.event_type === "user.mcp_tool_result"
      ) {
        summaryParts.push(
          `ToolResult(${ev.payload?.call_id || "call"}): ${JSON.stringify(ev.payload?.output ?? ev.payload).slice(0, 160)}`,
        );
      }
    }
    const summary =
      typeof req?.summary === "string" && req.summary.trim()
        ? req.summary.trim()
        : `[Compacted seq ${baseSeq + 1}..=${settledSeq} (${slice.length} events)]\n${summaryParts.join("\n")}`;

    const cmpEvent = {
      event_id: nextId("sevt"),
      event_type: "session.compaction",
      dedupe_key: `cmp:${baseSeq}:${settledSeq}`,
      payload: {
        from_base_seq: baseSeq,
        compacted_through_seq: settledSeq,
        compacted_events: slice.length,
        mode: "explicit_sync_compaction",
        summary,
        checkpoint: {
          cumulative_spent_steps: slice.length,
          cumulative_spent_cost_picodollars: 0,
          mcp_window_gen: 2,
          active_options: [],
        },
      },
      created_at_ms: now + 1,
    };

    try {
      let settledHead;
      const tCommit0 = performance.now();
      if (typeof hotStore.commitCompactionAndSettle === "function") {
        settledHead = await hotStore.commitCompactionAndSettle(
          threadId,
          ownerId,
          acquired.epoch,
          Number(head.applied_seq),
          baseSeq,
          settledSeq,
          cmpEvent,
          now + 1,
        );
      } else {
        const afterCmp = await hotStore.commitCompactionBase(
          threadId,
          ownerId,
          acquired.epoch,
          Number(head.applied_seq),
          baseSeq,
          settledSeq,
          cmpEvent,
          now + 1,
        );
        settledHead = await hotStore.settleThread(
          threadId,
          ownerId,
          acquired.epoch,
          Number(afterCmp.applied_seq),
          Number(afterCmp.last_input_seq),
          now + 2,
        );
      }
      dbMs += performance.now() - tCommit0;

      // Optional Northbound OSS-First post-compaction offload: whenever a BlobPort is attached
      // (and `auto_offload !== false`), immediately flush `<= base_seq` to Seekable Zstd in OSS
      // reusing in-memory `hotEvents` (0 redundant DB reads!) and combined `commitArchiveAndGc`!
      let finalHead = settledHead;
      let offload = null;
      if (
        blobPort &&
        req?.auto_offload !== false &&
        Number(settledHead.base_seq ?? 0) > Number(settledHead.archived_seq ?? 0)
      ) {
        try {
          const tOff0 = performance.now();
          const offRes = await offloadThreadEvents({
            blobPort,
            head: settledHead,
            mode: "active",
            nowMs: now + 3,
            dispatchWasm,
            loadHotEvents: async (afterSeq) => {
              // Reuse already-fetched in-memory hot events when they contiguously cover (afterSeq..=settledSeq]!
              if (
                afterSeq >= hotAfter &&
                hotEvents.length > 0 &&
                Number(hotEvents[0].thread_seq) === afterSeq + 1 &&
                Number(hotEvents[hotEvents.length - 1].thread_seq) >= settledSeq
              ) {
                return hotEvents;
              }
              const tL0 = performance.now();
              const rows = await hotStore.listThreadEvents(threadId, afterSeq, 2000);
              dbMs += performance.now() - tL0;
              return rows;
            },
            commitArchiveAndGc:
              typeof hotStore.commitArchiveAndGc === "function"
                ? async (exp, next, manifestKey, isFreeze, ts) => {
                    const tA0 = performance.now();
                    const res = await hotStore.commitArchiveAndGc(
                      threadId,
                      exp,
                      next,
                      manifestKey,
                      isFreeze,
                      ts,
                    );
                    dbMs += performance.now() - tA0;
                    return res;
                  }
                : null,
            commitArchiveWatermark: async (exp, next, manifestKey, isFreeze, ts) => {
              const tA0 = performance.now();
              const hOut = await hotStore.commitArchiveWatermark(
                threadId,
                exp,
                next,
                manifestKey,
                isFreeze,
                ts,
              );
              dbMs += performance.now() - tA0;
              return hOut;
            },
            gcArchivedEvents: async () => {
              const tG0 = performance.now();
              const deleted = await hotStore.gcArchivedEvents(threadId);
              dbMs += performance.now() - tG0;
              return deleted;
            },
          });
          ossMs += Math.max(0, performance.now() - tOff0);
          if (offRes?.offloaded) {
            offload = offRes;
            finalHead = offRes.head || settledHead;
          }
        } catch {
          // Best-effort offload; compacted history remains safely in Southbound DB (INV-S14).
        }
      }
      const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
      const timingHeader = formatServerTiming({
        db: dbMs,
        oss: ossMs,
        total: performance.now() - tTotal0,
      });
      return jsonResp(
        {
          compacted: true,
          from_base_seq: baseSeq,
          compacted_through_seq: settledSeq,
          compacted_events: slice.length,
          summary,
          head: finalHead,
          offload,
          ...extra,
        },
        200,
        { "server-timing": timingHeader },
      );
    } catch (err) {
      return errorResp(409, "compaction_conflict", String(err?.message || err));
    }
  });

  // 9. Thread Head + Lease Epoch inspector & Cold-Tiering Offload (`INV-S14`)
  app.post("/v1/sessions/:sessionId/threads/:threadId/offload", async (c) => {
    const tTotal0 = performance.now();
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const threadId = c.req.param("threadId");
    const blobPort = getBlobPort(c);
    if (!blobPort) {
      return errorResp(503, "blob_store_not_configured", blobMissingMessage);
    }
    const req = await c.req.json().catch(() => ({}));
    const mode = String(req?.mode || "active").trim().toLowerCase();
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const head = await hotStore.readThreadHead(threadId);
    if (!head) return errorResp(404, "not_found", "thread not found");
    try {
      const result = await offloadThreadEvents({
        blobPort,
        head,
        mode,
        nowMs: Date.now(),
        dispatchWasm,
        loadHotEvents: (afterSeq) => hotStore.listThreadEvents(threadId, afterSeq, 2000),
        commitArchiveAndGc:
          typeof hotStore.commitArchiveAndGc === "function"
            ? (exp, next, manifestKey, isFreeze, now) =>
                hotStore.commitArchiveAndGc(threadId, exp, next, manifestKey, isFreeze, now)
            : null,
        commitArchiveWatermark: (exp, next, manifestKey, isFreeze, now) =>
          hotStore.commitArchiveWatermark(threadId, exp, next, manifestKey, isFreeze, now),
        gcArchivedEvents: () => hotStore.gcArchivedEvents(threadId),
      });
      const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
      return jsonResp(
        { ...result, ...extra },
        200,
        { "server-timing": formatServerTiming({ total: performance.now() - tTotal0 }) },
      );
    } catch (err) {
      return errorResp(409, "offload_error", String(err?.message || err));
    }
  });

  app.get("/v1/sessions/:sessionId/threads/:threadId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = c.req.param("sessionId");
    const threadId = c.req.param("threadId");
    const hotStore = storage.forSession(principal.workspaceId, sessionId);
    const { head, lease } = await hotStore.readThreadHeadAndLease(threadId);
    if (!head) return errorResp(404, "not_found", "thread not found");
    const extra = hotStore.mode ? { hot_store_mode: hotStore.mode } : {};
    return jsonResp({ ...head, lease, ...extra });
  });

  // 10. Bonds registry
  app.get("/v1/bonds", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listBonds(principal.workspaceId);
    return jsonResp({ data });
  });

  // 11. Fixed-point Picodollar Usage Ledger + totals
  app.get("/v1/usage", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const sessionId = new URL(c.req.url).searchParams.get("session_id") || null;
    const data = await storage.listUsageEvents(principal.workspaceId, sessionId);
    const totals = data.reduce(
      (acc, item) => ({
        events_count: acc.events_count + 1,
        input_tokens: acc.input_tokens + item.input_tokens,
        output_tokens: acc.output_tokens + item.output_tokens,
        cost_picodollars: acc.cost_picodollars + item.cost_picodollars,
      }),
      { events_count: 0, input_tokens: 0, output_tokens: 0, cost_picodollars: 0 },
    );
    return jsonResp({ data, totals });
  });

  // 12. Pure Kernel Vaults & Encrypted Credentials (`INV-SEC3`, `INV-L9`, zero secret echo)
  app.post("/v1/vaults", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "vault name cannot be empty");
    const now = Date.now();
    const vault = await storage.createVault({
      workspace_id: principal.workspaceId,
      vault_id: req.vault_id || nextId("vlt"),
      name,
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(vault, 201);
  });

  app.get("/v1/vaults", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listVaults(principal.workspaceId);
    return jsonResp({ data });
  });

  app.get("/v1/vaults/:vaultId/credentials", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    if (!(await storage.vaultExists(principal.workspaceId, vaultId))) {
      return errorResp(404, "vault_not_found", `vault '${vaultId}' not found`);
    }
    const data = await storage.listCredentials(principal.workspaceId, vaultId);
    return jsonResp({ data });
  });

  app.post("/v1/vaults/:vaultId/credentials", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    if (!(await storage.vaultExists(principal.workspaceId, vaultId))) {
      return errorResp(404, "vault_not_found", `vault '${vaultId}' not found`);
    }
    const req = await c.req.json().catch(() => ({}));
    const kind = String(req?.kind ?? "").trim();
    const displayName = String(req?.display_name ?? "").trim();
    if (!kind || !displayName) {
      return errorResp(400, "invalid_credential", "kind and display_name are required");
    }
    if (req?.secret === undefined || req?.secret === null || req?.secret === "") {
      return errorResp(400, "invalid_credential", "secret payload cannot be empty");
    }
    const ciphertext = await sealCredentialSecret(req.secret, env);
    const now = Date.now();
    const { summary, wasRotation } = await storage.upsertCredential({
      workspace_id: principal.workspaceId,
      vault_id: vaultId,
      credential_id: req.credential_id || nextId("cred"),
      kind,
      display_name: displayName,
      ciphertext,
      now_ms: now,
    });
    return jsonResp(summary, wasRotation ? 200 : 201);
  });

  app.delete("/v1/vaults/:vaultId/credentials/:credentialId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const vaultId = c.req.param("vaultId");
    const credentialId = c.req.param("credentialId");
    const deleted = await storage.deleteCredential(principal.workspaceId, vaultId, credentialId);
    if (!deleted) return errorResp(404, "credential_not_found", "credential not found");
    return jsonResp({
      deleted: true,
      vault_id: vaultId,
      credential_id: credentialId,
      mcp_servers_invalidated: 0,
    });
  });

  // 13. Pure Kernel Skills & Content-Addressed Versions
  app.post("/v1/skills", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "skill name cannot be empty");
    const content = String(req?.content ?? "");
    const skillId = req.skill_id || nextId("sk");
    const now = Date.now();
    const sha = await sha256Hex(content);
    const blobKey = `${principal.workspaceId}/skills/${sha}`;
    await putKernelBlob(storage, getBlobPort(c), principal.workspaceId, "skill", blobKey, sha, content, now);
    const saved = await storage.upsertSkillVersion({
      workspace_id: principal.workspaceId,
      skill_id: skillId,
      name,
      blob_key: blobKey,
      sha256: sha,
      now_ms: now,
    });
    return jsonResp(saved, saved.version.version === 1 ? 201 : 200);
  });

  app.get("/v1/skills", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listSkills(principal.workspaceId);
    return jsonResp({ data });
  });

  app.get("/v1/skills/:skillId/versions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listSkillVersions(principal.workspaceId, c.req.param("skillId"));
    return jsonResp({ data });
  });

  // 14. Pure Kernel Files & Content-Addressed Blob Preview
  app.post("/v1/files", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const filename = String(req?.filename ?? "").trim();
    if (!filename) return errorResp(400, "invalid_request", "filename cannot be empty");
    const content = String(req?.content ?? "");
    const mimeType = String(req?.mime_type || "text/plain").trim() || "text/plain";
    const fileId = req.file_id || nextId("file");
    const now = Date.now();
    const sha = await sha256Hex(content);
    const blobKey = `${principal.workspaceId}/files/${sha}`;
    const sizeBytes = await putKernelBlob(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "file",
      blobKey,
      sha,
      content,
      now,
    );
    const record = await storage.createFile({
      workspace_id: principal.workspaceId,
      file_id: fileId,
      filename,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      blob_key: blobKey,
      sha256: sha,
      created_at_ms: now,
    });
    return jsonResp(record, 201);
  });

  app.get("/v1/files", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listFiles(principal.workspaceId);
    return jsonResp({ data });
  });

  app.get("/v1/files/:fileId", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const file = await storage.getFile(principal.workspaceId, c.req.param("fileId"));
    if (!file) return errorResp(404, "not_found", "file not found");
    const inc = (new URL(c.req.url).searchParams.get("include_content") || "").toLowerCase();
    if (inc !== "true" && inc !== "1") {
      return jsonResp(file);
    }
    const content = await getKernelBlobUtf8(
      storage,
      getBlobPort(c),
      principal.workspaceId,
      "file",
      file.blob_key,
      file.sha256,
    );
    return jsonResp({ file, content });
  });

  // 15. Pure Kernel Memory Stores, Optimistic CAS Writes & Audit Redaction (`INV-S12`)
  app.post("/v1/memory-stores", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const req = await c.req.json().catch(() => ({}));
    const name = String(req?.name ?? "").trim();
    if (!name) return errorResp(400, "invalid_request", "memory store name cannot be empty");
    const description =
      typeof req?.description === "string" && req.description.trim()
        ? req.description.trim()
        : null;
    const now = Date.now();
    const record = await storage.createMemoryStore({
      workspace_id: principal.workspaceId,
      store_id: req.store_id || nextId("ms"),
      name,
      description,
      created_at_ms: now,
      updated_at_ms: now,
    });
    return jsonResp(record, 201);
  });

  app.get("/v1/memory-stores", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listMemoryStores(principal.workspaceId);
    return jsonResp({ data });
  });

  app.post("/v1/memory-stores/:storeId/memories", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    if (!(await storage.memoryStoreExists(principal.workspaceId, storeId))) {
      return errorResp(404, "memory_store_not_found", "memory store not found");
    }
    const req = await c.req.json().catch(() => ({}));
    let normPath;
    try {
      normPath = normalizeMemoryPath(req?.path);
    } catch (err) {
      return errorResp(400, "invalid_memory_path", String(err.message || err));
    }
    const content = String(req?.content ?? "");
    const bytes = TEXT_ENCODER.encode(content);
    const sha = await sha256Hex(bytes);
    const expectedVersion =
      req?.expected_version !== undefined && req?.expected_version !== null
        ? Number(req.expected_version)
        : null;
    const written = await storage.writeMemoryCas({
      workspace_id: principal.workspaceId,
      store_id: storeId,
      candidate_memory_id: nextId("mem"),
      version_id: nextId("mver"),
      path: normPath,
      content,
      content_sha256: sha,
      size_bytes: bytes.byteLength,
      expected_version: expectedVersion,
      now_ms: Date.now(),
    });
    return jsonResp(written, written.memory.version === 1 ? 201 : 200);
  });

  app.get("/v1/memory-stores/:storeId/memories", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const storeId = c.req.param("storeId");
    const rawPath = new URL(c.req.url).searchParams.get("path");
    if (rawPath !== null) {
      let normPath;
      try {
        normPath = normalizeMemoryPath(rawPath);
      } catch (err) {
        return errorResp(400, "invalid_memory_path", String(err.message || err));
      }
      const found = await storage.getMemoryByPath(principal.workspaceId, storeId, normPath);
      if (!found) return errorResp(404, "not_found", "memory path not found");
      return jsonResp(found);
    }
    const data = await storage.listMemories(principal.workspaceId, storeId);
    return jsonResp({ data });
  });

  app.get("/v1/memory-stores/:storeId/memories/:memoryId/versions", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const data = await storage.listMemoryVersions(
      principal.workspaceId,
      c.req.param("storeId"),
      c.req.param("memoryId"),
    );
    return jsonResp({ data });
  });

  app.post("/v1/memory-stores/:storeId/versions/:versionId/redact", async (c) => {
    const principal = c.get("principal");
    const storage = getStorage(c);
    const redacted = await storage.redactMemoryVersion(
      principal.workspaceId,
      c.req.param("storeId"),
      c.req.param("versionId"),
      Date.now(),
    );
    if (!redacted) return errorResp(404, "not_found", "memory version not found");
    return jsonResp(redacted);
  });

  app.notFound((c) => {
    const path = new URL(c.req.url).pathname;
    return errorResp(404, "not_found", `route '${path}' not found`);
  });

  return app;
}

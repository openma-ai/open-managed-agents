// BoxRunSandbox — REST adapter for BoxRun (boxlite serve).
//
// BoxRun is BoxLite's HTTP control plane. It runs as a single binary on
// any host with KVM (or macOS Hypervisor.framework) and exposes the
// underlying microVM lifecycle over REST. This adapter lets an OMA
// process *without* KVM access (k8s pod on a managed cluster, fly.io
// machine, etc.) get hardware-isolated sandbox execution by talking to
// a separate BoxRun instance.
//
// Architecture:
//
//   [OMA main-node, no KVM]
//        │ HTTP POST /v1/{prefix}/boxes/{id}/exec
//        ▼
//   [BoxRun, KVM-capable host]
//        │ libkrun in-process
//        ▼
//   [microVM with agent's bash subprocess]
//
// Driver dep: zero — uses globalThis.fetch. The boxlite npm package is
// NOT pulled in here; that's only for the embedded LiteBoxSandbox path.
//
// Operator setup (out of scope for this adapter):
//   1. Run `boxlite serve` (default port 8100) on a host with /dev/kvm
//      or Apple Silicon. Single binary, zero daemon dep.
//   2. Set `SANDBOX_PROVIDER=boxrun BOXRUN_URL=http://boxrun:8100/v1/default`
//      on every OMA pod that should use the shared microVM pool.
//
// API surface (REST → SandboxExecutor):
//   exec        →  POST /boxes/{id}/exec  (start)
//                  GET  /boxes/{id}/executions/{exec_id}  (poll status)
//                  GET  /boxes/{id}/executions/{exec_id}/output (SSE)
//   readFile    →  GET  /boxes/{id}/files?path=...  (tar archive)
//   writeFile*  →  PUT  /boxes/{id}/files?path=...  (tar archive)
//   destroy     →  DELETE /boxes/{id}
//
// Box lifecycle: lazy-create on first exec/readFile/writeFile via the
// shared LazySandboxLifecycle FSM. Init failures roll back to idle so
// retries work; destroy() is a one-way terminal transition.
// The configured-but-not-started state from BoxRun's POST /boxes is fine —
// POST /exec auto-starts the VM if needed.

import { LazySandboxLifecycle, type SandboxExecutor, type SandboxFactory } from "@open-managed-agents/sandbox";
import { getLogger } from "@open-managed-agents/observability";
import { createHash } from "node:crypto";
import WebSocket from "ws";

const moduleLogger = getLogger("boxrun-sandbox");

export interface BoxRunSandboxOptions {
  /** BoxRun base URL with workspace prefix. Example:
   *  `http://boxrun:8100/v1/default`. The trailing `/boxes/...` path is
   *  appended by this adapter. */
  baseUrl: string;
  /** Container image. Default: `node:22-slim`, matches LocalSubprocess
   *  / LiteBox defaults so agent bash scripts behave the same. */
  image?: string;
  /** Optional VM resource limits — passed straight to BoxRun's
   *  CreateBoxRequest. */
  cpus?: number;
  memoryMib?: number;
  /** Optional Bearer token for BoxRun's `/oauth/tokens`-issued auth. If
   *  omitted, no Authorization header is sent (matches the default
   *  no-auth `boxlite serve` setup). */
  bearerToken?: string;
  /** Default exec timeout (s). BoxRun applies it server-side. */
  defaultTimeoutSecs?: number;
  /** Used to name the box for operator visibility — boxes named
   *  `oma-<sessionId>` are easy to spot in `boxlite list`. Optional. */
  sessionId?: string;
  /** Execution stream transport. Production BoxLite REST uses WebSocket attach. */
  executionTransport?: "websocket" | "sse";
  /** Exact physical allocation name, separate from the logical Session id. */
  name?: string;
  /** Logger. */
  logger?: { warn: (msg: string, ctx?: unknown) => void; log: (msg: string) => void };
}

export class BoxRunSandbox implements SandboxExecutor {
  private readonly lifecycle: LazySandboxLifecycle<string>;
  private envVars: Record<string, string> = {};
  private logger: NonNullable<BoxRunSandboxOptions["logger"]>;

  constructor(private opts: BoxRunSandboxOptions) {
    if (!opts.baseUrl) throw new Error("BoxRunSandbox: baseUrl required");
    this.logger = opts.logger ?? {
      warn: (msg) => moduleLogger.warn({}, msg),
      log: (msg) => moduleLogger.info(msg),
    };
    this.lifecycle = new LazySandboxLifecycle<string>({
      name: "BoxRunSandbox",
      create: () => this.createBox(),
      destroy: (boxId) => this.deleteBox(boxId),
    });
  }

  // ── core API ─────────────────────────────────────────────────────────

  async exec(command: string, timeout?: number): Promise<string> {
    const boxId = await this.ensureBox();
    // Run via /bin/sh -c so agent's pipe / && / && commands work
    // unchanged. The BoxRun ExecRequest takes command + args; we wrap.
    const startRes = await this.fetch(`/boxes/${boxId}/exec`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: "/bin/sh",
        args: ["-c", command],
        env: this.envVars,
        timeout_seconds: (timeout ?? this.opts.defaultTimeoutSecs ?? 600),
      }),
    });
    if (!startRes.ok) {
      throw new Error(`boxrun exec start failed: ${startRes.status} ${await startRes.text()}`);
    }
    const { execution_id: execId } = (await startRes.json()) as { execution_id: string };

    if (this.opts.executionTransport === "websocket") {
      return this.execViaWebSocket(boxId, execId, timeout);
    }

    // Stream stdout+stderr via SSE; collect into one combined string.
    // Output endpoint is SSE: each event has data:{"data":"<base64>"}.
    const outRes = await this.fetch(
      `/boxes/${boxId}/executions/${execId}/output`,
      { headers: { Accept: "text/event-stream" } },
    );
    if (!outRes.ok || !outRes.body) {
      throw new Error(`boxrun exec stream failed: ${outRes.status}`);
    }

    let stdout = "";
    let stderr = "";
    let exitCode: number | null = null;
    const reader = outRes.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      // Parse SSE: events separated by \n\n; fields are `event: foo\ndata: {...}`.
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const ev = parseSseBlock(block);
        if (!ev) continue;
        if (ev.type === "stdout" || ev.type === "stderr") {
          const data = base64Decode(String(ev.payload.data ?? ""));
          if (ev.type === "stdout") stdout += data;
          else stderr += data;
        } else if (ev.type === "exit") {
          exitCode = (ev.payload.exit_code as number | undefined) ?? null;
        }
      }
    }

    // Match LocalSubprocess shape: "exit=N\n<stdout>\n[stderr:...]".
    // Same surface the harness already parses.
    let result = `exit=${exitCode ?? "?"}\n${stdout}`;
    if (stderr.trim().length > 0) result += `[stderr:${stderr}]`;
    return result;
  }

  private execViaWebSocket(boxId: string, execId: string, timeout?: number): Promise<string> {
    const base = this.opts.baseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:").replace(/\/$/, "");
    const url = `${base}/boxes/${encodeURIComponent(boxId)}/executions/${encodeURIComponent(execId)}/attach?stdin=0`;
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        headers: this.opts.bearerToken
          ? { authorization: `Bearer ${this.opts.bearerToken}` }
          : undefined,
      });
      let stdout = "";
      let stderr = "";
      let exitCode: number | null = null;
      let settled = false;
      const timeoutSecs = timeout ?? this.opts.defaultTimeoutSecs ?? 600;
      const timer = setTimeout(() => {
        socket.terminate();
        finish(new Error(`boxrun exec attach timed out after ${timeoutSecs}s`));
      }, timeoutSecs * 1000 + 5_000);
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          socket.terminate();
          reject(error);
        } else {
          socket.close();
          resolve(formatExecResult(exitCode, stdout, stderr));
        }
      };
      socket.on("message", (data, isBinary) => {
        if (isBinary) {
          const bytes = Buffer.from(data as Uint8Array);
          if (bytes.length < 1) return;
          const text = bytes.subarray(1).toString("utf8");
          if (bytes[0] === 1) stdout += text;
          else if (bytes[0] === 2) stderr += text;
          return;
        }
        let frame: { type?: string; exit_code?: number; message?: string };
        try {
          frame = JSON.parse(String(data)) as typeof frame;
        } catch {
          finish(new Error("boxrun exec attach returned invalid control frame"));
          return;
        }
        if (frame.type === "exit") {
          exitCode = frame.exit_code ?? null;
          finish();
        } else if (frame.type === "error") {
          finish(new Error(`boxrun exec attach failed: ${frame.message ?? "unknown error"}`));
        }
      });
      socket.on("error", (error) => finish(error));
      socket.on("close", () => finish(new Error("boxrun exec attach closed before exit")));
    });
  }

  async readFile(path: string): Promise<string> {
    const boxId = await this.ensureBox();
    const res = await this.fetch(
      `/boxes/${boxId}/files?path=${encodeURIComponent(path)}`,
      { headers: { Accept: "application/x-tar" } },
    );
    if (!res.ok) {
      throw new Error(`boxrun readFile ${path} failed: ${res.status}`);
    }
    // Extract a single file from tar. BoxRun returns a tar archive even
    // for single-file reads. We unpack just the first regular-file
    // entry — sufficient for the harness's read-one-file pattern. Bigger
    // dir reads should use copyOut at the BoxLite level (separate API).
    const tarBytes = new Uint8Array(await res.arrayBuffer());
    const fileBytes = extractFirstRegularFile(tarBytes);
    return new TextDecoder().decode(fileBytes);
  }

  async writeFile(path: string, content: string): Promise<string> {
    return this.writeFileBytes(path, new TextEncoder().encode(content));
  }

  async writeFileBytes(path: string, bytes: Uint8Array): Promise<string> {
    const boxId = await this.ensureBox();
    // Pack a 1-file tar with the relative basename, upload to dirname.
    const { dir, name } = tarUploadTarget(path);
    const tar = packSingleFileTar(name, bytes);
    const res = await this.fetch(
      `/boxes/${boxId}/files?path=${encodeURIComponent(dir)}&overwrite=true`,
      {
        method: "PUT",
        headers: { "content-type": "application/x-tar" },
        body: tar,
      },
    );
    if (!res.ok) {
      throw new Error(`boxrun writeFile ${path} failed: ${res.status} ${await res.text()}`);
    }
    return path;
  }

  async setEnvVars(envVars: Record<string, string>): Promise<void> {
    // Stored locally; merged into every exec request via env field.
    // BoxRun has no per-box global-env API today, so we re-send on each
    // call. Cheap (small map). If this grows large, switch to writing
    // /etc/environment via writeFile + sourcing it.
    this.envVars = { ...this.envVars, ...envVars };
  }

  async mountMemoryStore(_opts: {
    storeName: string;
    storeId: string;
    readOnly: boolean;
  }): Promise<void> {
    // BoxRun's HTTP API exposes per-box exec + tar file uploads but no
    // bind-mount / s3fs install API. Operators that need /mnt/memory
    // must run a custom box image with s3fs preinstalled and mount the
    // bucket via a startup script — not in scope for the adapter.
    throw new Error(
      "BoxRunSandbox.mountMemoryStore: not supported — BoxRun's HTTP API has no " +
      "mount primitive. Use a custom box image with s3fs preinstalled, or " +
      "switch to SANDBOX_PROVIDER=daytona / litebox for managed mounts.",
    );
  }

  sessionOutputMountCapabilities(): { durability: "best_effort" } {
    return { durability: "best_effort" };
  }

  async mountSessionOutputs(_opts: {
    tenantId: string;
    sessionId: string;
  }): Promise<void> {
    // BoxRun cannot host-bind an operator directory into the guest. The
    // session output contract still works for final collection because this
    // adapter exposes readFileBytes over the REST file API. Create the guest
    // directory so the harness can write there, then collect it through that
    // API when the turn settles.
    await this.exec("mkdir -p /mnt/session/outputs");
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    const boxId = await this.ensureBox();
    const res = await this.fetch(
      `/boxes/${boxId}/files?path=${encodeURIComponent(path)}`,
      { headers: { Accept: "application/x-tar" } },
    );
    if (!res.ok) {
      throw new Error(`boxrun readFileBytes ${path} failed: ${res.status}`);
    }
    const tarBytes = new Uint8Array(await res.arrayBuffer());
    return extractFirstRegularFile(tarBytes);
  }

  async destroy(): Promise<void> {
    // Idempotent terminal teardown — DELETE on a never-created box is skipped
    // and 404 is treated as already-gone. Best-effort: log warnings, don't throw.
    await this.lifecycle.destroy();
  }

  // ── helpers ──────────────────────────────────────────────────────────

  private ensureBox(): Promise<string> {
    return this.lifecycle.ensure();
  }

  private async deleteBox(boxId: string): Promise<void> {
    try {
      const res = await this.fetch(`/boxes/${boxId}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        this.logger.warn(`boxrun destroy non-OK: ${res.status} ${await res.text()}`);
      }
    } catch (err) {
      this.logger.warn(`boxrun destroy error: ${(err as Error).message}`);
    }
  }

  private async createBox(): Promise<string> {
    const body: Record<string, unknown> = {
      image: this.opts.image ?? "node:22-slim",
    };
    if (this.opts.name !== undefined) body.name = this.opts.name;
    else if (this.opts.sessionId) body.name = `oma-${this.opts.sessionId.slice(0, 30)}`;
    if (this.opts.cpus) body.cpus = this.opts.cpus;
    if (this.opts.memoryMib) body.memory_mib = this.opts.memoryMib;
    const res = await this.fetch(`/boxes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`boxrun create failed: ${res.status} ${await res.text()}`);
    }
    const box = (await res.json()) as { box_id: string };
    this.logger.log(`box created ${box.box_id} (${body.image})`);
    return box.box_id;
  }

  private fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const url = `${this.opts.baseUrl.replace(/\/$/, "")}${path}`;
    const headers = new Headers(init.headers);
    if (this.opts.bearerToken) {
      headers.set("Authorization", `Bearer ${this.opts.bearerToken}`);
    }
    return globalThis.fetch(url, { ...init, headers });
  }
}

// ── tiny tar helpers (no dep) ────────────────────────────────────────

interface SseEvent {
  type: string;
  payload: Record<string, unknown>;
}

function parseSseBlock(block: string): SseEvent | null {
  let type = "message";
  let dataStr = "";
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) type = line.slice(6).trim();
    else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
  }
  if (!dataStr) return null;
  try {
    return { type, payload: JSON.parse(dataStr) };
  } catch {
    return null;
  }
}

function base64Decode(s: string): string {
  return Buffer.from(s, "base64").toString("utf-8");
}

function formatExecResult(exitCode: number | null, stdout: string, stderr: string): string {
  let result = `exit=${exitCode ?? "?"}\n${stdout}`;
  if (stderr.trim().length > 0) result += `[stderr:${stderr}]`;
  return result;
}

function tarUploadTarget(path: string): { dir: string; name: string } {
  const slash = path.lastIndexOf("/");
  return slash >= 0
    ? { dir: path.slice(0, slash), name: path.slice(slash + 1) }
    : { dir: "/", name: path };
}

/**
 * Pack a single regular file into a USTAR-format tar archive.
 * Just enough format for BoxRun's PUT /files to accept it.
 */
function packSingleFileTar(name: string, content: Uint8Array): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  // name (100)
  const nameBytes = enc.encode(name).slice(0, 100);
  header.set(nameBytes, 0);
  // mode (8) — "0000644 \0"
  header.set(enc.encode("0000644 "), 100);
  // uid (8) gid (8) — "0000000 \0" each
  header.set(enc.encode("0000000 "), 108);
  header.set(enc.encode("0000000 "), 116);
  // size (12) — octal, padded with NULs, NUL-terminated
  const sizeOctal = content.length.toString(8).padStart(11, "0") + "\0";
  header.set(enc.encode(sizeOctal), 124);
  // mtime (12) — current time octal
  const mtimeOctal = Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0";
  header.set(enc.encode(mtimeOctal), 136);
  // chksum (8) — fill with spaces first, compute, then write
  for (let i = 148; i < 156; i++) header[i] = 32;
  // typeflag (1) — '0' regular file
  header[156] = 48;
  // magic (6) "ustar\0"
  header.set(enc.encode("ustar\0"), 257);
  // version (2) "00"
  header.set(enc.encode("00"), 263);
  // checksum
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  const sumOctal = sum.toString(8).padStart(6, "0") + "\0 ";
  header.set(enc.encode(sumOctal), 148);

  // Body padded to 512.
  const padded = Math.ceil(content.length / 512) * 512;
  const out = new Uint8Array(512 + padded + 1024);
  out.set(header, 0);
  out.set(content, 512);
  // Trailing 2 zero blocks already zeroed by Uint8Array default.
  return out;
}

/**
 * Extract the first regular file (typeflag '0' or '\0') from a USTAR
 * tar archive. Returns its byte content. Throws if no regular file
 * found within the first ~20 entries.
 */
function extractFirstRegularFile(tar: Uint8Array): Uint8Array {
  let off = 0;
  for (let i = 0; i < 20 && off + 512 <= tar.length; i++) {
    const header = tar.subarray(off, off + 512);
    // Empty block = end of archive.
    if (header.every((b) => b === 0)) break;
    const sizeStr = new TextDecoder().decode(header.subarray(124, 136)).trim().replace(/\0+$/, "");
    const size = Number.parseInt(sizeStr, 8);
    const contentSize = Number.isFinite(size) ? size : 0;
    const typeflag = header[156];
    off += 512;
    if (typeflag === 0 || typeflag === 48) {
      return tar.subarray(off, off + contentSize);
    }
    off += Math.ceil(contentSize / 512) * 512;
  }
  throw new Error("boxrun readFile: tar archive contained no regular file");
}

// ── Factory (DIP entry point) ───────────────────────────────────────
//
// Host code (apps/main-node) only knows the provider name → import path
// map and never reads BOXRUN_* env vars itself. Each env var the BoxRun
// adapter cares about is read here, in the adapter's own file.

export const sandboxFactory: SandboxFactory = Object.assign(async (ctx: Parameters<SandboxFactory>[0], env: Parameters<SandboxFactory>[1]) => {
  const baseUrl = env.BOXRUN_URL;
  if (!baseUrl) {
    throw new Error(
      "SANDBOX_PROVIDER=boxrun requires BOXRUN_URL " +
        "(e.g. http://boxrun:8100/v1/default)",
    );
  }
  return new BoxRunSandbox({
    baseUrl,
    // An Environment-selected catalog image overrides the process default.
    image: ctx.image?.reference ?? env.SANDBOX_IMAGE,
    cpus: env.BOXRUN_CPUS ? Number(env.BOXRUN_CPUS) : undefined,
    memoryMib: env.BOXRUN_MEMORY_MIB ? Number(env.BOXRUN_MEMORY_MIB) : undefined,
    bearerToken: env.BOXRUN_TOKEN,
    executionTransport: env.BOXRUN_EXEC_TRANSPORT === "sse"
      ? "sse"
      : env.BOXRUN_EXEC_TRANSPORT === "websocket" || process.env.NODE_ENV !== "test"
        ? "websocket"
        : "sse",
    sessionId: ctx.sessionId,
    ...(ctx.allocationId === undefined ? {} : {
      name: `oma-${createHash("sha256").update(JSON.stringify([ctx.workspaceId, ctx.environmentId, ctx.sessionId, ctx.allocationId])).digest("hex").slice(0, 30)}`,
    }),
  });
}, { capabilities: { allocationIsolation: true } });

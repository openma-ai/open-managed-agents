// Native 8-bit-clean 3-pipe stdio duplex transports for mabox sandboxes
// (ADR-020):
//   1. Cloud / Edge mode: RFC 6455 Binary WebSocket to
//      `GET /_mabox/agent/{sandbox}/stdio` using `mabox_core::stdio` 1-byte
//      channel tags (0x00 stdin, 0x01 stdout, 0x02 stderr, 0x03 stdin EOF,
//      0x04 exit i32 BE, 0x05 error UTF-8).
//   2. Local `mabox dev` mode: direct Virtio-VSOCK Unix socket connection to
//      `mabox-guest-agent` port 1024 (`CONNECT 1024\n` -> 4-byte BE length-
//      prefixed JSON `mabox-protocol` `InteractiveStart` / `InteractiveInput` /
//      `InteractiveEof` / `ExecOutput` / `ExecFinished`).
//
// Zero PTY, zero SSH, zero external dependencies.
import { existsSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { Buffer } from "node:buffer";
import type { SandboxDuplexProcess } from "@open-managed-agents/sandbox";

const GUEST_AGENT_VSOCK_PORT = 1024;
const PROTOCOL_VERSION = 1;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const WS_AGENT_SUBPROTOCOL_PREFIX = "mabox-agent-token.";

export const STDIO_CH_STDIN = 0x00;
export const STDIO_CH_STDOUT = 0x01;
export const STDIO_CH_STDERR = 0x02;
export const STDIO_CH_STDIN_EOF = 0x03;
export const STDIO_CH_EXIT = 0x04;
export const STDIO_CH_ERROR = 0x05;

export interface MaboxDuplexSpawnRequest {
  program: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  confirmSandboxGone?: () => Promise<boolean>;
}

/** Resolves the host-side Virtio-VSOCK Unix domain socket path for a running
 *  local `mabox dev` (AppleVZ or Firecracker) sandbox. */
export function resolveLocalVsockSocket(sandboxId: string, stateDir?: string): string | undefined {
  const base = stateDir && stateDir.trim().length > 0
    ? stateDir.trim()
    : join(homedir(), ".mabox", "state");

  // AppleVZ writes `<state_dir>/vz/sandboxes/<id>/vm-config.json` with `vsock_socket_path`.
  const vzConfigPath = join(base, "vz", "sandboxes", sandboxId, "vm-config.json");
  if (existsSync(vzConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(vzConfigPath, "utf8")) as { vsock_socket_path?: unknown };
      if (typeof parsed.vsock_socket_path === "string" && existsSync(parsed.vsock_socket_path)) {
        return parsed.vsock_socket_path;
      }
    } catch {
      // Ignore unreadable metadata and try Firecracker layout.
    }
  }

  // Firecracker writes `<state_dir>/sandboxes/<id>/vsock.sock`.
  const fcSocket = join(base, "sandboxes", sandboxId, "vsock.sock");
  if (existsSync(fcSocket)) return fcSocket;

  return undefined;
}

interface GuestProtocolFrame {
  version: number;
  request_id: number;
  payload:
    | { kind: "interactive_start"; program: string; args: string[]; cwd: string | null; env?: Record<string, string> }
    | { kind: "interactive_input"; data: number[] }
    | { kind: "interactive_eof" }
    | { kind: "accepted" }
    | { kind: "exec_output"; stream: "stdout" | "stderr"; data: number[] }
    | { kind: "exec_finished"; exit_code: number }
    | { kind: "error"; code: string; message: string };
}

function encodeGuestFrame(frame: GuestProtocolFrame): Buffer {
  const json = Buffer.from(JSON.stringify(frame), "utf8");
  if (json.length > MAX_FRAME_BYTES) {
    throw new Error(`Mabox guest frame exceeds ${MAX_FRAME_BYTES} byte limit`);
  }
  const out = Buffer.allocUnsafe(4 + json.length);
  out.writeUInt32BE(json.length, 0);
  json.copy(out, 4);
  return out;
}

function writeSocketAll(socket: Socket, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed || !socket.writable) {
      reject(new Error("Mabox stdio transport is closed"));
      return;
    }
    socket.write(data, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function createPipeStreams() {
  let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
  let stderrController!: ReadableStreamDefaultController<Uint8Array>;
  let settled = false;

  const stdout = new ReadableStream<Uint8Array>({
    start(controller) { stdoutController = controller; },
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(controller) { stderrController = controller; },
  });

  const enqueue = (channel: "stdout" | "stderr", bytes: Uint8Array) => {
    if (settled || bytes.byteLength === 0) return;
    try {
      (channel === "stdout" ? stdoutController : stderrController).enqueue(bytes);
    } catch {
      // Consumer may have cancelled its stream.
    }
  };

  const close = (error?: Error) => {
    if (settled) return;
    settled = true;
    for (const controller of [stdoutController, stderrController]) {
      try {
        if (error) controller.error(error);
        else controller.close();
      } catch {
        // Already closed or cancelled.
      }
    }
  };

  return { stdout, stderr, enqueue, close };
}

/** Spawns a 3-pipe duplex process directly over a local `mabox dev`
 *  Virtio-VSOCK Unix socket (`CONNECT 1024\n` + length-prefixed JSON frames). */
export async function spawnVsockDuplexProcess(
  socketPath: string,
  req: MaboxDuplexSpawnRequest,
): Promise<SandboxDuplexProcess> {
  const socket = createConnection(socketPath);
  const requestId = 1;

  // Phase 1: CONNECT 1024\n handshake + InteractiveStart -> Accepted
  let leftover: Buffer = Buffer.alloc(0);
  await new Promise<void>((resolve, reject) => {
    let phase: "handshake" | "accepted" = "handshake";
    let buf: Buffer = Buffer.alloc(0);
    let done = false;

    const fail = (err: Error) => {
      if (done) return;
      done = true;
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      socket.destroy();
      reject(err);
    };

    const onError = (err: Error) => fail(new Error(`Mabox vsock stdio connect failed: ${err.message}`));
    const onClose = () => fail(new Error("Mabox vsock closed before InteractiveStart was accepted"));

    const onData = (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);

      if (phase === "handshake") {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          if (buf.length > 256) fail(new Error("Mabox vsock handshake line too long"));
          return;
        }
        const line = buf.subarray(0, nl).toString("utf8").trim();
        buf = buf.subarray(nl + 1);
        if (!line.startsWith("OK ")) {
          fail(new Error(`Mabox vsock CONNECT rejected: ${line}`));
          return;
        }
        phase = "accepted";
        const startFrame = encodeGuestFrame({
          version: PROTOCOL_VERSION,
          request_id: requestId,
          payload: {
            kind: "interactive_start",
            program: req.program,
            args: req.args,
            cwd: req.cwd ?? null,
            ...(Object.keys(req.env).length > 0 ? { env: req.env } : {}),
          },
        });
        socket.write(startFrame);
      }

      if (phase === "accepted") {
        if (buf.length < 4) return;
        const len = buf.readUInt32BE(0);
        if (len > MAX_FRAME_BYTES) {
          fail(new Error(`Mabox vsock frame too large: ${len}`));
          return;
        }
        if (buf.length < 4 + len) return;
        const frameBuf = buf.subarray(4, 4 + len);
        leftover = buf.subarray(4 + len);
        let reply: GuestProtocolFrame;
        try {
          reply = JSON.parse(frameBuf.toString("utf8")) as GuestProtocolFrame;
        } catch (err) {
          fail(new Error(`Mabox vsock invalid JSON reply: ${(err as Error).message}`));
          return;
        }
        if (reply.payload.kind === "accepted") {
          done = true;
          socket.removeListener("data", onData);
          socket.removeListener("error", onError);
          socket.removeListener("close", onClose);
          resolve();
          return;
        }
        if (reply.payload.kind === "error") {
          fail(new Error(`Mabox guest InteractiveStart rejected (${reply.payload.code}): ${reply.payload.message}`));
          return;
        }
        fail(new Error(`Mabox guest unexpected InteractiveStart reply: ${reply.payload.kind}`));
      }
    };

    socket.once("connect", () => {
      socket.write(`CONNECT ${GUEST_AGENT_VSOCK_PORT}\n`);
    });
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });

  // Phase 2: steady-state 3-pipe streaming
  const pipes = createPipeStreams();
  let exitSettled = false;
  let requestedKillSignal: "SIGTERM" | "SIGKILL" | null = null;
  let resolveExited!: (result: { code: number | null; signal: string | null }) => void;
  let rejectExited!: (error: Error) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    resolveExited = resolve;
    rejectExited = reject;
  });

  const settleExit = (result: { code: number | null; signal: string | null }) => {
    if (exitSettled) return;
    exitSettled = true;
    pipes.close();
    resolveExited(result);
  };

  const failExit = (error: Error) => {
    if (exitSettled) return;
    exitSettled = true;
    pipes.close(error);
    rejectExited(error);
  };

  let rxBuf: Buffer = Buffer.alloc(0);
  const processIncoming = (chunk: Buffer) => {
    if (chunk.length > 0) {
      rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);
    }
    while (rxBuf.length >= 4) {
      const len = rxBuf.readUInt32BE(0);
      if (len > MAX_FRAME_BYTES) {
        socket.destroy();
        failExit(new Error(`Mabox vsock frame exceeds limit (${len})`));
        return;
      }
      if (rxBuf.length < 4 + len) return;
      const body = rxBuf.subarray(4, 4 + len);
      rxBuf = rxBuf.subarray(4 + len);

      let frame: GuestProtocolFrame;
      try {
        frame = JSON.parse(body.toString("utf8")) as GuestProtocolFrame;
      } catch (err) {
        socket.destroy();
        failExit(new Error(`Mabox vsock invalid JSON frame: ${(err as Error).message}`));
        return;
      }

      if (frame.payload.kind === "exec_output") {
        pipes.enqueue(frame.payload.stream, Uint8Array.from(frame.payload.data));
      } else if (frame.payload.kind === "exec_finished") {
        settleExit({ code: frame.payload.exit_code, signal: null });
        socket.end();
        return;
      } else if (frame.payload.kind === "error") {
        socket.destroy();
        failExit(new Error(`Mabox guest stdio error (${frame.payload.code}): ${frame.payload.message}`));
        return;
      }
    }
  };

  socket.on("data", processIncoming);
  socket.on("error", (err) => {
    if (requestedKillSignal !== null) {
      settleExit({ code: null, signal: requestedKillSignal });
    } else {
      failExit(new Error(`Mabox vsock transport error: ${err.message}`));
    }
  });
  socket.on("close", () => {
    if (requestedKillSignal !== null) {
      settleExit({ code: null, signal: requestedKillSignal });
    } else {
      failExit(new Error("Mabox vsock stdio stream closed before process exit"));
    }
  });

  if (leftover.length > 0) {
    processIncoming(leftover);
  }

  const stdin = new WritableStream<Uint8Array>({
    async write(chunk) {
      if (exitSettled) return;
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (bytes.byteLength === 0) return;
      // Split large writes so JSON byte array stays well below MAX_FRAME_BYTES.
      const maxChunk = 128 * 1024;
      for (let off = 0; off < bytes.byteLength; off += maxChunk) {
        const slice = bytes.subarray(off, Math.min(off + maxChunk, bytes.byteLength));
        await writeSocketAll(
          socket,
          encodeGuestFrame({
            version: PROTOCOL_VERSION,
            request_id: requestId,
            payload: { kind: "interactive_input", data: Array.from(slice) },
          }),
        );
      }
    },
    async close() {
      if (exitSettled || socket.destroyed) return;
      await writeSocketAll(
        socket,
        encodeGuestFrame({
          version: PROTOCOL_VERSION,
          request_id: requestId,
          payload: { kind: "interactive_eof" },
        }),
      ).catch(() => undefined);
    },
    abort() {
      if (!exitSettled) {
        requestedKillSignal ??= "SIGTERM";
        socket.destroy();
      }
    },
  });

  return {
    stdin,
    stdout: pipes.stdout,
    stderr: pipes.stderr,
    exited,
    ...(req.confirmSandboxGone ? { confirmSandboxGone: req.confirmSandboxGone } : {}),
    kill: async (signal = "SIGTERM") => {
      if (exitSettled) return;
      requestedKillSignal = signal;
      // Closing the vsock stream causes mabox-guest-agent to immediately
      // `kill_and_reap` the interactive child process.
      socket.destroy();
      settleExit({ code: null, signal });
    },
  };
}

/** Encodes a `mabox_core::stdio` binary WebSocket frame (1-byte channel tag + payload). */
export function encodeStdioWsFrame(channel: number, payload?: Uint8Array): Uint8Array {
  if (!payload || payload.byteLength === 0) return Uint8Array.of(channel);
  const out = new Uint8Array(1 + payload.byteLength);
  out[0] = channel;
  out.set(payload, 1);
  return out;
}

/** Spawns a 3-pipe duplex process through `mabox-edge-proxy`
 *  (`GET /_mabox/agent/{sandbox}/stdio` RFC 6455 Binary WebSocket). */
export async function spawnEdgeWsDuplexProcess(opts: {
  edgeEndpoint: string;
  sandboxId: string;
  agentToken?: string;
  req: MaboxDuplexSpawnRequest;
}): Promise<SandboxDuplexProcess> {
  const wsBase = opts.edgeEndpoint
    .replace(/\/+$/u, "")
    .replace(/^http:\/\//iu, "ws://")
    .replace(/^https:\/\//iu, "wss://");

  const params = new URLSearchParams();
  params.set("program", opts.req.program);
  for (const arg of opts.req.args) params.append("arg", arg);
  if (opts.req.cwd) params.set("cwd", opts.req.cwd);
  for (const [k, v] of Object.entries(opts.req.env)) {
    params.append("env", `${k}=${v}`);
  }

  const url = `${wsBase}/_mabox/agent/${encodeURIComponent(opts.sandboxId)}/stdio?${params.toString()}`;
  const protocols = opts.agentToken
    ? ["mabox-stdio.v1", `${WS_AGENT_SUBPROTOCOL_PREFIX}${opts.agentToken}`]
    : ["mabox-stdio.v1"];

  const ws = new globalThis.WebSocket(url, protocols);
  ws.binaryType = "arraybuffer";

  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
      resolve();
    };
    const onError = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("close", onClose);
      reject(new Error("Mabox edge stdio WebSocket failed to connect"));
    };
    const onClose = (ev: CloseEvent) => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      reject(new Error(`Mabox edge stdio WebSocket closed before open (code ${ev.code})`));
    };
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onError, { once: true });
    ws.addEventListener("close", onClose, { once: true });
  });

  const pipes = createPipeStreams();
  let exitSettled = false;
  let requestedKillSignal: "SIGTERM" | "SIGKILL" | null = null;
  let resolveExited!: (result: { code: number | null; signal: string | null }) => void;
  let rejectExited!: (error: Error) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    resolveExited = resolve;
    rejectExited = reject;
  });

  const settleExit = (result: { code: number | null; signal: string | null }) => {
    if (exitSettled) return;
    exitSettled = true;
    pipes.close();
    resolveExited(result);
  };

  const failExit = (error: Error) => {
    if (exitSettled) return;
    exitSettled = true;
    pipes.close(error);
    rejectExited(error);
  };

  ws.addEventListener("message", (event: MessageEvent) => {
    const raw = event.data instanceof ArrayBuffer
      ? new Uint8Array(event.data)
      : ArrayBuffer.isView(event.data)
        ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
        : undefined;
    if (!raw || raw.byteLength === 0) return;

    const tag = raw[0]!;
    const payload = raw.subarray(1);
    if (tag === STDIO_CH_STDOUT) {
      pipes.enqueue("stdout", payload);
    } else if (tag === STDIO_CH_STDERR) {
      pipes.enqueue("stderr", payload);
    } else if (tag === STDIO_CH_EXIT && payload.byteLength === 4) {
      const code = new DataView(payload.buffer, payload.byteOffset, 4).getInt32(0, false);
      settleExit({ code, signal: null });
      ws.close(1000, "exited");
    } else if (tag === STDIO_CH_ERROR) {
      const msg = new TextDecoder().decode(payload);
      failExit(new Error(`Mabox edge stdio error: ${msg}`));
      ws.close(1011, "error");
    }
  });

  ws.addEventListener("error", () => {
    if (requestedKillSignal !== null) {
      settleExit({ code: null, signal: requestedKillSignal });
    } else {
      failExit(new Error("Mabox edge stdio WebSocket transport error"));
    }
  });

  ws.addEventListener("close", () => {
    if (requestedKillSignal !== null) {
      settleExit({ code: null, signal: requestedKillSignal });
    } else {
      failExit(new Error("Mabox edge stdio WebSocket closed before process exit"));
    }
  });

  const stdin = new WritableStream<Uint8Array>({
    write(chunk) {
      if (exitSettled || ws.readyState !== globalThis.WebSocket.OPEN) return;
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (bytes.byteLength === 0) return;
      ws.send(encodeStdioWsFrame(STDIO_CH_STDIN, bytes));
    },
    close() {
      if (exitSettled || ws.readyState !== globalThis.WebSocket.OPEN) return;
      ws.send(encodeStdioWsFrame(STDIO_CH_STDIN_EOF));
    },
    abort() {
      if (!exitSettled) {
        requestedKillSignal ??= "SIGTERM";
        ws.close(1000, "aborted");
      }
    },
  });

  return {
    stdin,
    stdout: pipes.stdout,
    stderr: pipes.stderr,
    exited,
    ...(opts.req.confirmSandboxGone ? { confirmSandboxGone: opts.req.confirmSandboxGone } : {}),
    kill: async (signal = "SIGTERM") => {
      if (exitSettled) return;
      requestedKillSignal = signal;
      ws.close(1000, signal);
      settleExit({ code: null, signal });
    },
  };
}

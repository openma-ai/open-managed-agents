// A fake of the `@boxd-sh/sdk` surface the adapter uses. Its behaviour
// follows what the real SDK did against live machines: a timed-out exec
// rejects with "exec timed out after <ms>ms", closing a stream exec cancels
// the call (wait() and the output iterators reject with "Cancelled on
// client"), a missing machine or file rejects with NotFoundError, hibernate
// returns at once with the machine reading "suspended" (it reads "hibernated"
// once that completes), wake brings either back (waitUntilReady alone does
// not), and files belong to one machine.
import { ExecStream } from "@boxd-sh/sdk";
import type { BoxdClient, BoxdExecResult, BoxdMachineInfo, BoxdSdkModule } from "../src/boxd";

export class FakeNotFoundError extends Error {}
export class FakeRateLimitError extends Error {}
export class FakeConflictError extends Error {}

export type Call = { method: string; id?: string; params?: unknown };

/** The SDK's own ExecStream over a fake transport. Cancelling behaves like
 * the gRPC transport did live: the call fails with "Cancelled on client",
 * which rejects wait() and the output iterators. */
export class FakeExecStream {
  readonly written: Uint8Array[] = [];
  ended = false;
  closed = false;
  readonly stream: ExecStream;
  constructor() {
    this.stream = new ExecStream({
      write: (data) => { this.written.push(data); },
      end: () => { this.ended = true; },
      resize: () => undefined,
      cancel: () => {
        if (this.closed) return;
        this.closed = true;
        this.fail(new Error("Cancelled on client"));
      },
    });
  }
  get stdout() { return this.stream.stdout; }
  get stderr() { return this.stream.stderr; }
  /** The remote process exits on its own. */
  exit(code: number) {
    this.stream.stdout.close();
    this.stream.stderr.close();
    this.stream._setExit(code);
  }
  /** The call fails, as when the connection drops. */
  fail(error: Error) {
    this.stream.stdout.fail(error);
    this.stream.stderr.fail(error);
    this.stream._setError(error as never);
  }
}

export interface FakeBoxd {
  calls: Call[];
  files: Map<string, Uint8Array>;
  streams: FakeExecStream[];
  constructed: Array<{ apiKey: string; region?: string }>;
  /** Next exec results, in order; default exit 0 with no output. */
  execResults: Array<BoxdExecResult | Error>;
  failReady?: Error;
  /** waitUntilReady never settles. */
  hangReady?: boolean;
  /** Runs when waitUntilReady is called, while the machine is being made. */
  onReady?: () => void;
  failDelete?: Error;
  /** Machines by id, as get and list see them. Deleted machines are removed. */
  machines: Map<string, BoxdMachineInfo>;
  failGet?: Error;
  failList?: Error;
  failHibernate?: Error;
  failWake?: Error;
  closed: number;
  sdk: BoxdSdkModule;
}

export function fakeBoxd(): FakeBoxd {
  const state: FakeBoxd = {
    calls: [], files: new Map(), streams: [], constructed: [], execResults: [], closed: 0, machines: new Map(),
    sdk: undefined as unknown as BoxdSdkModule,
  };
  let created = 0;
  const client: BoxdClient = {
    async close() {
      state.closed += 1;
    },
    machines: {
      async create(params) {
        state.calls.push({ method: "create", params });
        created += 1;
        const machine: BoxdMachineInfo = {
          id: `machine-${created}`,
          name: String(params.name),
          status: "running",
          labels: { ...(params.labels as Record<string, string> | undefined) },
          createdAt: new Date(Date.UTC(2026, 11, 9, 10, created)),
        };
        state.machines.set(machine.id, machine);
        return { id: machine.id, name: machine.name };
      },
      async get(id) {
        state.calls.push({ method: "get", id });
        if (state.failGet) throw state.failGet;
        const machine = state.machines.get(id);
        if (machine === undefined) throw new FakeNotFoundError(`machine ${id} not found`);
        return { ...machine };
      },
      async list(params) {
        state.calls.push({ method: "list", params });
        if (state.failList) throw state.failList;
        // Like the server: every given label must match.
        return [...state.machines.values()]
          .filter((machine) => Object.entries(params.labels ?? {}).every(([key, value]) => machine.labels[key] === value))
          .map((machine) => ({ ...machine }));
      },
      async hibernate(id) {
        state.calls.push({ method: "hibernate", id });
        if (state.failHibernate) throw state.failHibernate;
        const machine = state.machines.get(id);
        if (machine === undefined) throw new FakeNotFoundError(`machine ${id} not found`);
        machine.status = "suspended";
      },
      async wake(id) {
        state.calls.push({ method: "wake", id });
        if (state.failWake) throw state.failWake;
        state.machines.get(id)!.status = "running";
      },
      async start(id) {
        state.calls.push({ method: "start", id });
        state.machines.get(id)!.status = "running";
      },
      async waitUntilReady(id, params) {
        state.calls.push({ method: "waitUntilReady", id, params });
        state.onReady?.();
        if (state.hangReady) await new Promise(() => undefined);
        if (state.failReady) throw state.failReady;
        const machine = state.machines.get(id);
        if (machine !== undefined && ["hibernated", "suspended", "stopped"].includes(machine.status)) {
          throw new Error(`machine ${machine.name} did not reach 'running' within ${String(params?.timeout)}ms`);
        }
        if (machine !== undefined) machine.status = "running";
        return {};
      },
      async exec(id, params) {
        state.calls.push({ method: "exec", id, params });
        const next = state.execResults.shift();
        if (next instanceof Error) throw next;
        return next ?? { stdout: "", stderr: "", exitCode: 0 };
      },
      streamExec(id, params) {
        state.calls.push({ method: "streamExec", id, params });
        const stream = new FakeExecStream();
        state.streams.push(stream);
        return stream.stream;
      },
      async delete(id) {
        state.calls.push({ method: "delete", id });
        if (state.failDelete) throw state.failDelete;
        if (!state.machines.delete(id)) throw new FakeNotFoundError(`machine ${id} not found`);
      },
      files: {
        async upload(id, path, source) {
          state.calls.push({ method: "upload", id, params: { path } });
          state.files.set(`${id}:${path}`, source);
          return source.byteLength;
        },
        async download(id, path) {
          state.calls.push({ method: "download", id, params: { path } });
          const data = state.files.get(`${id}:${path}`);
          if (data === undefined) throw new FakeNotFoundError(`no such file: ${path}`);
          return data;
        },
      },
    },
  };
  state.sdk = {
    Boxd: class {
      machines = client.machines;
      close = client.close;
      constructor(options: { apiKey: string; region?: string }) { state.constructed.push(options); }
    } as unknown as BoxdSdkModule["Boxd"],
    NotFoundError: FakeNotFoundError,
    RateLimitError: FakeRateLimitError,
    ConflictError: FakeConflictError,
  };
  return state;
}

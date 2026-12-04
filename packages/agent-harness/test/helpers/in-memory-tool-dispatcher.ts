import {
  InMemoryToolRequestStore,
  ToolRequestDispatcher,
  ToolRequestWorker,
  type ToolDispatcherPort,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";

type ExecutableToolMap = Record<
  string,
  { execute?: (input: unknown, options?: { toolCallId?: string; messages?: unknown[]; abortSignal?: AbortSignal }) => Promise<unknown> }
>;

/**
 * In-memory durable dispatcher + worker harness for unit tests.
 * Routes every non-MCP tool call through `ToolRequestDispatcher` ->
 * `InMemoryToolRequestStore` -> `ToolRequestWorker` so tests exercise the same
 * capability, concurrency, and unknown-outcome boundaries as production hosts.
 */
export function createInMemoryToolDispatcher(
  getTools: () => ExecutableToolMap,
  options: {
    workspaceId?: string;
    sessionId?: string;
    pollLimit?: number;
    maxSessionConcurrency?: number;
  } = {},
): {
  dispatcher: ToolDispatcherPort;
  store: InMemoryToolRequestStore;
  worker: ToolRequestWorker;
} {
  const workspaceId = options.workspaceId ?? "ws_test";
  const sessionId = options.sessionId ?? "ses_test";
  const store = new InMemoryToolRequestStore();
  const worker = new ToolRequestWorker({
    store,
    workerId: "test-worker",
    leaseTtlMs: 30_000,
    pollLimit: options.pollLimit ?? 4,
    maxSessionConcurrency: options.maxSessionConcurrency ?? 4,
    execute: async (request, signal) => {
      const tool = getTools()[request.toolName];
      if (!tool?.execute) {
        return {
          status: "failed",
          isError: true,
          content: `Tool ${request.toolName} has no executable handler`,
        };
      }
      const value = await tool.execute(request.args, {
        toolCallId: request.toolUseId,
        messages: [],
        abortSignal: signal,
      });
      return {
        status: "succeeded",
        isError: false,
        content: value,
      };
    },
  });

  const controller = new AbortController();
  let polling = false;
  let dirty = false;
  const pump = (): void => {
    if (polling) {
      dirty = true;
      return;
    }
    polling = true;
    void (async () => {
      try {
        do {
          dirty = false;
          const { started } = await worker.pollAndStart(controller.signal, { workspaceId, sessionId });
          for (const task of started) {
            void task.finally(() => pump());
          }
        } while (dirty);
      } finally {
        polling = false;
      }
    })();
  };

  const dispatcher = new ToolRequestDispatcher({
    store,
    workspaceId,
    sessionId,
    pollIntervalMs: 5,
    parkAfterEnqueue: false,
    onEnqueued: () => {
      // Defer by a microtask so synchronous parallel batch enqueues enter the
      // store together before the worker polls its first batch.
      queueMicrotask(pump);
    },
  });

  return { dispatcher, store, worker };
}

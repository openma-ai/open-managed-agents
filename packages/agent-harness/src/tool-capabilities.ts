import {
  DEFAULT_TOOL_EXECUTION_CAPABILITY,
  normalizeToolResourcePath,
  resolveToolExecutionCapability,
  type ResolvedToolExecutionCapability,
  type ToolExecutionCapability,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import type { SandboxPort } from "./interface";

export type { ResolvedToolExecutionCapability, ToolExecutionCapability };
export { DEFAULT_TOOL_EXECUTION_CAPABILITY };

export interface ToolWithExecutionCapability {
  executionCapability?: ToolExecutionCapability;
}

/** Attach an explicit execution capability to a tool definition. */
export function withToolExecutionCapability<T extends object>(
  toolDefinition: T,
  capability: ToolExecutionCapability,
): T & ToolWithExecutionCapability {
  return Object.assign(toolDefinition, { executionCapability: capability });
}

/** Read a tool's explicitly declared execution capability (never inferred by name). */
export function getDeclaredToolCapability(toolDefinition: unknown): ToolExecutionCapability | undefined {
  if (!toolDefinition || typeof toolDefinition !== "object") return undefined;
  const candidate = (toolDefinition as ToolWithExecutionCapability).executionCapability;
  if (!candidate || typeof candidate !== "object") return undefined;
  return candidate;
}

/** Resolve the effective concurrency & resource lock key for a single call.
 * Fails closed to `exclusive` + `sideEffects: true` whenever undeclared or incomplete. */
export function resolveToolCapability(
  toolDefinition: unknown,
  args: unknown,
): ResolvedToolExecutionCapability {
  return resolveToolExecutionCapability(getDeclaredToolCapability(toolDefinition), args);
}

/** Derive a normalized `file:<posix-path>` resource key from standard file-tool arguments. */
export function filePathResourceKey(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  const raw = typeof record.file_path === "string"
    ? record.file_path
    : typeof record.path === "string"
      ? record.path
      : undefined;
  return normalizeToolResourcePath(raw, "file");
}

/** Derive a normalized `dir:<posix-path>` resource key for directory-scoped read tools
 * (`glob`, `grep`). Defaults to `dir:/` when `path` is omitted so directory-wide reads
 * still respect admission barriers behind queued file mutations anywhere in the sandbox
 * while remaining parallel with other `parallel_safe` reads. */
export function dirPathResourceKey(args: unknown): string {
  if (args && typeof args === "object") {
    const record = args as Record<string, unknown>;
    const raw = typeof record.path === "string"
      ? record.path
      : typeof record.dir === "string"
        ? record.dir
        : undefined;
    const normalized = normalizeToolResourcePath(raw, "dir");
    if (normalized) return normalized;
  }
  return "dir:/";
}

const DISPATCHER_SANDBOX_ERROR =
  "Model dispatcher must not invoke SandboxPort directly; execute tools through the durable tool worker.";

/**
 * Guardrail SandboxPort passed into `buildTools` on the model-dispatcher side.
 * Proves structurally that the model turn only sees tool schemas/capabilities and
 * can never execute shell commands or filesystem I/O inside the dispatcher.
 */
export function createDispatcherForbiddenSandbox(workspaceRoot?: string): SandboxPort {
  const fail = (): Promise<never> => Promise.reject(new Error(DISPATCHER_SANDBOX_ERROR));
  return {
    exec: fail,
    readFile: fail,
    writeFile: fail,
    readFileBytes: fail,
    writeFileBytes: fail,
    startProcess: fail,
    ...(workspaceRoot !== undefined ? { resolveWorkspaceRoot: async () => workspaceRoot } : {}),
  };
}

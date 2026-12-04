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
export { bashToolExecutionCapability, isReadOnlyBashCommand } from "./bash-readonly";

/** Resolve execution capability for an MCP tool from its MCP protocol annotations.
 * Fails closed to `exclusive` + `sideEffects: true` unless the server explicitly
 * marks `readOnlyHint: true` and does not mark `destructiveHint: true`. */
export function mcpToolExecutionCapability(definition: {
  annotations?: Record<string, unknown>;
}): ToolExecutionCapability {
  const annotations = definition.annotations;
  if (annotations?.readOnlyHint === true && annotations?.destructiveHint !== true) {
    return { concurrency: "parallel_safe", sideEffects: false };
  }
  return { concurrency: "exclusive", sideEffects: true };
}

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

/** Derive a normalized `file:<posix-path>` resource key from standard file-tool arguments.
 * When `workspaceRoot` is `null` (cold deferred sandbox whose image WORKDIR is not yet known),
 * absolute paths still normalize while relative paths fail closed (`undefined` for writes,
 * `"dir:/"` when `readFallbackDir` is true so parallel reads remain safe against any write). */
export function filePathResourceKey(
  args: unknown,
  workspaceRoot: string | null = "/workspace",
  options: { readFallbackDir?: boolean } = {},
): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  const raw = typeof record.file_path === "string"
    ? record.file_path
    : typeof record.path === "string"
      ? record.path
      : undefined;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (trimmed.length === 0) return undefined;
  if (workspaceRoot === null) {
    if (!trimmed.startsWith("/")) {
      return options.readFallbackDir === true ? "dir:/" : undefined;
    }
    return normalizeToolResourcePath(trimmed, "file", "/workspace");
  }
  return normalizeToolResourcePath(trimmed, "file", workspaceRoot);
}

/** Derive a normalized `dir:<posix-path>` resource key for directory-scoped read tools
 * (`glob`, `grep`). Defaults to `dir:/` when `path` is omitted or when a relative path
 * arrives before `workspaceRoot` is known, so directory-wide reads still respect admission
 * barriers behind queued file mutations anywhere in the sandbox while staying parallel with
 * other `parallel_safe` reads. */
export function dirPathResourceKey(
  args: unknown,
  workspaceRoot: string | null = "/workspace",
): string {
  if (args && typeof args === "object") {
    const record = args as Record<string, unknown>;
    const raw = typeof record.path === "string"
      ? record.path
      : typeof record.dir === "string"
        ? record.dir
        : undefined;
    if (typeof raw === "string") {
      const trimmed = raw.trim().replaceAll("\\", "/");
      if (trimmed.length > 0) {
        if (workspaceRoot === null && !trimmed.startsWith("/")) {
          return "dir:/";
        }
        const normalized = normalizeToolResourcePath(trimmed, "dir", workspaceRoot ?? "/workspace");
        if (normalized) return normalized;
      }
    }
  }
  return "dir:/";
}

const DISPATCHER_SANDBOX_ERROR =
  "Model dispatcher must not invoke SandboxPort directly; execute tools through the durable tool worker.";

/** Marker symbol on a dispatcher SandboxPort indicating the sandbox is deferred/cold
 * and its image WORKDIR is not yet known (relative paths fail closed without booting it). */
export const DISPATCHER_WORKSPACE_ROOT_UNKNOWN = Symbol.for(
  "openma.dispatcher.workspaceRootUnknown",
);

/**
 * Guardrail SandboxPort passed into `buildTools` on the model-dispatcher side.
 * Proves structurally that the model turn only sees tool schemas/capabilities and
 * can never execute shell commands or filesystem I/O inside the dispatcher.
 */
export function createDispatcherForbiddenSandbox(workspaceRoot?: string | null): SandboxPort {
  const fail = (): Promise<never> => Promise.reject(new Error(DISPATCHER_SANDBOX_ERROR));
  return {
    exec: fail,
    readFile: fail,
    writeFile: fail,
    readFileBytes: fail,
    writeFileBytes: fail,
    startProcess: fail,
    ...(typeof workspaceRoot === "string"
      ? { resolveWorkspaceRoot: async () => workspaceRoot }
      : workspaceRoot === null
        ? { [DISPATCHER_WORKSPACE_ROOT_UNKNOWN]: true }
        : {}),
  };
}

import { normalizeToolResultText } from "@open-managed-agents/session-runtime-contract/tool-result";
import { workspaceRootOf } from "@open-managed-agents/sandbox";
import type { SandboxPort } from "./interface";

export type { SandboxPort };

export const MAX_TOOL_RESULT_CHARS = 50000;
export const DEFAULT_BASH_TIMEOUT = 120000; // 2 minutes (CC default)
export const MAX_BASH_TIMEOUT = 600000; // 10 minutes (CC max)

export const SANDBOX_LOCAL_TOOLS = [
  "bash",
  "read",
  "write",
  "edit",
  "glob",
  "grep",
] as const;

export type SandboxLocalTool = (typeof SANDBOX_LOCAL_TOOLS)[number];

const SANDBOX_LOCAL_TOOL_SET = new Set<string>(SANDBOX_LOCAL_TOOLS);

export function isSandboxLocalTool(name: string): name is SandboxLocalTool {
  return SANDBOX_LOCAL_TOOL_SET.has(name);
}

/**
 * A tool failure that already carries its complete model-facing text
 * (the same string the tool used to return, "Error: " prefix included).
 */
export class ToolFailureError extends Error {
  constructor(message: string) {
    super(normalizeToolResultText(message));
    this.name = "ToolFailureError";
  }

  override toString(): string {
    return this.message;
  }
}

export type ToolResultValue = string | Record<string, unknown>;
export type ToolExecuteOptions = { toolCallId?: string; abortSignal?: AbortSignal };

/**
 * The part of a tool failure the model can act on: the error message, plus
 * the message of its cause when that adds something. Never a stack trace.
 */
export function modelFacingError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  let msg = err.message || err.name;
  const cause = err.cause;
  if (cause !== undefined && cause !== null) {
    const causeMessage = cause instanceof Error ? cause.message || cause.name : String(cause);
    if (causeMessage && !msg.includes(causeMessage)) msg += `\ncause: ${causeMessage}`;
  }
  return msg;
}

export function withToolFailureBoundary<T>(
  fn: (args: T, toolOpts?: ToolExecuteOptions) => Promise<ToolResultValue>,
): (args: T, toolOpts?: ToolExecuteOptions) => Promise<ToolResultValue> {
  return async (args: T, toolOpts?: ToolExecuteOptions) => {
    try {
      const result = await fn(args, toolOpts);
      if (typeof result === "string" && result.trim() === "") return "(completed with no output)";
      return result;
    } catch (err) {
      if (
        err instanceof ToolFailureError
        || (err !== null && typeof err === "object" && "outcome" in err && err.outcome === "dispatched_unknown")
      ) {
        throw err;
      }
      const msg = modelFacingError(err);
      console.warn("[tool] execution failed:", err);
      const truncated = msg.length > 10000
        ? msg.slice(0, 5000) + `\n[${msg.length - 10000} characters truncated]\n` + msg.slice(-5000)
        : msg;
      throw new ToolFailureError(`Error: ${truncated}`);
    }
  };
}

export function truncateResult(result: string): string {
  if (result.length > MAX_TOOL_RESULT_CHARS) {
    return normalizeToolResultText(result.slice(0, MAX_TOOL_RESULT_CHARS)) + `\n...(truncated, total ${result.length} chars)`;
  }
  return normalizeToolResultText(result);
}

/** Shell-quote an argument safely (POSIX single-quote escaping). */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export const IMAGE_EXTENSIONS: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export const DOCUMENT_EXTENSIONS: Record<string, string> = {
  pdf: "application/pdf",
};

export async function executeBashTool(
  sandbox: SandboxPort,
  args: { command: string; timeout?: number },
): Promise<string> {
  const timeoutMs = Math.min(args.timeout || DEFAULT_BASH_TIMEOUT, MAX_BASH_TIMEOUT);
  return truncateResult(await sandbox.exec(args.command, timeoutMs));
}

export async function executeReadTool(
  sandbox: SandboxPort,
  args: { file_path: string; offset?: number; limit?: number },
): Promise<ToolResultValue> {
  const { file_path, offset, limit } = args;
  const ext = file_path.split(".").pop()?.toLowerCase() || "";
  const imageMedia = IMAGE_EXTENSIONS[ext];
  const docMedia = DOCUMENT_EXTENSIONS[ext];

  if (imageMedia || docMedia) {
    const raw = await sandbox.exec(
      `(base64 -w0 ${shellQuote(file_path)} 2>/dev/null || base64 ${shellQuote(file_path)} | tr -d '\\n')`,
    );
    const m = raw.match(/^exit=(-?\d+)\n([\s\S]*)$/);
    if (!m) return raw;
    const code = parseInt(m[1]!, 10);
    if (code !== 0) throw new ToolFailureError(`Error reading file (exit=${code}): ${m[2]!.slice(0, 200)}`);
    const data = m[2]!.trimEnd();
    if (!data) throw new ToolFailureError("Error: file is empty or unreadable");

    if (imageMedia) {
      return {
        type: "image" as const,
        source: { type: "base64" as const, media_type: imageMedia, data },
      };
    }
    return {
      type: "document" as const,
      source: { type: "base64" as const, media_type: docMedia!, data },
    };
  }

  const content = await sandbox.readFile(file_path);
  if (offset === undefined && limit === undefined) {
    return truncateResult(content);
  }
  const lines = content.split("\n");
  const start = Math.max(0, (offset ?? 1) - 1);
  const end = limit !== undefined ? start + limit : lines.length;
  const slice = lines.slice(start, end);
  return truncateResult(
    slice.map((l, i) => `${start + i + 1}\t${l}`).join("\n")
      + (end < lines.length ? `\n...(file has ${lines.length} total lines)` : ""),
  );
}

export async function executeWriteTool(
  sandbox: SandboxPort,
  args: { file_path: string; content: string },
): Promise<string> {
  return sandbox.writeFile(args.file_path, args.content);
}

export async function executeEditTool(
  sandbox: SandboxPort,
  args: { file_path: string; old_string: string; new_string: string; replace_all?: boolean },
): Promise<string> {
  const { file_path, old_string, new_string, replace_all } = args;
  const content = await sandbox.readFile(file_path);
  if (!content.includes(old_string)) {
    throw new ToolFailureError("Error: old_string not found in file");
  }
  if (!replace_all) {
    const occurrences = content.split(old_string).length - 1;
    if (occurrences > 1) {
      throw new ToolFailureError(
        `Error: old_string appears ${occurrences} times in file. `
          + `Provide more surrounding context to make it unique, or pass replace_all=true.`,
      );
    }
  }
  const updated = replace_all
    ? content.split(old_string).join(new_string)
    : content.replace(old_string, new_string);
  return sandbox.writeFile(file_path, updated);
}

export async function executeGlobTool(
  sandbox: SandboxPort,
  args: { pattern: string; path?: string },
): Promise<string> {
  const dir = args.path || await workspaceRootOf(sandbox);
  const inner = shellQuote(
    `for f in ${args.pattern}; do printf '%s\\t%s\\n' "$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null || echo 0)" "$f"; done | sort -rn | head -n 250 | cut -f2-`,
  );
  const runGlob = (bashFlags: string) =>
    sandbox.exec(`cd ${shellQuote(dir)} 2>/dev/null && bash ${bashFlags} -c ${inner}`);
  let raw = await runGlob("-O globstar -O nullglob");
  let m = raw.match(/^exit=(-?\d+)\n([\s\S]*)$/);
  if (m && parseInt(m[1]!, 10) === 2 && m[2]!.includes("globstar: invalid shell option name")) {
    // Fallback for hosts with Bash 3.2 (e.g., macOS /bin/bash without globstar).
    raw = await runGlob("-O nullglob");
    m = raw.match(/^exit=(-?\d+)\n([\s\S]*)$/);
  }
  if (!m) return raw;
  const code = parseInt(m[1]!, 10);
  const out = m[2]!.trimEnd();
  if (code !== 0) throw new ToolFailureError(truncateResult(`Error: glob exited with code ${code}\n${out}`));
  if (!out) return "No files matched the pattern";
  const files = out.split("\n").filter(Boolean);
  return truncateResult(`Found ${files.length} file${files.length === 1 ? "" : "s"}\n${files.join("\n")}`);
}

export interface GrepToolArgs {
  pattern: string;
  path?: string;
  output_mode?: "content" | "files_with_matches" | "count";
  glob?: string;
  type?: string;
  "-i"?: boolean;
  "-n"?: boolean;
  "-A"?: number;
  "-B"?: number;
  "-C"?: number;
  multiline?: boolean;
  head_limit?: number;
}

export async function executeGrepTool(
  sandbox: SandboxPort,
  args: GrepToolArgs,
): Promise<string> {
  const pattern = args.pattern;
  const dir = args.path || await workspaceRootOf(sandbox);
  const mode = args.output_mode || "files_with_matches";
  const headLimit = args.head_limit === 0 ? 0 : (args.head_limit ?? 250);
  const showLineNumbers = args["-n"] !== false && mode === "content";

  const rgProbe = await sandbox.exec(`command -v rg >/dev/null 2>&1 && echo rg || echo grep`).catch(() => "exit=0\ngrep");
  const useRg = /\brg\b/.test(rgProbe);

  const flags: string[] = [];
  if (useRg) {
    if (mode === "files_with_matches") flags.push("-l");
    else if (mode === "count") flags.push("-c");
    else if (showLineNumbers) flags.push("-n");
    if (args["-i"]) flags.push("-i");
    if (args.multiline) flags.push("-U", "--multiline-dotall");
    if (args["-A"] !== undefined) flags.push(`-A${args["-A"]}`);
    if (args["-B"] !== undefined) flags.push(`-B${args["-B"]}`);
    if (args["-C"] !== undefined) flags.push(`-C${args["-C"]}`);
    if (args.glob) flags.push(`--glob=${shellQuote(args.glob)}`);
    if (args.type) flags.push(`--type=${shellQuote(args.type)}`);
  } else {
    if (mode === "files_with_matches") flags.push("-l");
    else if (mode === "count") flags.push("-c");
    else if (showLineNumbers) flags.push("-n");
    if (args["-i"]) flags.push("-i");
    if (args["-A"] !== undefined) flags.push(`-A${args["-A"]}`);
    if (args["-B"] !== undefined) flags.push(`-B${args["-B"]}`);
    if (args["-C"] !== undefined) flags.push(`-C${args["-C"]}`);
    if (args.glob) flags.push(`--include=${shellQuote(args.glob)}`);
    flags.push("-r");
  }

  const limitPipe = headLimit > 0 ? ` | head -n ${headLimit}` : "";
  const cmd = useRg
    ? `set -o pipefail; rg ${flags.join(" ")} ${shellQuote(pattern)} ${shellQuote(dir)}${limitPipe}`
    : `set -o pipefail; grep ${flags.join(" ")} ${shellQuote(pattern)} ${shellQuote(dir)}${limitPipe}`;

  const raw = await sandbox.exec(cmd);
  const m = raw.match(/^exit=(-?\d+)\n([\s\S]*)$/);
  if (!m) return raw;
  const code = parseInt(m[1]!, 10);
  const out = m[2]!.trimEnd();

  if (code === 0 || code === 141) {
    if (!out) {
      return mode === "count" ? "0\n" : "(matches found, but result body is empty)";
    }
    if (mode === "files_with_matches") {
      const files = out.split("\n").filter(Boolean);
      return truncateResult(`Found ${files.length} file${files.length === 1 ? "" : "s"}\n${files.join("\n")}`);
    }
    if (mode === "count") {
      const lines = out.split("\n").filter(Boolean);
      let total = 0;
      for (const line of lines) {
        const cm = line.match(/:(\d+)$/);
        if (cm) total += parseInt(cm[1]!, 10);
      }
      return truncateResult(`${out}\n\nFound ${total} total occurrences across ${lines.length} file${lines.length === 1 ? "" : "s"}.`);
    }
    return truncateResult(out);
  }
  if (code === 1) {
    return "No matches found";
  }
  throw new ToolFailureError(truncateResult(`Error: grep exited with code ${code}\n${out}`));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireStringField(args: Record<string, unknown>, field: string, allowEmpty = false): string {
  const val = args[field];
  if (typeof val !== "string" || (!allowEmpty && val.length === 0)) {
    throw new ToolFailureError(`Error: ${field} must be a${allowEmpty ? "" : " non-empty"} string`);
  }
  return val;
}

function optionalStringField(args: Record<string, unknown>, field: string): string | undefined {
  const val = args[field];
  if (val === undefined) return undefined;
  if (typeof val !== "string") throw new ToolFailureError(`Error: ${field} must be a string`);
  return val;
}

function optionalNumberField(args: Record<string, unknown>, field: string): number | undefined {
  const val = args[field];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new ToolFailureError(`Error: ${field} must be a finite number`);
  }
  return val;
}

function optionalBooleanField(args: Record<string, unknown>, field: string): boolean | undefined {
  const val = args[field];
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") throw new ToolFailureError(`Error: ${field} must be a boolean`);
  return val;
}

/**
 * Execute one sandbox-local built-in tool call inside the container without
 * importing AI SDK / MCP / Zod runtime dependencies.
 */
export const executeSandboxLocalTool = async (
  sandbox: SandboxPort,
  toolName: string,
  rawArgs: unknown,
  toolOpts?: ToolExecuteOptions,
): Promise<ToolResultValue> =>
  withToolFailureBoundary(async () => {
    if (!isSandboxLocalTool(toolName)) {
      throw new ToolFailureError(`Tool "${toolName}" is not permitted in sandbox-local worker`);
    }
    if (!isPlainRecord(rawArgs)) {
      throw new ToolFailureError(`Invalid arguments for tool "${toolName}": expected object`);
    }
    switch (toolName) {
      case "bash":
        return executeBashTool(sandbox, {
          command: requireStringField(rawArgs, "command"),
          timeout: optionalNumberField(rawArgs, "timeout"),
        });
      case "read":
        return executeReadTool(sandbox, {
          file_path: requireStringField(rawArgs, "file_path"),
          offset: optionalNumberField(rawArgs, "offset"),
          limit: optionalNumberField(rawArgs, "limit"),
        });
      case "write":
        return executeWriteTool(sandbox, {
          file_path: requireStringField(rawArgs, "file_path"),
          content: requireStringField(rawArgs, "content", true),
        });
      case "edit":
        return executeEditTool(sandbox, {
          file_path: requireStringField(rawArgs, "file_path"),
          old_string: requireStringField(rawArgs, "old_string", true),
          new_string: requireStringField(rawArgs, "new_string", true),
          replace_all: optionalBooleanField(rawArgs, "replace_all"),
        });
      case "glob":
        return executeGlobTool(sandbox, {
          pattern: requireStringField(rawArgs, "pattern"),
          path: optionalStringField(rawArgs, "path"),
        });
      case "grep": {
        const mode = rawArgs.output_mode;
        if (
          mode !== undefined
          && mode !== "content"
          && mode !== "files_with_matches"
          && mode !== "count"
        ) {
          throw new ToolFailureError("Error: output_mode must be content, files_with_matches, or count");
        }
        return executeGrepTool(sandbox, {
          pattern: requireStringField(rawArgs, "pattern"),
          path: optionalStringField(rawArgs, "path"),
          output_mode: mode,
          glob: optionalStringField(rawArgs, "glob"),
          type: optionalStringField(rawArgs, "type"),
          "-i": optionalBooleanField(rawArgs, "-i"),
          "-n": optionalBooleanField(rawArgs, "-n"),
          "-A": optionalNumberField(rawArgs, "-A"),
          "-B": optionalNumberField(rawArgs, "-B"),
          "-C": optionalNumberField(rawArgs, "-C"),
          multiline: optionalBooleanField(rawArgs, "multiline"),
          head_limit: optionalNumberField(rawArgs, "head_limit"),
        });
      }
    }
  })(rawArgs, toolOpts);

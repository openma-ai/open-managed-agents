/**
 * Standalone Personal-PC Local Agent & Zero-BoxLite Pull Worker CLI (ADR 0018).
 *
 * Zero BoxLite, zero Docker, zero remote control-plane server required.
 * Executes built-in workspace tools (`bash`, `read`, `write`, `edit`, `glob`, `grep`)
 * directly via `LocalSubprocessSandbox`, persists canonical OMA session events in an
 * append-only JSONL Event Log for crash/restart recovery, and supports both direct
 * local agent sessions (`oma local`) and pull-based worker execution (`oma worker`).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { LocalSubprocessSandbox } from "@open-managed-agents/sandbox/adapters/local-subprocess";

export interface LocalToolResult {
  content: string;
  isError: boolean;
}

export interface LocalJsonlEvent {
  seq: number;
  id: string;
  type: string;
  processed_at: string;
  [key: string]: unknown;
}

export interface LocalToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export const LOCAL_TOOL_DEFINITIONS: readonly LocalToolDefinition[] = [
  {
    name: "bash",
    description: "Execute a shell command in the local workspace directory.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run" },
        timeout_ms: { type: "number", description: "Optional timeout in milliseconds" },
      },
      required: ["command"],
    },
  },
  {
    name: "read",
    description: "Read a file from the local workspace with line numbers.",
    input_schema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "File path relative to workspace or absolute" },
        offset: { type: "number", description: "1-based starting line number" },
        limit: { type: "number", description: "Maximum number of lines to return" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "write",
    description: "Write full content to a file in the local workspace (creates parent dirs).",
    input_schema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Target file path" },
        content: { type: "string", description: "Full file content" },
      },
      required: ["file_path", "content"],
    },
  },
  {
    name: "edit",
    description: "Replace exact text inside an existing file in the local workspace.",
    input_schema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Target file path" },
        old_string: { type: "string", description: "Exact substring to replace" },
        new_string: { type: "string", description: "Replacement substring" },
        replace_all: { type: "boolean", description: "Replace all occurrences" },
      },
      required: ["file_path", "old_string", "new_string"],
    },
  },
  {
    name: "glob",
    description: "Find files matching a glob or find pattern in the local workspace.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Filename or path pattern (e.g. *.ts)" },
        path: { type: "string", description: "Optional subdirectory to search" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "grep",
    description: "Search file contents in the local workspace using regex.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regex pattern to search for" },
        path: { type: "string", description: "Optional file or directory to search" },
      },
      required: ["pattern"],
    },
  },
];

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Execute one built-in OMA workspace tool directly via `LocalSubprocessSandbox`
 * (zero BoxLite, zero Docker).
 */
export async function executeLocalTool(
  sandbox: LocalSubprocessSandbox,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<LocalToolResult> {
  try {
    switch (toolName) {
      case "bash": {
        const command = typeof rawArgs.command === "string" ? rawArgs.command : "";
        if (!command) return { content: "Missing required argument: command", isError: true };
        const timeoutMs = typeof rawArgs.timeout_ms === "number" ? rawArgs.timeout_ms : undefined;
        const output = await sandbox.exec(command, timeoutMs);
        return { content: output || "(no output)", isError: false };
      }

      case "read": {
        const filePath = typeof rawArgs.file_path === "string"
          ? rawArgs.file_path
          : typeof rawArgs.path === "string"
            ? rawArgs.path
            : "";
        if (!filePath) return { content: "Missing required argument: file_path", isError: true };
        const text = await sandbox.readFile(filePath);
        const lines = text.split("\n");
        const offset = typeof rawArgs.offset === "number" && rawArgs.offset > 0 ? Math.floor(rawArgs.offset) : 1;
        const limit = typeof rawArgs.limit === "number" && rawArgs.limit > 0 ? Math.floor(rawArgs.limit) : lines.length;
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const numbered = slice.map((line, i) => `${offset + i}\t${line}`).join("\n");
        return { content: numbered, isError: false };
      }

      case "write": {
        const filePath = typeof rawArgs.file_path === "string"
          ? rawArgs.file_path
          : typeof rawArgs.path === "string"
            ? rawArgs.path
            : "";
        const content = typeof rawArgs.content === "string" ? rawArgs.content : undefined;
        if (!filePath || content === undefined) {
          return { content: "Missing required arguments: file_path, content", isError: true };
        }
        await sandbox.writeFile(filePath, content);
        return { content: `Wrote ${content.length} bytes to ${filePath}`, isError: false };
      }

      case "edit": {
        const filePath = typeof rawArgs.file_path === "string" ? rawArgs.file_path : "";
        const oldStr = typeof rawArgs.old_string === "string" ? rawArgs.old_string : undefined;
        const newStr = typeof rawArgs.new_string === "string" ? rawArgs.new_string : undefined;
        if (!filePath || oldStr === undefined || newStr === undefined) {
          return { content: "Missing required arguments: file_path, old_string, new_string", isError: true };
        }
        const current = await sandbox.readFile(filePath);
        if (!current.includes(oldStr)) {
          return { content: `old_string not found in ${filePath}`, isError: true };
        }
        const replaceAll = rawArgs.replace_all === true;
        if (!replaceAll) {
          const first = current.indexOf(oldStr);
          if (current.indexOf(oldStr, first + oldStr.length) !== -1) {
            return {
              content: `old_string matched multiple times in ${filePath}; pass replace_all: true or provide more context`,
              isError: true,
            };
          }
        }
        const updated = replaceAll
          ? current.split(oldStr).join(newStr)
          : current.replace(oldStr, newStr);
        await sandbox.writeFile(filePath, updated);
        return { content: `Edited ${filePath}`, isError: false };
      }

      case "glob": {
        const pattern = typeof rawArgs.pattern === "string" ? rawArgs.pattern : "";
        if (!pattern) return { content: "Missing required argument: pattern", isError: true };
        const dir = typeof rawArgs.path === "string" && rawArgs.path.length > 0 ? rawArgs.path : ".";
        const namePattern = pattern.includes("/") ? pattern.split("/").pop() ?? pattern : pattern;
        const output = await sandbox.exec(
          `find ${shellQuote(dir)} -name ${shellQuote(namePattern)} -not -path '*/node_modules/*' -not -path '*/.git/*' | sort`,
        );
        return { content: output.trim() || "(no matches)", isError: false };
      }

      case "grep": {
        const pattern = typeof rawArgs.pattern === "string" ? rawArgs.pattern : "";
        if (!pattern) return { content: "Missing required argument: pattern", isError: true };
        const target = typeof rawArgs.path === "string" && rawArgs.path.length > 0 ? rawArgs.path : ".";
        const output = await sandbox.exec(
          `grep -rnE --exclude-dir=node_modules --exclude-dir=.git -- ${shellQuote(pattern)} ${shellQuote(target)} || true`,
        );
        return { content: output.trim() || "(no matches)", isError: false };
      }

      default:
        return { content: `Unsupported local tool: ${toolName}`, isError: true };
    }
  } catch (error) {
    return {
      content: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
}

/** Append-only JSONL Event Log storing canonical OMA session events locally. */
export class LocalJsonlLog {
  private readonly events: LocalJsonlEvent[] = [];
  private nextSeq = 1;

  constructor(readonly filePath: string) {
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed) as LocalJsonlEvent;
        this.events.push(parsed);
        if (typeof parsed.seq === "number" && parsed.seq >= this.nextSeq) {
          this.nextSeq = parsed.seq + 1;
        }
      }
    }
  }

  append(event: { type: string; id?: string; processed_at?: string; [key: string]: unknown }): LocalJsonlEvent {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const record: LocalJsonlEvent = {
      ...event,
      seq: this.nextSeq,
      id: event.id ?? `sevt_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      type: event.type,
      processed_at: event.processed_at ?? new Date().toISOString(),
    };
    this.nextSeq += 1;
    this.events.push(record);
    appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  list(): readonly LocalJsonlEvent[] {
    return this.events;
  }
}

export interface LocalLogSummary {
  totalEvents: number;
  lastSeq: number;
  userMessages: number;
  agentMessages: number;
  toolCalls: number;
  openToolCallIds: string[];
  heldToolCallIds: string[];
  lastStatus: string | null;
  lastStopReason: string | null;
}

/** Pure offline projection fold over a local OMA JSONL Event Log. */
export function summarizeLocalEventLog(events: readonly LocalJsonlEvent[]): LocalLogSummary {
  let userMessages = 0;
  let agentMessages = 0;
  let toolCalls = 0;
  let lastStatus: string | null = null;
  let lastStopReason: string | null = null;
  const openCalls = new Map<string, "open" | "held">();

  for (const e of events) {
    switch (e.type) {
      case "user.message":
        userMessages += 1;
        break;
      case "agent.message":
        agentMessages += 1;
        break;
      case "agent.tool_use":
      case "agent.custom_tool_use":
        toolCalls += 1;
        if (typeof e.id === "string") openCalls.set(e.id, "open");
        break;
      case "agent.tool_held": {
        const id = typeof e.tool_use_id === "string" ? e.tool_use_id : undefined;
        if (id && openCalls.has(id)) openCalls.set(id, "held");
        break;
      }
      case "agent.tool_result":
      case "user.tool_result": {
        const id = typeof e.tool_use_id === "string" ? e.tool_use_id : undefined;
        if (id) openCalls.delete(id);
        break;
      }
      case "user.custom_tool_result": {
        const id = typeof e.custom_tool_use_id === "string" ? e.custom_tool_use_id : undefined;
        if (id) openCalls.delete(id);
        break;
      }
      case "session.status_running":
        lastStatus = "running";
        lastStopReason = null;
        break;
      case "session.status_idle": {
        lastStatus = "idle";
        const sr = e.stop_reason as { type?: string } | undefined;
        lastStopReason = typeof sr?.type === "string" ? sr.type : null;
        if (lastStopReason !== "requires_action") openCalls.clear();
        break;
      }
      case "session.status_terminated":
        lastStatus = "terminated";
        openCalls.clear();
        break;
      default:
        break;
    }
  }

  const openToolCallIds: string[] = [];
  const heldToolCallIds: string[] = [];
  for (const [id, state] of openCalls) {
    if (state === "held") heldToolCallIds.push(id);
    else openToolCallIds.push(id);
  }

  return {
    totalEvents: events.length,
    lastSeq: events.length > 0 ? events[events.length - 1]!.seq : 0,
    userMessages,
    agentMessages,
    toolCalls,
    openToolCallIds,
    heldToolCallIds,
    lastStatus,
    lastStopReason,
  };
}

interface ProviderTurnResponse {
  text: string;
  toolCalls: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  stopReason: string;
}

function eventsToAnthropicMessages(events: readonly LocalJsonlEvent[]): Array<{ role: "user" | "assistant"; content: unknown }> {
  const messages: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];
  const push = (role: "user" | "assistant", block: Record<string, unknown>) => {
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(block);
    } else {
      messages.push({ role, content: [block] });
    }
  };

  for (const e of events) {
    if (e.type === "user.message") {
      const blocks = Array.isArray(e.content) ? e.content : [];
      for (const b of blocks) {
        if (b && typeof b === "object" && (b as { type?: string }).type === "text") {
          push("user", { type: "text", text: String((b as { text?: unknown }).text ?? "") });
        }
      }
    } else if (e.type === "agent.message") {
      const blocks = Array.isArray(e.content) ? e.content : [];
      for (const b of blocks) {
        if (b && typeof b === "object" && (b as { type?: string }).type === "text") {
          const text = String((b as { text?: unknown }).text ?? "");
          if (text.length > 0) push("assistant", { type: "text", text });
        }
      }
    } else if (e.type === "agent.tool_use" && typeof e.id === "string" && typeof e.name === "string") {
      push("assistant", {
        type: "tool_use",
        id: e.id,
        name: e.name,
        input: (e.input && typeof e.input === "object" ? e.input : {}) as Record<string, unknown>,
      });
    } else if (e.type === "agent.tool_result" && typeof e.tool_use_id === "string") {
      const blocks = Array.isArray(e.content) ? e.content : [];
      const text = blocks
        .map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text?: unknown }).text ?? "") : ""))
        .join("\n");
      push("user", {
        type: "tool_result",
        tool_use_id: e.tool_use_id,
        content: text,
        ...(e.is_error === true ? { is_error: true } : {}),
      });
    }
  }
  return messages;
}

function eventsToOpenAiMessages(
  system: string,
  events: readonly LocalJsonlEvent[],
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [{ role: "system", content: system }];
  let pendingAssistantToolCalls: Array<Record<string, unknown>> = [];
  let pendingAssistantText = "";

  const flushAssistant = () => {
    if (pendingAssistantText.length === 0 && pendingAssistantToolCalls.length === 0) return;
    out.push({
      role: "assistant",
      content: pendingAssistantText.length > 0 ? pendingAssistantText : null,
      ...(pendingAssistantToolCalls.length > 0 ? { tool_calls: pendingAssistantToolCalls } : {}),
    });
    pendingAssistantText = "";
    pendingAssistantToolCalls = [];
  };

  for (const e of events) {
    if (e.type === "user.message") {
      flushAssistant();
      const blocks = Array.isArray(e.content) ? e.content : [];
      const text = blocks
        .map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text?: unknown }).text ?? "") : ""))
        .join("\n");
      out.push({ role: "user", content: text });
    } else if (e.type === "agent.message") {
      const blocks = Array.isArray(e.content) ? e.content : [];
      const text = blocks
        .map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text?: unknown }).text ?? "") : ""))
        .join("\n");
      pendingAssistantText = pendingAssistantText ? `${pendingAssistantText}\n${text}` : text;
    } else if (e.type === "agent.tool_use" && typeof e.id === "string" && typeof e.name === "string") {
      pendingAssistantToolCalls.push({
        id: e.id,
        type: "function",
        function: {
          name: e.name,
          arguments: JSON.stringify(e.input ?? {}),
        },
      });
    } else if (e.type === "agent.tool_result" && typeof e.tool_use_id === "string") {
      flushAssistant();
      const blocks = Array.isArray(e.content) ? e.content : [];
      const text = blocks
        .map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text?: unknown }).text ?? "") : ""))
        .join("\n");
      out.push({ role: "tool", tool_call_id: e.tool_use_id, content: text });
    }
  }
  flushAssistant();
  return out;
}

async function callModelStep(options: {
  provider: "anthropic" | "openai";
  baseUrl: string;
  apiKey: string;
  model: string;
  system: string;
  events: readonly LocalJsonlEvent[];
  fetchImpl: typeof fetch;
}): Promise<ProviderTurnResponse> {
  const trimmedBase = options.baseUrl.replace(/\/+$/, "");
  if (options.provider === "anthropic") {
    const endpoint = trimmedBase.endsWith("/messages")
      ? trimmedBase
      : trimmedBase.endsWith("/v1")
        ? `${trimmedBase}/messages`
        : `${trimmedBase}/v1/messages`;
    const res = await options.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: 4096,
        system: options.system,
        tools: LOCAL_TOOL_DEFINITIONS,
        messages: eventsToAnthropicMessages(options.events),
      }),
    });
    if (!res.ok) {
      throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`);
    }
    const payload = (await res.json()) as {
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      stop_reason?: string;
    };
    const texts: string[] = [];
    const toolCalls: ProviderTurnResponse["toolCalls"] = [];
    for (const block of payload.content ?? []) {
      if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
      if (block.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
        toolCalls.push({ id: block.id, name: block.name, input: block.input ?? {} });
      }
    }
    return {
      text: texts.join("\n"),
      toolCalls,
      stopReason: payload.stop_reason ?? "end_turn",
    };
  }

  const endpoint = trimmedBase.endsWith("/chat/completions")
    ? trimmedBase
    : trimmedBase.endsWith("/v1")
      ? `${trimmedBase}/chat/completions`
      : `${trimmedBase}/v1/chat/completions`;
  const res = await options.fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: options.model,
      messages: eventsToOpenAiMessages(options.system, options.events),
      tools: LOCAL_TOOL_DEFINITIONS.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.input_schema,
        },
      })),
    }),
  });
  if (!res.ok) {
    throw new Error(`OpenAI-compatible API error (${res.status}): ${await res.text()}`);
  }
  const payload = (await res.json()) as {
    choices?: Array<{
      finish_reason?: string;
      message?: {
        content?: string | null;
        tool_calls?: Array<{ id: string; function?: { name: string; arguments?: string } }>;
      };
    }>;
  };
  const choice = payload.choices?.[0];
  const toolCalls: ProviderTurnResponse["toolCalls"] = [];
  for (const tc of choice?.message?.tool_calls ?? []) {
    if (!tc.id || !tc.function?.name) continue;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(tc.function.arguments ?? "{}") as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    toolCalls.push({ id: tc.id, name: tc.function.name, input: parsed });
  }
  return {
    text: choice?.message?.content ?? "",
    toolCalls,
    stopReason: choice?.finish_reason ?? "stop",
  };
}

export interface LocalAgentTurnOptions {
  cwd: string;
  stateFile: string;
  prompt: string;
  provider: "anthropic" | "openai";
  baseUrl: string;
  apiKey: string;
  model: string;
  system: string;
  maxSteps: number;
  fetchImpl?: typeof fetch;
  onToolEvent?: (name: string, input: Record<string, unknown>, result: LocalToolResult) => void;
}

/** Run one complete standalone local agent turn over JSONL Event Log + `LocalSubprocessSandbox`. */
export async function runLocalAgentTurn(options: LocalAgentTurnOptions): Promise<{
  reply: string;
  steps: number;
  stateFile: string;
  events: readonly LocalJsonlEvent[];
}> {
  const cwd = resolve(options.cwd);
  mkdirSync(cwd, { recursive: true });
  const sandbox = new LocalSubprocessSandbox({ workdir: cwd });
  const log = new LocalJsonlLog(resolve(options.stateFile));
  const fetchImpl = options.fetchImpl ?? fetch;

  log.append({
    type: "user.message",
    content: [{ type: "text", text: options.prompt }],
  });
  log.append({ type: "session.status_running" });

  let reply = "";
  let steps = 0;

  for (let step = 0; step < options.maxSteps; step += 1) {
    steps += 1;
    const response = await callModelStep({
      provider: options.provider,
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      model: options.model,
      system: options.system,
      events: log.list(),
      fetchImpl,
    });

    if (response.text.length > 0) {
      reply = response.text;
      log.append({
        type: "agent.message",
        content: [{ type: "text", text: response.text }],
      });
    }

    if (response.toolCalls.length === 0) {
      break;
    }

    for (const tc of response.toolCalls) {
      log.append({
        id: tc.id,
        type: "agent.tool_use",
        name: tc.name,
        input: tc.input,
      });
    }

    for (const tc of response.toolCalls) {
      const result = await executeLocalTool(sandbox, tc.name, tc.input);
      options.onToolEvent?.(tc.name, tc.input, result);
      log.append({
        type: "agent.tool_result",
        tool_use_id: tc.id,
        content: [{ type: "text", text: result.content }],
        ...(result.isError ? { is_error: true } : {}),
      });
    }
  }

  log.append({
    type: "session.status_idle",
    stop_reason: { type: "end_turn" },
  });

  return {
    reply,
    steps,
    stateFile: log.filePath,
    events: log.list(),
  };
}

export interface PullWorkerLease {
  request: {
    id: string;
    toolUseId?: string;
    tool_use_id?: string;
    toolName?: string;
    tool_name?: string;
    args?: Record<string, unknown>;
  };
  fence: Record<string, unknown>;
}

/**
 * Execute one bounded HTTP pull-worker drain pass on a personal PC (zero BoxLite).
 */
export async function drainHttpPullWorkerOnce(options: {
  cwd: string;
  pollUrl: string;
  completeUrl: string;
  workerId: string;
  token?: string;
  concurrency: number;
  fetchImpl?: typeof fetch;
}): Promise<{ processed: number; failed: number }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
  };

  const pollRes = await fetchImpl(options.pollUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      worker_id: options.workerId,
      limit: options.concurrency,
    }),
  });
  if (!pollRes.ok) {
    throw new Error(`Worker poll failed (${pollRes.status}): ${await pollRes.text()}`);
  }
  const polled = (await pollRes.json()) as { leases?: PullWorkerLease[] };
  const leases = polled.leases ?? [];
  if (leases.length === 0) return { processed: 0, failed: 0 };

  const sandbox = new LocalSubprocessSandbox({ workdir: resolve(options.cwd) });
  let processed = 0;
  let failed = 0;

  await Promise.all(
    leases.map(async (lease) => {
      const toolName = lease.request.toolName ?? lease.request.tool_name ?? "";
      const toolUseId = lease.request.toolUseId ?? lease.request.tool_use_id ?? lease.request.id;
      const result = await executeLocalTool(sandbox, toolName, lease.request.args ?? {});
      if (result.isError) failed += 1;
      const completeRes = await fetchImpl(options.completeUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          request_id: lease.request.id,
          tool_use_id: toolUseId,
          fence: lease.fence,
          result: {
            status: result.isError ? "failed" : "succeeded",
            content: result.content,
            is_error: result.isError,
            completed_at: new Date().toISOString(),
          },
        }),
      });
      if (!completeRes.ok) {
        throw new Error(`Worker complete failed (${completeRes.status}): ${await completeRes.text()}`);
      }
      processed += 1;
    }),
  );

  return { processed, failed };
}

function readFlag(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && i + 1 < args.length) return args[i + 1];
    if (args[i]!.startsWith(`${name}=`)) return args[i]!.slice(name.length + 1);
  }
  return undefined;
}

function resolveProviderConfig(args: readonly string[]): {
  provider: "anthropic" | "openai";
  baseUrl: string;
  apiKey: string;
  model: string;
} {
  const providerFlag = readFlag(args, "--provider");
  const anthropicKey = process.env.ANTHROPIC_API_KEY ?? "";
  const openaiKey = process.env.OPENAI_API_KEY ?? "";
  const provider: "anthropic" | "openai" =
    providerFlag === "openai" || providerFlag === "anthropic"
      ? providerFlag
      : anthropicKey
        ? "anthropic"
        : openaiKey
          ? "openai"
          : "anthropic";

  const apiKey = readFlag(args, "--api-key")
    ?? (provider === "anthropic" ? anthropicKey : openaiKey);
  const baseUrl = readFlag(args, "--base-url")
    ?? (provider === "anthropic"
      ? (process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com")
      : (process.env.OPENAI_BASE_URL ?? "https://api.openai.com"));
  const model = readFlag(args, "--model")
    ?? (provider === "anthropic" ? "claude-sonnet-4-6" : "gpt-4.1");

  return { provider, baseUrl, apiKey, model };
}

export interface LocalCliIo {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

function localUsage(out: (s: string) => void): void {
  out(
    "oma local — standalone personal-PC OMA agent (zero BoxLite / zero Docker / zero server)\n\n" +
    "  oma local run <prompt> [options]     Run one resumable local agent turn\n" +
    "  oma local chat [options]             Interactive local agent REPL\n" +
    "  oma local exec <tool> '<json>'       Run a workspace tool (bash|read|write|edit|glob|grep)\n" +
    "  oma local inspect <state.jsonl>      Fold & inspect a local OMA JSONL Event Log\n\n" +
    "Options:\n" +
    "  --cwd <dir>                          Workspace directory (default: current dir)\n" +
    "  --state <file.jsonl>                 Append-only Event Log (default: .oma/local-session.jsonl)\n" +
    "  --provider <anthropic|openai>        Model API protocol (auto-detected from env)\n" +
    "  --model <id>                         Model identifier\n" +
    "  --base-url <url>                     Custom API endpoint (Anthropic, OpenAI, Ollama, vLLM)\n" +
    "  --api-key <key>                      Explicit API key (defaults to ANTHROPIC/OPENAI_API_KEY)\n" +
    "  --system <prompt>                    System prompt\n" +
    "  --max-steps <n>                      Max tool-loop steps per turn (default: 20)\n" +
    "  --json                               Emit JSON output\n",
  );
}

function workerUsage(out: (s: string) => void): void {
  out(
    "oma worker — zero-BoxLite local pull tool worker\n\n" +
    "  oma worker run --poll-url <url> --complete-url <url> [options]\n" +
    "                                       Pull & execute tools directly in --cwd via LocalSubprocessSandbox\n" +
    "  oma worker exec <tool> '<json>'      Execute a single tool request directly in --cwd\n\n" +
    "Options:\n" +
    "  --cwd <dir>                          Workspace directory (default: current dir)\n" +
    "  --token <bearer>                     Bearer token for poll/complete HTTP calls\n" +
    "  --worker-id <id>                     Worker owner identity (default: oma-worker-<host>)\n" +
    "  --concurrency <n>                    Max parallel slots per poll (default: 4)\n" +
    "  --interval-ms <n>                    Idle poll interval in ms (default: 500)\n" +
    "  --once                               Drain a single poll pass and exit\n" +
    "  --json                               Emit JSON output\n",
  );
}

export async function runLocalCommand(args: readonly string[], io: LocalCliIo = {}): Promise<number> {
  const out = io.stdout ?? ((s) => console.log(s));
  const err = io.stderr ?? ((s) => console.error(s));
  const sub = args[0] ?? "";
  const wantJson = args.includes("--json");

  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    localUsage(out);
    return 0;
  }

  const cwd = resolve(readFlag(args, "--cwd") ?? process.cwd());

  if (sub === "exec") {
    const toolName = args[1];
    const jsonRaw = args[2] ?? "{}";
    if (!toolName || toolName.startsWith("-")) {
      err("Usage: oma local exec <tool> '<json-args>' [--cwd <dir>]");
      return 1;
    }
    let toolArgs: Record<string, unknown>;
    try {
      toolArgs = JSON.parse(jsonRaw) as Record<string, unknown>;
    } catch {
      err(`Invalid JSON args: ${jsonRaw}`);
      return 1;
    }
    const sandbox = new LocalSubprocessSandbox({ workdir: cwd });
    const res = await executeLocalTool(sandbox, toolName, toolArgs);
    if (wantJson) {
      out(JSON.stringify({ tool: toolName, cwd, ...res }));
    } else {
      out(res.content);
    }
    return res.isError ? 1 : 0;
  }

  if (sub === "inspect") {
    const stateFile = args[1] && !args[1].startsWith("-")
      ? resolve(args[1])
      : resolve(readFlag(args, "--state") ?? resolve(cwd, ".oma/local-session.jsonl"));
    if (!existsSync(stateFile)) {
      err(`Event log not found: ${stateFile}`);
      return 1;
    }
    const log = new LocalJsonlLog(stateFile);
    const summary = summarizeLocalEventLog(log.list());
    if (wantJson) {
      out(JSON.stringify({ state_file: stateFile, ...summary }));
    } else {
      out(
        `State file: ${stateFile}\n` +
        `Events: ${summary.totalEvents} (last_seq=${summary.lastSeq})\n` +
        `Messages: ${summary.userMessages} user, ${summary.agentMessages} agent, ${summary.toolCalls} tool calls\n` +
        `Status: ${summary.lastStatus ?? "none"}${summary.lastStopReason ? ` (${summary.lastStopReason})` : ""}\n` +
        `Open calls: ${summary.openToolCallIds.length} open, ${summary.heldToolCallIds.length} held`,
      );
    }
    return 0;
  }

  if (sub === "run") {
    const promptParts: string[] = [];
    for (let i = 1; i < args.length; i += 1) {
      const tok = args[i]!;
      if (tok === "--json") continue;
      if (tok.startsWith("--")) {
        if (!tok.includes("=")) i += 1;
        continue;
      }
      promptParts.push(tok);
    }
    const prompt = promptParts.join(" ").trim();
    if (!prompt) {
      err("Usage: oma local run <prompt> [--cwd <dir>] [--state <file.jsonl>]");
      return 1;
    }
    const cfg = resolveProviderConfig(args);
    if (!cfg.apiKey && !readFlag(args, "--base-url")) {
      err(`Missing API key for provider "${cfg.provider}". Set ${cfg.provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"} or pass --api-key.`);
      return 1;
    }
    const stateFile = resolve(readFlag(args, "--state") ?? resolve(cwd, ".oma/local-session.jsonl"));
    const system = readFlag(args, "--system") ?? `You are an OMA local coding agent working directly in ${cwd}.`;
    const maxSteps = Number(readFlag(args, "--max-steps") ?? "20") || 20;

    const result = await runLocalAgentTurn({
      cwd,
      stateFile,
      prompt,
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
      system,
      maxSteps,
      fetchImpl: io.fetchImpl,
      onToolEvent: wantJson
        ? undefined
        : (name, _input, res) => {
            err(`[tool:${name}] ${res.isError ? "ERROR" : "ok"}`);
          },
    });
    if (wantJson) {
      out(JSON.stringify({
        reply: result.reply,
        steps: result.steps,
        state_file: result.stateFile,
        event_count: result.events.length,
      }));
    } else {
      out(result.reply);
    }
    return 0;
  }

  if (sub === "chat") {
    const cfg = resolveProviderConfig(args);
    if (!cfg.apiKey && !readFlag(args, "--base-url")) {
      err(`Missing API key for provider "${cfg.provider}". Set ${cfg.provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"} or pass --api-key.`);
      return 1;
    }
    const stateFile = resolve(readFlag(args, "--state") ?? resolve(cwd, ".oma/local-session.jsonl"));
    const system = readFlag(args, "--system") ?? `You are an OMA local coding agent working directly in ${cwd}.`;
    const maxSteps = Number(readFlag(args, "--max-steps") ?? "20") || 20;
    out(`oma local chat (${cfg.provider}/${cfg.model}) cwd=${cwd} state=${stateFile}`);
    out("Type a message and press Enter. Type /exit to quit.");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    for await (const line of rl) {
      const prompt = line.trim();
      if (!prompt) continue;
      if (prompt === "/exit" || prompt === "/quit") break;
      const result = await runLocalAgentTurn({
        cwd,
        stateFile,
        prompt,
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        system,
        maxSteps,
        fetchImpl: io.fetchImpl,
        onToolEvent: (name, _input, res) => err(`[tool:${name}] ${res.isError ? "ERROR" : "ok"}`),
      });
      out(result.reply);
    }
    rl.close();
    return 0;
  }

  err(`Unknown subcommand: oma local ${sub}`);
  localUsage(err);
  return 1;
}

export async function runWorkerCommand(args: readonly string[], io: LocalCliIo = {}): Promise<number> {
  const out = io.stdout ?? ((s) => console.log(s));
  const err = io.stderr ?? ((s) => console.error(s));
  const sub = args[0] ?? "";
  const wantJson = args.includes("--json");

  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    workerUsage(out);
    return 0;
  }

  const cwd = resolve(readFlag(args, "--cwd") ?? process.cwd());

  if (sub === "exec") {
    return runLocalCommand(["exec", ...args.slice(1)], io);
  }

  if (sub === "run") {
    const pollUrl = readFlag(args, "--poll-url") ?? process.env.OMA_WORKER_POLL_URL;
    const completeUrl = readFlag(args, "--complete-url") ?? process.env.OMA_WORKER_COMPLETE_URL;
    if (!pollUrl || !completeUrl) {
      err("Missing --poll-url and --complete-url (or OMA_WORKER_POLL_URL / OMA_WORKER_COMPLETE_URL).");
      return 1;
    }
    const token = readFlag(args, "--token") ?? process.env.OMA_WORKER_TOKEN ?? process.env.OMA_API_KEY;
    const workerId = readFlag(args, "--worker-id") ?? `oma-worker-${hostname()}`;
    const concurrency = Math.max(1, Number(readFlag(args, "--concurrency") ?? "4") || 4);
    const intervalMs = Math.max(50, Number(readFlag(args, "--interval-ms") ?? "500") || 500);
    const once = args.includes("--once");

    if (once) {
      const res = await drainHttpPullWorkerOnce({
        cwd,
        pollUrl,
        completeUrl,
        workerId,
        token,
        concurrency,
        fetchImpl: io.fetchImpl,
      });
      if (wantJson) out(JSON.stringify({ worker_id: workerId, cwd, ...res }));
      else out(`Processed ${res.processed} tool call(s) (${res.failed} failed) in ${cwd}`);
      return 0;
    }

    const abort = new AbortController();
    const onStop = () => abort.abort();
    process.once("SIGINT", onStop);
    process.once("SIGTERM", onStop);
    out(`oma worker (${workerId}) running in ${cwd} (concurrency=${concurrency}, zero BoxLite)`);
    try {
      while (!abort.signal.aborted) {
        try {
          const res = await drainHttpPullWorkerOnce({
            cwd,
            pollUrl,
            completeUrl,
            workerId,
            token,
            concurrency,
            fetchImpl: io.fetchImpl,
          });
          if (res.processed > 0) {
            out(`[worker] processed=${res.processed} failed=${res.failed}`);
            continue;
          }
        } catch (error) {
          err(`[worker] error: ${error instanceof Error ? error.message : String(error)}`);
        }
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, intervalMs);
          abort.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolveWait();
          }, { once: true });
        });
      }
    } finally {
      process.removeListener("SIGINT", onStop);
      process.removeListener("SIGTERM", onStop);
    }
    return 0;
  }

  err(`Unknown subcommand: oma worker ${sub}`);
  workerUsage(err);
  return 1;
}

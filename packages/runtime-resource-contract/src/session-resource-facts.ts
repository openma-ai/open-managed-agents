// Session resource facts: the one place where the sandbox-visible layout of
// Session resources (workspace root, Skill directories, Memory Store mounts
// and the Session outputs directory) is turned into the env values and the
// model-visible guidance every host and in-sandbox harness emits.
//
// Hosts resolve facts from what they actually materialized or mounted (a
// Memory Store's resolved store name and access, the absolute path of a
// SKILL.md they wrote, whether the outputs directory is attached) and pass
// them here. Platform adapters keep doing the real IO; nothing in this module
// performs any. Environment variables are NOT model visibility: a harness
// that wants the model to use a resource must put
// `sessionResourceReminders(facts)` into the prompt it actually sends.
//
// Self-contained on purpose (no imports): the in-sandbox supervisor and every
// host share it without pulling in host-only packages.

/** Protocol working directory of a managed sandbox. Repositories without an
 * explicit mount path are checked out here. */
export const SESSION_WORKSPACE_ROOT = "/workspace";

/** Absolute working directory a supervisor/driver runs a harness in. The
 * protocol root is {@link SESSION_WORKSPACE_ROOT}; a host adapter may resolve
 * it to a different absolute host directory (e.g. a per-runtime directory for
 * a local subprocess sandbox). Relative paths are never valid. */
export type AbsoluteWorkspacePath = `/${string}`;

export function isAbsoluteWorkspacePath(value: unknown): value is AbsoluteWorkspacePath {
  return typeof value === "string" && value.startsWith("/");
}

/** Narrow a resolved workspace path, rejecting anything that is not absolute. */
export function absoluteWorkspacePath(value: string): AbsoluteWorkspacePath {
  if (!isAbsoluteWorkspacePath(value)) {
    throw new TypeError("Workspace path must be an absolute path");
  }
  return value;
}

/** Parent of every attached Memory Store mount (`/mnt/memory/<store>`). */
export const SESSION_MEMORY_ROOT = "/mnt/memory";

/** Session outputs directory; collected after execution and downloadable
 * through the Session outputs/Files API. */
export const SESSION_OUTPUTS_PATH = "/mnt/session/outputs";

/** OpenMA-managed platform root outside the task workspace (ADR 0016). */
export const SESSION_PLATFORM_ROOT = "/oma";

/** Host-materialized canonical Skill root (`/oma/skills/<id>/<version>/…`). */
export const SESSION_SKILLS_ROOT = `${SESSION_PLATFORM_ROOT}/skills`;

/** Read-only session-scoped raw MCP receipts root (`/oma/mcp-receipts`). */
export const SESSION_MCP_RECEIPTS_ROOT = "/oma/mcp-receipts";

/** Canonical session-scoped MCP receipt index file (`/oma/mcp-receipts/index.json`). */
export const SESSION_MCP_RECEIPTS_INDEX_PATH = `${SESSION_MCP_RECEIPTS_ROOT}/index.json`;

/** Canonical session-scoped MCP receipt capability manifest (`/oma/mcp-receipts/capabilities.json`). */
export const SESSION_MCP_RECEIPTS_CAPABILITIES_PATH = `${SESSION_MCP_RECEIPTS_ROOT}/capabilities.json`;

/** Directory holding per-call raw MCP receipt bundles (`/oma/mcp-receipts/calls`). */
export const SESSION_MCP_RECEIPTS_CALLS_PATH = `${SESSION_MCP_RECEIPTS_ROOT}/calls`;

export type SessionMcpReceiptsMode = "files" | "message_only";

export interface SessionMcpReceiptsResourceFact {
  /** `"files"` when session-scoped read-only receipt files are exposed;
   * `"message_only"` when MCP tool results are delivered as inline messages only. */
  mode: SessionMcpReceiptsMode;
  /** Absolute read-only root directory when `mode === "files"`. */
  directory?: string;
  /** Absolute read-only index path when `mode === "files"`. */
  indexPath?: string;
  /** Absolute read-only capability manifest path when `mode === "files"`. */
  capabilitiesPath?: string;
  /** Enabled optional receipt adapters (e.g. compression/chunk codecs). Empty in core. */
  adapters: readonly string[];
  /** Optional reason when `mode === "message_only"`. */
  reason?: string;
}

export type SessionMemoryAccess = "read_write" | "read_only";

export interface SessionSkillResourceFact {
  skillId: string;
  /** Display name; falls back to the id in guidance when empty. */
  name: string;
  /** Absolute path of the SKILL.md the runtime actually wrote. */
  manifestPath: string;
  /** Directory containing SKILL.md; relative paths in SKILL.md resolve here. */
  directory: string;
}

export interface SessionMemoryResourceFact {
  storeId: string;
  /** Store name shown to the model and used for the `OMA_MEMORY_<NAME>` key. */
  storeName: string;
  /** Absolute directory the runtime actually mounted/materialized the store
   * at. Session hosts mount by name (`${SESSION_MEMORY_ROOT}/${storeName}`);
   * Environment Work materializes at the resource's published `mount_path`. */
  path: string;
  access: SessionMemoryAccess;
  description?: string;
  instructions?: string;
}

export interface SessionOutputResourceFact {
  /** Directory the runtime collects as Session outputs. */
  path: string;
}

export interface SessionResourceFacts {
  workspaceRoot: string;
  skills: readonly SessionSkillResourceFact[];
  memoryStores: readonly SessionMemoryResourceFact[];
  /** null: this runtime attaches/collects no Session outputs directory. */
  outputs: SessionOutputResourceFact | null;
  /** Present when the host advertises MCP receipt capability (`files` or `message_only`). */
  mcpReceipts?: SessionMcpReceiptsResourceFact;
}

export interface SessionResourceReminder {
  source: string;
  text: string;
}

function assertAbsolute(path: string, what: string): void {
  if (!path.startsWith("/") || path.includes("\0") || path.split("/").some((segment) => segment === "..")) {
    throw new Error(`${what} must be an absolute path without '..': ${path}`);
  }
}

function trimTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/u, "") : path;
}

/** Absolute mount path of a Memory Store mounted under `storeName`. Throws
 * when the name cannot be a single directory entry, so a host never
 * advertises a path that the sandbox mount could not have created. */
export function sessionMemoryStorePath(storeName: string): string {
  if (
    storeName.length === 0 || storeName === "." || storeName === ".."
    || storeName.includes("/") || storeName.includes("\\") || storeName.includes("\0")
  ) {
    throw new Error(`Memory Store name cannot be mounted as a directory: ${JSON.stringify(storeName)}`);
  }
  return `${SESSION_MEMORY_ROOT}/${storeName}`;
}

/** Fact for one attached Memory Store. `path` is where the runtime actually
 * put it; omit it only when the store was mounted by name under
 * {@link SESSION_MEMORY_ROOT} (CF SessionDO, Node Session hosts). */
export function sessionMemoryResourceFact(input: {
  storeId: string;
  storeName: string;
  path?: string | null;
  access?: SessionMemoryAccess | null;
  description?: string | null;
  instructions?: string | null;
}): SessionMemoryResourceFact {
  let path: string;
  if (input.path === undefined || input.path === null) {
    path = sessionMemoryStorePath(input.storeName);
  } else {
    path = trimTrailingSlash(input.path);
    assertAbsolute(path, "Memory Store mount path");
    if (path === "/") throw new Error("Memory Store mount path must be a dedicated directory");
  }
  return {
    storeId: input.storeId,
    storeName: input.storeName,
    path,
    access: input.access === "read_only" ? "read_only" : "read_write",
    ...(input.description ? { description: input.description } : {}),
    ...(input.instructions ? { instructions: input.instructions } : {}),
  };
}

/** Root a host materializes one Skill version under (archive paths are
 * written below it). `root` defaults to {@link SESSION_SKILLS_ROOT}; an
 * in-sandbox materializer passes the root it actually wrote to. */
export function sessionSkillVersionRoot(
  skillId: string,
  requestedVersion: string,
  root: string = SESSION_SKILLS_ROOT,
): string {
  assertAbsolute(root, "Skill root");
  return `${trimTrailingSlash(root)}/${encodeURIComponent(skillId)}/${encodeURIComponent(requestedVersion)}`;
}

/** Fact for a Skill whose SKILL.md was written at `manifestPath`. */
export function sessionSkillResourceFact(input: {
  skillId: string;
  name?: string | null;
  manifestPath: string;
}): SessionSkillResourceFact {
  assertAbsolute(input.manifestPath, "Skill manifest");
  if (!input.manifestPath.endsWith("/SKILL.md")) {
    throw new Error(`Skill manifest must be a SKILL.md file: ${input.manifestPath}`);
  }
  return {
    skillId: input.skillId,
    name: input.name ?? "",
    manifestPath: input.manifestPath,
    directory: input.manifestPath.slice(0, -"/SKILL.md".length),
  };
}

/** Fact describing whether raw MCP receipt files are exposed to the sandbox
 * (`files`) or unavailable (`message_only`). Normalizes paths and adapter ids
 * so env vars and prompt guidance stay byte-stable. */
export function sessionMcpReceiptsResourceFact(input: {
  mode: SessionMcpReceiptsMode;
  directory?: string | null;
  indexPath?: string | null;
  capabilitiesPath?: string | null;
  adapters?: readonly string[] | null;
  reason?: string | null;
}): SessionMcpReceiptsResourceFact {
  const adapters = [...new Set((input.adapters ?? []).map((id) => id.trim()).filter(Boolean))].sort();
  if (input.mode === "message_only") {
    const reason = input.reason?.trim();
    return {
      mode: "message_only",
      adapters,
      ...(reason ? { reason } : {}),
    };
  }
  const directory = trimTrailingSlash(input.directory ?? SESSION_MCP_RECEIPTS_ROOT);
  assertAbsolute(directory, "MCP receipts directory");
  if (directory === "/") throw new Error("MCP receipts directory must be a dedicated directory");
  const indexPath = trimTrailingSlash(input.indexPath ?? `${directory}/index.json`);
  assertAbsolute(indexPath, "MCP receipts index path");
  const capabilitiesPath = trimTrailingSlash(input.capabilitiesPath ?? `${directory}/capabilities.json`);
  assertAbsolute(capabilitiesPath, "MCP receipts capabilities path");
  return {
    mode: "files",
    directory,
    indexPath,
    capabilitiesPath,
    adapters,
  };
}

export function sessionResourceFacts(input: {
  workspaceRoot?: string;
  skills?: readonly SessionSkillResourceFact[];
  memoryStores?: readonly SessionMemoryResourceFact[];
  outputs?: SessionOutputResourceFact | null;
  mcpReceipts?: SessionMcpReceiptsResourceFact | null;
}): SessionResourceFacts {
  const workspaceRoot = trimTrailingSlash(input.workspaceRoot ?? SESSION_WORKSPACE_ROOT);
  assertAbsolute(workspaceRoot, "Workspace root");
  const outputs = input.outputs === undefined || input.outputs === null
    ? null
    : { path: trimTrailingSlash(input.outputs.path) };
  if (outputs !== null) assertAbsolute(outputs.path, "Session outputs path");
  const seen = new Set<string>();
  for (const store of input.memoryStores ?? []) {
    assertAbsolute(store.path, "Memory Store mount path");
    for (const other of seen) {
      if (other === store.path || other.startsWith(`${store.path}/`) || store.path.startsWith(`${other}/`)) {
        throw new Error(`Memory Store mounts overlap: ${other} and ${store.path}`);
      }
    }
    seen.add(store.path);
  }
  const mcpReceipts = input.mcpReceipts === undefined || input.mcpReceipts === null
    ? undefined
    : sessionMcpReceiptsResourceFact(input.mcpReceipts);
  return {
    workspaceRoot,
    skills: [...(input.skills ?? [])],
    memoryStores: [...(input.memoryStores ?? [])],
    outputs,
    ...(mcpReceipts === undefined ? {} : { mcpReceipts }),
  };
}

/** Env key carrying one Memory Store's mount path. */
export function sessionMemoryEnvKey(storeName: string): string {
  return `OMA_MEMORY_${storeName.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/** Env values derived from the facts (`OMA_MEMORY_DIR`, `OMA_MEMORY_<NAME>`,
 * `OMA_OUTPUTS_DIR`, `OMA_MCP_RECEIPTS_*`). Only resources present in the facts
 * produce keys. */
export function sessionResourceEnvironment(
  facts: Pick<SessionResourceFacts, "memoryStores" | "outputs" | "mcpReceipts">,
): Record<string, string> {
  const env: Record<string, string> = {};
  if (facts.memoryStores.length > 0) env.OMA_MEMORY_DIR = SESSION_MEMORY_ROOT;
  for (const store of facts.memoryStores) env[sessionMemoryEnvKey(store.storeName)] = store.path;
  if (facts.outputs !== null) env.OMA_OUTPUTS_DIR = facts.outputs.path;
  if (facts.mcpReceipts !== undefined) {
    env.OMA_MCP_RECEIPTS_MODE = facts.mcpReceipts.mode;
    env.OMA_MCP_RECEIPTS_ADAPTERS = facts.mcpReceipts.adapters.join(",");
    if (facts.mcpReceipts.mode === "files") {
      env.OMA_MCP_RECEIPTS_DIR = facts.mcpReceipts.directory ?? SESSION_MCP_RECEIPTS_ROOT;
      env.OMA_MCP_RECEIPTS_INDEX = facts.mcpReceipts.indexPath ?? SESSION_MCP_RECEIPTS_INDEX_PATH;
      env.OMA_MCP_RECEIPTS_CAPABILITIES = facts.mcpReceipts.capabilitiesPath ?? SESSION_MCP_RECEIPTS_CAPABILITIES_PATH;
    }
  }
  return env;
}

/** Replace the managed resource namespace when composing a complete agent
 * environment. The patch-only helper above is also used during incremental
 * mounts, where clearing other mounts would be incorrect. Undefined explicitly
 * removes inherited values at the process transport boundary. */
export function reconcileSessionResourceEnvironment(
  facts: Pick<SessionResourceFacts, "memoryStores" | "outputs" | "mcpReceipts">,
  inherited: Readonly<Record<string, string | undefined>>,
  ambientKeys: readonly string[] = [],
): Record<string, string | undefined> {
  const env = { ...inherited };
  for (const key of [...Object.keys(env), ...ambientKeys]) {
    if (key === "OMA_OUTPUTS_DIR" || key.startsWith("OMA_MEMORY_") || key.startsWith("OMA_MCP_RECEIPTS_")) {
      env[key] = undefined;
    }
  }
  return { ...env, ...sessionResourceEnvironment(facts) };
}

export function sessionMemoryReminder(store: SessionMemoryResourceFact): SessionResourceReminder {
  const lines = [
    `## Memory store: ${store.storeName}`,
    `Mounted at ${store.path}/ (${store.access === "read_only" ? "read-only" : "read-write"})`,
  ];
  if (store.description) lines.push(store.description);
  if (store.instructions) lines.push(store.instructions);
  if (store.access === "read_only") {
    lines.push("(read-only mount — write attempts to this directory will fail)");
  }
  return { source: `memory:${store.storeId}`, text: lines.join("\n") };
}

export function sessionSkillReminder(skill: SessionSkillResourceFact): SessionResourceReminder {
  const label = skill.name || skill.skillId;
  return {
    source: `skill_files:${skill.skillId}`,
    text: [
      `Skill "${label}" files are installed at ${skill.directory}/ (manifest: ${skill.manifestPath}).`,
      `Relative paths in its SKILL.md, including bundled scripts, resolve against ${skill.directory}/; run bundled scripts from that directory (for example \`cd '${skill.directory}' && <command from SKILL.md>\`).`,
    ].join("\n"),
  };
}

export function sessionOutputsReminder(outputs: SessionOutputResourceFact): SessionResourceReminder {
  return {
    source: "session_outputs",
    text: `Files you write under \`${outputs.path}/\` persist after the session ends and are downloadable by the user. Use this path for final artifacts the user should keep. Files written anywhere else are scratch and are not collected as Session outputs.`,
  };
}

export function sessionMcpReceiptsReminder(
  mcpReceipts: SessionMcpReceiptsResourceFact,
  context?: { workspaceRoot?: string; outputsPath?: string | null },
): SessionResourceReminder {
  if (mcpReceipts.mode === "message_only") {
    const reasonSuffix = mcpReceipts.reason ? ` (${mcpReceipts.reason})` : "";
    return {
      source: "session_mcp_receipts",
      text: `MCP receipt file exposure is unavailable in this runtime (mode: message_only${reasonSuffix}). MCP tool results are delivered inline as messages only; do not guess receipt directories or depend on harness-internal cache paths.`,
    };
  }
  const directory = mcpReceipts.directory ?? SESSION_MCP_RECEIPTS_ROOT;
  const indexPath = mcpReceipts.indexPath ?? SESSION_MCP_RECEIPTS_INDEX_PATH;
  const capabilitiesPath = mcpReceipts.capabilitiesPath ?? SESSION_MCP_RECEIPTS_CAPABILITIES_PATH;
  const adapters = mcpReceipts.adapters.length > 0 ? mcpReceipts.adapters.join(", ") : "none";
  const workspaceRoot = context?.workspaceRoot ?? SESSION_WORKSPACE_ROOT;
  const outputsPart = context?.outputsPath
    ? ` and published outputs (\`${context.outputsPath}/\`)`
    : "";
  return {
    source: "session_mcp_receipts",
    text: [
      `Session-scoped raw MCP tool receipts are exposed read-only under \`${directory}/\`:`,
      `- Capabilities manifest: \`${capabilitiesPath}\` (enabled adapters: ${adapters})`,
      `- Per-call receipt index: \`${indexPath}\``,
      `- Per-call files: \`${directory}/calls/<receipt_id>/meta.json\`, \`response.raw\`, and \`result.json\` (when JSON)`,
      `Use \`${indexPath}\` (or the \`_meta["openma/mcp_receipt"]\` locator returned on MCP tool calls) rather than harness-internal cache directories. \`${directory}/\` is read-only session evidence retained across restarts, separate from temporary working files (\`${workspaceRoot}/\`)` + `${outputsPart}.`,
    ].join("\n"),
  };
}

export interface SessionResourceReminderOptions {
  /** Set by hosts whose prompt already carries the platform outputs guidance
   * (`@open-managed-agents/agent-harness` `composeSystemPrompt`) for the same
   * {@link SESSION_OUTPUTS_PATH}, so the same instruction is not sent twice. */
  outputsGuidedByPlatform?: boolean;
  /** Include when the caller resolved the runtime workspace, not a guessed default. */
  includeWorkspace?: boolean;
}

/** Model-visible guidance for the facts, in a stable order: Skill locations,
 * Memory Stores, outputs, then MCP receipt capability. Byte-stable for equal
 * facts (prompt cache). */
export function sessionResourceReminders(
  facts: SessionResourceFacts,
  options: SessionResourceReminderOptions = {},
): SessionResourceReminder[] {
  const reminders = [
    ...(options.includeWorkspace ? [{ source: "session_workspace", text: `The session workspace is ${facts.workspaceRoot}/. Resolve task-relative paths from this workspace unless a Skill specifies its own directory.` }] : []),
    ...facts.skills.map(sessionSkillReminder),
    ...facts.memoryStores.map(sessionMemoryReminder),
  ];
  if (facts.outputs !== null) {
    const platformCovers = options.outputsGuidedByPlatform === true && facts.outputs.path === SESSION_OUTPUTS_PATH;
    if (!platformCovers) reminders.push(sessionOutputsReminder(facts.outputs));
  }
  if (facts.mcpReceipts !== undefined) {
    reminders.push(sessionMcpReceiptsReminder(facts.mcpReceipts, {
      workspaceRoot: facts.workspaceRoot,
      outputsPath: facts.outputs?.path ?? null,
    }));
  }
  return reminders;
}

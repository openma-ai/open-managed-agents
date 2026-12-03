/**
 * Pure update-diff calculator for AgentFormDialog.
 *
 * Compares the saved agent definition against the materialized update payload
 * using the same normalization rules as `updateAgent` on the server so:
 * - unchanged / server-no-op edits report `hasChanges: false` (skipping the
 *   confirmation step rather than falsely promising `v{n+1}`), and
 * - any field that will actually change — including tool policies, multi-agent
 *   subagents, metadata, `_oma` extensions, and advanced JSON/YAML keys — is
 *   surfaced clearly before saving.
 */
import type { AgentRecord as Agent } from "../../types/agent";
import { agentToPreservedConfig, materializeAgentUpdate } from "./agentFormCodec";

export interface AgentDiffModification {
  label: string;
  before: string;
  after: string;
}

export interface AgentDiffItem {
  key: string;
  label: string;
  kind: "scalar" | "multiline" | "list";
  before?: string;
  after?: string;
  added?: string[];
  removed?: string[];
  modified?: AgentDiffModification[];
}

export interface AgentUpdateDiff {
  currentVersion: number;
  nextVersion: number;
  items: AgentDiffItem[];
  hasChanges: boolean;
}

const DEFAULT_PERMISSION_POLICY = { type: "always_allow" } as const;

const KNOWN_TOP_LEVEL_KEYS = new Set([
  "name",
  "description",
  "model",
  "system",
  "tools",
  "skills",
  "mcp_servers",
  "multiagent",
  "metadata",
  "_oma",
]);

const KNOWN_OMA_KEYS = new Set([
  "harness",
  "aux_model",
  "appendable_prompts",
  "enable_general_subagent",
  "acp",
  "runtime_binding",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    isRecord(item)
      ? Object.fromEntries(
          Object.entries(item)
            .filter(([, entry]) => entry !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : item,
  );
}

function normalizeText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeModel(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") return value ? { id: value } : null;
  if (!isRecord(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined && v !== null) out[k] = structuredClone(v);
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeDefaultConfig(input: unknown): Record<string, unknown> {
  const base = isRecord(input) ? structuredClone(input) : {};
  return {
    ...base,
    enabled: typeof base.enabled === "boolean" ? base.enabled : true,
    permission_policy: isRecord(base.permission_policy)
      ? base.permission_policy
      : { ...DEFAULT_PERMISSION_POLICY },
  };
}

function normalizeToolEntry(entry: unknown): unknown {
  if (!isRecord(entry)) return entry;
  if (entry.type === "agent_toolset_20260401") {
    const defaultConfig = normalizeDefaultConfig(entry.default_config);
    const configs = Array.isArray(entry.configs)
      ? entry.configs.map((cfg) => {
          if (!isRecord(cfg)) return cfg;
          const next = structuredClone(cfg);
          if (typeof next.name === "string" && next.type === undefined) {
            next.type = next.name;
          }
          if (next.enabled === undefined) next.enabled = defaultConfig.enabled;
          if (next.permission_policy === undefined) {
            next.permission_policy = structuredClone(defaultConfig.permission_policy);
          }
          return next;
        })
      : [];
    const next = structuredClone(entry);
    next.default_config = defaultConfig;
    next.configs = configs;
    return next;
  }
  if (entry.type === "mcp_toolset") {
    const defaultConfig = normalizeDefaultConfig(entry.default_config);
    const configs = Array.isArray(entry.configs)
      ? entry.configs.map((cfg) => {
          if (!isRecord(cfg)) return cfg;
          const next = structuredClone(cfg);
          if (next.enabled === undefined) next.enabled = defaultConfig.enabled;
          if (next.permission_policy === undefined) {
            next.permission_policy = structuredClone(defaultConfig.permission_policy);
          }
          return next;
        })
      : [];
    const next = structuredClone(entry);
    next.default_config = defaultConfig;
    next.configs = configs;
    return next;
  }
  return structuredClone(entry);
}

function normalizeTools(value: unknown): unknown[] {
  return Array.isArray(value) ? value.map(normalizeToolEntry) : [];
}

function normalizeSkills(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((skill) => ({
    ...structuredClone(skill),
    version: typeof skill.version === "string" && skill.version.length > 0
      ? skill.version
      : "latest",
  }));
}

function normalizeMcpServers(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRecord).map((row) => structuredClone(row)) : [];
}

function normalizeMetadata(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function normalizeOma(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null) continue;
    if (k === "aux_model") {
      const normalized = normalizeModel(v);
      if (normalized) out[k] = normalized;
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

function formatModelSummary(model: Record<string, unknown> | null): string {
  if (!model) return "(none)";
  const id = typeof model.id === "string" ? model.id : JSON.stringify(model);
  const extras: string[] = [];
  if (typeof model.speed === "string") extras.push(`speed: ${model.speed}`);
  if (isRecord(model.effort) && typeof model.effort.type === "string") {
    extras.push(`effort: ${model.effort.type}`);
  } else if (typeof model.effort === "string") {
    extras.push(`effort: ${model.effort}`);
  }
  if (typeof model.inference_geo === "string") extras.push(`geo: ${model.inference_geo}`);
  if (typeof model.max_tokens === "number") extras.push(`max_tokens: ${model.max_tokens}`);
  if (model.provider_options !== undefined) extras.push("provider_options");
  return extras.length > 0 ? `${id} (${extras.join(", ")})` : id;
}

function formatCompactValue(value: unknown): string {
  if (value === undefined || value === null) return "(none)";
  if (typeof value === "string") return value || "(empty)";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const raw = JSON.stringify(value);
  return raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
}

function formatDefaultPolicy(dc: unknown): string {
  if (!isRecord(dc)) return "enabled (always_allow)";
  const enabled = dc.enabled === false ? "disabled" : "enabled";
  const policy = isRecord(dc.permission_policy) && typeof dc.permission_policy.type === "string"
    ? dc.permission_policy.type
    : "always_allow";
  return `${enabled} (${policy})`;
}

function formatToolConfigSummary(cfg: Record<string, unknown>): string {
  const parts: string[] = [];
  if (cfg.enabled === false) {
    parts.push("disabled");
  } else {
    const policy = isRecord(cfg.permission_policy) && typeof cfg.permission_policy.type === "string"
      ? cfg.permission_policy.type
      : "enabled";
    parts.push(policy);
  }
  const extraKeys = Object.keys(cfg).filter(
    (k) => k !== "name" && k !== "type" && k !== "enabled" && k !== "permission_policy",
  );
  if (extraKeys.length > 0) parts.push(extraKeys.join(", "));
  return parts.join(" · ");
}

function diffTools(beforeTools: unknown[], afterTools: unknown[]): AgentDiffItem | null {
  if (canonicalJson(beforeTools) === canonicalJson(afterTools)) return null;

  const added: string[] = [];
  const removed: string[] = [];
  const modified: AgentDiffModification[] = [];

  const findManaged = (list: unknown[]) =>
    list.find((t): t is Record<string, unknown> => isRecord(t) && t.type === "agent_toolset_20260401");
  const beforeManaged = findManaged(beforeTools);
  const afterManaged = findManaged(afterTools);

  if (!beforeManaged && afterManaged) {
    added.push(`Built-in toolset (${formatDefaultPolicy(afterManaged.default_config)})`);
  } else if (beforeManaged && !afterManaged) {
    removed.push(`Built-in toolset (${formatDefaultPolicy(beforeManaged.default_config)})`);
  } else if (beforeManaged && afterManaged) {
    if (canonicalJson(beforeManaged.default_config) !== canonicalJson(afterManaged.default_config)) {
      modified.push({
        label: "Default tool policy",
        before: formatDefaultPolicy(beforeManaged.default_config),
        after: formatDefaultPolicy(afterManaged.default_config),
      });
    }
    const beforeConfigs = new Map(
      (Array.isArray(beforeManaged.configs) ? beforeManaged.configs : [])
        .filter((c): c is Record<string, unknown> => isRecord(c) && typeof c.name === "string")
        .map((c) => [c.name as string, c]),
    );
    const afterConfigs = new Map(
      (Array.isArray(afterManaged.configs) ? afterManaged.configs : [])
        .filter((c): c is Record<string, unknown> => isRecord(c) && typeof c.name === "string")
        .map((c) => [c.name as string, c]),
    );
    for (const [name, cfg] of afterConfigs) {
      const prev = beforeConfigs.get(name);
      if (!prev) {
        added.push(`${name}: ${formatToolConfigSummary(cfg)}`);
      } else if (canonicalJson(prev) !== canonicalJson(cfg)) {
        const prevText = formatToolConfigSummary(prev);
        const nextText = formatToolConfigSummary(cfg);
        modified.push({
          label: name,
          before: prevText === nextText ? formatCompactValue(prev) : prevText,
          after: prevText === nextText ? formatCompactValue(cfg) : nextText,
        });
      }
    }
    for (const [name, prev] of beforeConfigs) {
      if (!afterConfigs.has(name)) {
        removed.push(`${name}: ${formatToolConfigSummary(prev)}`);
      }
    }
  }

  const indexNamed = (list: unknown[], type: string, keyField: string) =>
    new Map(
      list
        .filter((t): t is Record<string, unknown> => isRecord(t) && t.type === type && typeof t[keyField] === "string")
        .map((t) => [t[keyField] as string, t]),
    );

  // MCP toolsets
  const beforeMcpToolsets = indexNamed(beforeTools, "mcp_toolset", "mcp_server_name");
  const afterMcpToolsets = indexNamed(afterTools, "mcp_toolset", "mcp_server_name");
  for (const [name, entry] of afterMcpToolsets) {
    const prev = beforeMcpToolsets.get(name);
    if (!prev) {
      added.push(`MCP toolset "${name}" (${formatDefaultPolicy(entry.default_config)})`);
    } else if (canonicalJson(prev) !== canonicalJson(entry)) {
      modified.push({
        label: `MCP toolset "${name}"`,
        before: formatDefaultPolicy(prev.default_config),
        after: formatDefaultPolicy(entry.default_config),
      });
    }
  }
  for (const name of beforeMcpToolsets.keys()) {
    if (!afterMcpToolsets.has(name)) {
      removed.push(`MCP toolset "${name}"`);
    }
  }

  // Custom tools
  const beforeCustom = indexNamed(beforeTools, "custom", "name");
  const afterCustom = indexNamed(afterTools, "custom", "name");
  for (const [name, entry] of afterCustom) {
    const prev = beforeCustom.get(name);
    if (!prev) {
      added.push(`Custom tool "${name}"`);
    } else if (canonicalJson(prev) !== canonicalJson(entry)) {
      modified.push({
        label: `Custom tool "${name}"`,
        before: formatCompactValue(prev.description ?? prev),
        after: formatCompactValue(entry.description ?? entry),
      });
    }
  }
  for (const name of beforeCustom.keys()) {
    if (!afterCustom.has(name)) {
      removed.push(`Custom tool "${name}"`);
    }
  }

  if (added.length === 0 && removed.length === 0 && modified.length === 0) {
    modified.push({
      label: "Tool configuration",
      before: `${beforeTools.length} tool ${beforeTools.length === 1 ? "entry" : "entries"}`,
      after: `${afterTools.length} tool ${afterTools.length === 1 ? "entry" : "entries"}`,
    });
  }

  return {
    key: "tools",
    label: "Tools & policy",
    kind: "list",
    ...(added.length > 0 ? { added } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    ...(modified.length > 0 ? { modified } : {}),
  };
}

function diffSkills(
  beforeSkills: Array<Record<string, unknown>>,
  afterSkills: Array<Record<string, unknown>>,
): AgentDiffItem | null {
  if (canonicalJson(beforeSkills) === canonicalJson(afterSkills)) return null;

  const keyOf = (skill: Record<string, unknown>) => `${String(skill.type ?? "custom")}:${String(skill.skill_id ?? "")}`;
  const labelOf = (skill: Record<string, unknown>) => {
    const id = String(skill.skill_id ?? "");
    const ver = typeof skill.version === "string" && skill.version !== "latest" ? ` (${skill.version})` : "";
    return `${id}${ver}`;
  };

  const beforeMap = new Map(beforeSkills.map((s) => [keyOf(s), s]));
  const afterMap = new Map(afterSkills.map((s) => [keyOf(s), s]));
  const added: string[] = [];
  const removed: string[] = [];
  const modified: AgentDiffModification[] = [];

  for (const [key, next] of afterMap) {
    const prev = beforeMap.get(key);
    if (!prev) {
      added.push(labelOf(next));
    } else if (canonicalJson(prev) !== canonicalJson(next)) {
      modified.push({
        label: String(next.skill_id ?? key),
        before: String(prev.version ?? "latest"),
        after: String(next.version ?? "latest"),
      });
    }
  }
  for (const [key, prev] of beforeMap) {
    if (!afterMap.has(key)) {
      removed.push(labelOf(prev));
    }
  }
  if (added.length === 0 && removed.length === 0 && modified.length === 0) {
    modified.push({
      label: "Order",
      before: beforeSkills.map(labelOf).join(", "),
      after: afterSkills.map(labelOf).join(", "),
    });
  }

  return {
    key: "skills",
    label: "Skills",
    kind: "list",
    ...(added.length > 0 ? { added } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    ...(modified.length > 0 ? { modified } : {}),
  };
}

function formatMcpServer(server: Record<string, unknown>): string {
  const name = String(server.name ?? "");
  if (server.type === "stdio") {
    const cmd = typeof server.command === "string" ? server.command : "stdio";
    return `${name} (stdio: ${cmd})`;
  }
  const url = typeof server.url === "string" ? server.url : "url";
  return `${name} (${url})`;
}

function diffMcpServers(
  beforeServers: Array<Record<string, unknown>>,
  afterServers: Array<Record<string, unknown>>,
): AgentDiffItem | null {
  if (canonicalJson(beforeServers) === canonicalJson(afterServers)) return null;

  const beforeMap = new Map(beforeServers.map((s) => [String(s.name ?? ""), s]));
  const afterMap = new Map(afterServers.map((s) => [String(s.name ?? ""), s]));
  const added: string[] = [];
  const removed: string[] = [];
  const modified: AgentDiffModification[] = [];

  for (const [name, next] of afterMap) {
    const prev = beforeMap.get(name);
    if (!prev) {
      added.push(formatMcpServer(next));
    } else if (canonicalJson(prev) !== canonicalJson(next)) {
      const prevSummary = formatMcpServer(prev);
      const nextSummary = formatMcpServer(next);
      modified.push({
        label: name,
        before: prevSummary === nextSummary ? formatCompactValue(prev) : prevSummary,
        after: prevSummary === nextSummary ? formatCompactValue(next) : nextSummary,
      });
    }
  }
  for (const [name, prev] of beforeMap) {
    if (!afterMap.has(name)) {
      removed.push(formatMcpServer(prev));
    }
  }
  if (added.length === 0 && removed.length === 0 && modified.length === 0) {
    modified.push({
      label: "Order",
      before: beforeServers.map((s) => String(s.name ?? "")).join(", "),
      after: afterServers.map((s) => String(s.name ?? "")).join(", "),
    });
  }

  return {
    key: "mcp_servers",
    label: "MCP Servers",
    kind: "list",
    ...(added.length > 0 ? { added } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    ...(modified.length > 0 ? { modified } : {}),
  };
}

function formatSubagentMember(entry: unknown): string {
  if (typeof entry === "string") return entry;
  if (!isRecord(entry)) return String(entry);
  if (entry.type === "self") return "self";
  const id = typeof entry.id === "string" ? entry.id : JSON.stringify(entry);
  return typeof entry.version === "number" ? `${id} (v${entry.version})` : id;
}

function diffMultiagent(beforeVal: unknown, afterVal: unknown): AgentDiffItem | null {
  const before = isRecord(beforeVal) ? beforeVal : null;
  const after = isRecord(afterVal) ? afterVal : null;
  if (canonicalJson(before) === canonicalJson(after)) return null;

  const added: string[] = [];
  const removed: string[] = [];
  const modified: AgentDiffModification[] = [];

  const beforeSub = isRecord(before?.subagents) ? before.subagents : null;
  const afterSub = isRecord(after?.subagents) ? after.subagents : null;

  const beforeSubType = typeof beforeSub?.type === "string" ? beforeSub.type : "disabled";
  const afterSubType = typeof afterSub?.type === "string" ? afterSub.type : "disabled";
  if (beforeSubType !== afterSubType) {
    modified.push({ label: "Subagents", before: beforeSubType, after: afterSubType });
  }

  const beforeInline = isRecord(beforeSub?.inline_agents) && typeof beforeSub.inline_agents.type === "string"
    ? beforeSub.inline_agents.type
    : "disabled";
  const afterInline = isRecord(afterSub?.inline_agents) && typeof afterSub.inline_agents.type === "string"
    ? afterSub.inline_agents.type
    : "disabled";
  if (beforeInline !== afterInline) {
    modified.push({ label: "Inline agents", before: beforeInline, after: afterInline });
  }

  const memberKey = (entry: unknown) => {
    if (typeof entry === "string") return entry;
    if (isRecord(entry) && entry.type === "self") return "self";
    if (isRecord(entry) && typeof entry.id === "string") return entry.id;
    return canonicalJson(entry);
  };
  const beforeRoster = new Map(
    (Array.isArray(beforeSub?.predefined_agents) ? beforeSub.predefined_agents : [])
      .map((entry) => [memberKey(entry), entry]),
  );
  const afterRoster = new Map(
    (Array.isArray(afterSub?.predefined_agents) ? afterSub.predefined_agents : [])
      .map((entry) => [memberKey(entry), entry]),
  );

  for (const [key, next] of afterRoster) {
    const prev = beforeRoster.get(key);
    if (!prev) {
      added.push(formatSubagentMember(next));
    } else if (canonicalJson(prev) !== canonicalJson(next)) {
      modified.push({
        label: key,
        before: formatSubagentMember(prev),
        after: formatSubagentMember(next),
      });
    }
  }
  for (const [key, prev] of beforeRoster) {
    if (!afterRoster.has(key)) {
      removed.push(formatSubagentMember(prev));
    }
  }

  if (added.length === 0 && removed.length === 0 && modified.length === 0) {
    modified.push({
      label: "Configuration",
      before: formatCompactValue(before),
      after: formatCompactValue(after),
    });
  }

  return {
    key: "multiagent",
    label: "Multi-Agent",
    kind: "list",
    ...(added.length > 0 ? { added } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    ...(modified.length > 0 ? { modified } : {}),
  };
}

function diffMetadata(
  beforeMeta: Record<string, string>,
  afterMeta: Record<string, string>,
): AgentDiffItem | null {
  if (canonicalJson(beforeMeta) === canonicalJson(afterMeta)) return null;

  const added: string[] = [];
  const removed: string[] = [];
  const modified: AgentDiffModification[] = [];

  for (const [k, v] of Object.entries(afterMeta)) {
    if (!Object.hasOwn(beforeMeta, k)) {
      added.push(`${k}=${v}`);
    } else if (beforeMeta[k] !== v) {
      modified.push({ label: k, before: beforeMeta[k], after: v });
    }
  }
  for (const [k, v] of Object.entries(beforeMeta)) {
    if (!Object.hasOwn(afterMeta, k)) {
      removed.push(`${k}=${v}`);
    }
  }

  return {
    key: "metadata",
    label: "Metadata",
    kind: "list",
    ...(added.length > 0 ? { added } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    ...(modified.length > 0 ? { modified } : {}),
  };
}

function diffStringList(
  key: string,
  label: string,
  beforeRaw: unknown,
  afterRaw: unknown,
): AgentDiffItem | null {
  const before = Array.isArray(beforeRaw) ? beforeRaw.filter((x): x is string => typeof x === "string") : [];
  const after = Array.isArray(afterRaw) ? afterRaw.filter((x): x is string => typeof x === "string") : [];
  if (canonicalJson(before) === canonicalJson(after)) return null;

  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const added = after.filter((x) => !beforeSet.has(x));
  const removed = before.filter((x) => !afterSet.has(x));
  const modified: AgentDiffModification[] = [];
  if (added.length === 0 && removed.length === 0) {
    modified.push({
      label: "Order",
      before: before.join(", ") || "(none)",
      after: after.join(", ") || "(none)",
    });
  }

  return {
    key,
    label,
    kind: "list",
    ...(added.length > 0 ? { added } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    ...(modified.length > 0 ? { modified } : {}),
  };
}

export function computeAgentUpdateDiff(
  currentAgent: Agent,
  payload: Record<string, unknown>,
): AgentUpdateDiff {
  const before = agentToPreservedConfig(currentAgent);
  const after = materializeAgentUpdate(before, payload);
  const items: AgentDiffItem[] = [];

  // Name
  const beforeName = typeof before.name === "string" ? before.name : "";
  const afterName = typeof after.name === "string" ? after.name : "";
  if (beforeName !== afterName) {
    items.push({
      key: "name",
      label: "Name",
      kind: "scalar",
      before: beforeName || "(empty)",
      after: afterName || "(empty)",
    });
  }

  // Description
  const beforeDesc = normalizeText(before.description);
  const afterDesc = normalizeText(after.description);
  if (beforeDesc !== afterDesc) {
    items.push({
      key: "description",
      label: "Description",
      kind: "scalar",
      before: beforeDesc ?? "(empty)",
      after: afterDesc ?? "(empty)",
    });
  }

  // Model
  const beforeModel = normalizeModel(before.model);
  const afterModel = normalizeModel(after.model);
  if (canonicalJson(beforeModel) !== canonicalJson(afterModel)) {
    const beforeSummary = formatModelSummary(beforeModel);
    const afterSummary = formatModelSummary(afterModel);
    items.push({
      key: "model",
      label: "Model",
      kind: "scalar",
      before: beforeSummary === afterSummary ? formatCompactValue(beforeModel) : beforeSummary,
      after: beforeSummary === afterSummary ? formatCompactValue(afterModel) : afterSummary,
    });
  }

  // System prompt
  const beforeSystem = normalizeText(before.system);
  const afterSystem = normalizeText(after.system);
  if (beforeSystem !== afterSystem) {
    items.push({
      key: "system",
      label: "System Prompt",
      kind: "multiline",
      before: beforeSystem ?? "(empty)",
      after: afterSystem ?? "(empty)",
    });
  }

  // Tools & policy
  const toolsDiff = diffTools(normalizeTools(before.tools), normalizeTools(after.tools));
  if (toolsDiff) items.push(toolsDiff);

  // Skills
  const skillsDiff = diffSkills(normalizeSkills(before.skills), normalizeSkills(after.skills));
  if (skillsDiff) items.push(skillsDiff);

  // MCP servers
  const mcpDiff = diffMcpServers(
    normalizeMcpServers(before.mcp_servers),
    normalizeMcpServers(after.mcp_servers),
  );
  if (mcpDiff) items.push(mcpDiff);

  // Multi-Agent
  const multiagentDiff = diffMultiagent(before.multiagent, after.multiagent);
  if (multiagentDiff) items.push(multiagentDiff);

  // Metadata
  const metadataDiff = diffMetadata(
    normalizeMetadata(before.metadata),
    normalizeMetadata(after.metadata),
  );
  if (metadataDiff) items.push(metadataDiff);

  // _oma extensions
  const beforeOma = normalizeOma(before._oma);
  const afterOma = normalizeOma(after._oma);

  if (canonicalJson(beforeOma.harness) !== canonicalJson(afterOma.harness)) {
    items.push({
      key: "_oma.harness",
      label: "Harness",
      kind: "scalar",
      before: typeof beforeOma.harness === "string" ? beforeOma.harness : "default",
      after: typeof afterOma.harness === "string" ? afterOma.harness : "default",
    });
  }

  if (canonicalJson(beforeOma.aux_model) !== canonicalJson(afterOma.aux_model)) {
    const beforeAux = normalizeModel(beforeOma.aux_model);
    const afterAux = normalizeModel(afterOma.aux_model);
    const beforeSummary = formatModelSummary(beforeAux);
    const afterSummary = formatModelSummary(afterAux);
    items.push({
      key: "_oma.aux_model",
      label: "Auxiliary Model",
      kind: "scalar",
      before: beforeSummary === afterSummary ? formatCompactValue(beforeAux) : beforeSummary,
      after: beforeSummary === afterSummary ? formatCompactValue(afterAux) : afterSummary,
    });
  }

  const promptsDiff = diffStringList(
    "_oma.appendable_prompts",
    "Appendable Prompts",
    beforeOma.appendable_prompts,
    afterOma.appendable_prompts,
  );
  if (promptsDiff) items.push(promptsDiff);

  if (canonicalJson(beforeOma.enable_general_subagent) !== canonicalJson(afterOma.enable_general_subagent)) {
    items.push({
      key: "_oma.enable_general_subagent",
      label: "General Subagent",
      kind: "scalar",
      before: formatCompactValue(beforeOma.enable_general_subagent ?? false),
      after: formatCompactValue(afterOma.enable_general_subagent ?? false),
    });
  }

  if (canonicalJson(beforeOma.acp) !== canonicalJson(afterOma.acp)) {
    items.push({
      key: "_oma.acp",
      label: "ACP Configuration",
      kind: "scalar",
      before: formatCompactValue(beforeOma.acp),
      after: formatCompactValue(afterOma.acp),
    });
  }

  if (canonicalJson(beforeOma.runtime_binding) !== canonicalJson(afterOma.runtime_binding)) {
    items.push({
      key: "_oma.runtime_binding",
      label: "Runtime Binding",
      kind: "scalar",
      before: formatCompactValue(beforeOma.runtime_binding),
      after: formatCompactValue(afterOma.runtime_binding),
    });
  }

  // Remaining unknown _oma keys
  const extraOmaKeys = new Set([
    ...Object.keys(beforeOma),
    ...Object.keys(afterOma),
  ]);
  for (const key of [...extraOmaKeys].sort()) {
    if (KNOWN_OMA_KEYS.has(key)) continue;
    if (canonicalJson(beforeOma[key]) !== canonicalJson(afterOma[key])) {
      items.push({
        key: `_oma.${key}`,
        label: `_oma.${key}`,
        kind: "scalar",
        before: formatCompactValue(beforeOma[key]),
        after: formatCompactValue(afterOma[key]),
      });
    }
  }

  // Remaining unknown top-level keys (e.g. edited via YAML/JSON)
  const extraTopKeys = new Set([
    ...Object.keys(before),
    ...Object.keys(after),
  ]);
  for (const key of [...extraTopKeys].sort()) {
    if (KNOWN_TOP_LEVEL_KEYS.has(key)) continue;
    if (canonicalJson(before[key]) !== canonicalJson(after[key])) {
      items.push({
        key,
        label: key,
        kind: "scalar",
        before: formatCompactValue(before[key]),
        after: formatCompactValue(after[key]),
      });
    }
  }

  const currentVersion = typeof currentAgent.version === "number" ? currentAgent.version : 1;
  return {
    currentVersion,
    nextVersion: currentVersion + 1,
    items,
    hasChanges: items.length > 0,
  };
}

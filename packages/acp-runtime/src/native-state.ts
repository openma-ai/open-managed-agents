import { PLATFORM_ROOT } from "@open-managed-agents/sandbox";

/**
 * Native session profiles for ACP agents.
 *
 * ACP remains the only interaction protocol. These profiles only describe
 * where an ACP-backed coding agent keeps the private session artifacts needed by
 * `session/resume` (or legacy `session/load`) after a sandbox is restored. The path knowledge is derived
 * from Harbor's installed-agent adapters unless noted otherwise.
 */

export interface AcpStatefulAgentSpec {
  /** Canonical ACP registry id. Old records may omit this. */
  id?: string;
  command: string;
  args?: string[];
  env?: Record<string, string | undefined>;
  cwd?: string;
}

export type AcpNativeStateAdapterId =
  | "aider"
  | "kimi-code"
  | "mimo"
  | "claude-code"
  | "codex"
  | "gemini"
  | "opencode"
  | "pi"
  | "mcode"
  | "copilot"
  | "cortex-code"
  | "goose"
  | "junie"
  | "kimi"
  | "qwen-code"
  | "mistral-vibe"
  | "dsh"
  | "hermes";

/**
 * One native session artifact. Only these per-agent artifacts are part of the
 * portable persistence contract; the rest of the agent profile is ephemeral.
 */
export interface AcpNativeSessionArtifact {
  /** Durable copy included in the portable workspace checkpoint. */
  path: string;
  /** Agent-owned source path in the ephemeral runtime filesystem. */
  runtimePath: string;
  kind: "directory" | "file" | "sqlite";
  requiredForResume: boolean;
}

export interface AcpAgentStateBinding {
  adapterId: AcpNativeStateAdapterId | "opaque";
  durability: "native" | "acp" | "opaque";
  /** `acp-only` retains files for inspection but does not promise resume. */
  resume: "native-and-acp" | "acp-only";
  rootPath: string;
  checkpointPath: string;
  /** Ephemeral root used as the agent's native HOME/config directory. */
  nativePath: string;
  /** Durable root containing only copied native session artifacts. */
  checkpointNativePath: string;
  /** The complete and exclusive set of native files/directories to persist. */
  sessionArtifacts: readonly AcpNativeSessionArtifact[];
  agent: AcpStatefulAgentSpec;
}

export interface AcpNativeStateProfile {
  id: AcpNativeStateAdapterId;
  provenance: "harbor" | "oma";
  durability: "native" | "acp";
  resume: AcpAgentStateBinding["resume"];
  matches(agent: AcpStatefulAgentSpec): boolean;
  bindEnvironment(nativePath: string): Record<string, string>;
  sessionArtifacts(nativePath: string): readonly AcpNativeSessionArtifact[];
}

const directory = (
  path: string,
  requiredForResume = true,
): AcpNativeSessionArtifact => ({
  path,
  runtimePath: path,
  kind: "directory",
  requiredForResume,
});

const sqlite = (path: string, requiredForResume = true): AcpNativeSessionArtifact => ({
  path,
  runtimePath: path,
  kind: "sqlite",
  requiredForResume,
});

export const ACP_NATIVE_STATE_PROFILES: readonly AcpNativeStateProfile[] = [
  {
    id: "aider",
    provenance: "oma",
    durability: "acp",
    resume: "acp-only",
    matches: (agent) => matchesIdentity(agent, ["aider", "aider-acp"]),
    // Harbor can launch Aider, but Aider's local transcript is not a stable
    // native resume contract. Keep the ACP checkpoint as the portable state.
    bindEnvironment: () => ({}),
    sessionArtifacts: () => [],
  },
  {
    id: "claude-code",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, [
      "claude-acp",
      "claude-agent-acp",
      "claude-code-acp",
    ]),
    bindEnvironment: (nativePath) => ({ CLAUDE_CONFIG_DIR: nativePath }),
    sessionArtifacts: (nativePath) => [directory(`${nativePath}/projects`)],
  },
  {
    id: "codex",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, [
      "codex-acp",
      "codex-cli",
      "codex-acp-bridge",
    ]),
    bindEnvironment: (nativePath) => ({
      CODEX_HOME: nativePath,
      HOME: `${nativePath}/home`,
    }),
    sessionArtifacts: (nativePath) => [directory(`${nativePath}/sessions`)],
  },
  {
    id: "gemini",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["gemini", "gemini-cli"]),
    // Gemini appends `.gemini` below this supported isolation root.
    bindEnvironment: (nativePath) => ({ GEMINI_CLI_HOME: nativePath }),
    sessionArtifacts: (nativePath) => [directory(`${nativePath}/.gemini/tmp`)],
  },
  {
    id: "opencode",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["opencode"]),
    bindEnvironment: (nativePath) => ({
      XDG_CONFIG_HOME: `${nativePath}/xdg-config`,
      XDG_DATA_HOME: `${nativePath}/xdg-data`,
      XDG_STATE_HOME: `${nativePath}/xdg-state`,
    }),
    sessionArtifacts: (nativePath) => [
      directory(`${nativePath}/xdg-data/opencode`),
      directory(`${nativePath}/xdg-state/opencode`),
    ],
  },
  {
    id: "pi",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["pi-acp"])
      && !isOpenmaPiInstalledLauncher(agent.command)
      && !matchesIdentity({ command: agent.command }, ["openma-pi-acp"]),
    // Frozen legacy launch commands still need the adapter's ACP/native id map.
    bindEnvironment: (nativePath) => ({
      HOME: `${nativePath}/home`,
      PI_CODING_AGENT_DIR: `${nativePath}/home/.pi/agent`,
    }),
    sessionArtifacts: (nativePath) => [
      directory(`${nativePath}/home/.pi/agent/sessions`),
      { path: `${nativePath}/home/.pi/pi-acp/session-map.json`, runtimePath: `${nativePath}/home/.pi/pi-acp/session-map.json`,
        kind: "file", requiredForResume: true },
    ],
  },
  {
    // Share the durable namespace so existing OpenMA-adapter checkpoints stay
    // valid; profile selection follows the frozen executable, not registry id.
    id: "pi",
    provenance: "oma",
    durability: "native",
    resume: "native-and-acp",
    // Environment setup exposes a generic launcher path, while the selected
    // pinned package is still @openma/pi-acp. Identify that immutable
    // installation namespace so it does not inherit the old pi-acp id map.
    matches: (agent) => matchesIdentity(agent, ["openma-pi-acp"])
      || isOpenmaPiInstalledLauncher(agent.command),
    // @openma/pi-acp uses pi's native session ids and store directly for
    // session/resume and session/load. There is no adapter-owned id map.
    bindEnvironment: (nativePath) => ({
      HOME: `${nativePath}/home`,
      PI_CODING_AGENT_DIR: `${nativePath}/home/.pi/agent`,
    }),
    sessionArtifacts: (nativePath) => [
      directory(`${nativePath}/home/.pi/agent/sessions`),
    ],
  },
  {
    id: "mcode",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["mcode"]),
    bindEnvironment: (nativePath) => ({ MINIMAX_DATA_DIR: nativePath }),
    sessionArtifacts: (nativePath) => [
      directory(`${nativePath}/v2/sessions`),
      sqlite(`${nativePath}/v2/sqlite/runtime-state.sqlite`),
      sqlite(`${nativePath}/v2/sqlite/session-index.sqlite`),
    ],
  },
  {
    id: "copilot",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["github-copilot-cli", "copilot"]),
    bindEnvironment: (nativePath) => ({ HOME: `${nativePath}/home` }),
    sessionArtifacts: (nativePath) => [
      directory(`${nativePath}/home/.copilot/session-state`),
      sqlite(`${nativePath}/home/.copilot/session-store.db`),
    ],
  },
  {
    id: "cortex-code",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["cortex-code", "cortex"]),
    bindEnvironment: (nativePath) => ({ HOME: `${nativePath}/home` }),
    sessionArtifacts: (nativePath) => [directory(
      `${nativePath}/home/.snowflake/cortex/conversations`,
    )],
  },
  {
    id: "goose",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["goose"]),
    bindEnvironment: (nativePath) => ({
      XDG_CONFIG_HOME: `${nativePath}/xdg-config`,
      XDG_DATA_HOME: `${nativePath}/xdg-data`,
      XDG_STATE_HOME: `${nativePath}/xdg-state`,
    }),
    sessionArtifacts: (nativePath) => [
      directory(`${nativePath}/xdg-data/goose`),
      directory(`${nativePath}/xdg-state/goose`),
    ],
  },
  {
    id: "junie",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["junie"]),
    bindEnvironment: (nativePath) => ({ HOME: `${nativePath}/home` }),
    sessionArtifacts: (nativePath) => [directory(`${nativePath}/home/.junie/sessions`)],
  },
  {
    id: "kimi",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["kimi", "kimi-cli"]),
    bindEnvironment: (nativePath) => ({ KIMI_SHARE_DIR: `${nativePath}/share` }),
    sessionArtifacts: (nativePath) => [directory(`${nativePath}/share/sessions`)],
  },
  {
    id: "kimi-code",
    provenance: "oma",
    durability: "acp",
    resume: "acp-only",
    matches: (agent) => matchesIdentity(agent, ["kimi-code", "kimi-code-acp"]),
    bindEnvironment: () => ({}),
    sessionArtifacts: () => [],
  },
  {
    id: "qwen-code",
    provenance: "harbor",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["qwen-code", "qwen"]),
    bindEnvironment: (nativePath) => ({ HOME: `${nativePath}/home` }),
    sessionArtifacts: (nativePath) => [directory(`${nativePath}/home/.qwen/projects`)],
  },
  {
    id: "mistral-vibe",
    provenance: "harbor",
    durability: "native",
    // Harbor captures this session chain but does not advertise resume.
    resume: "acp-only",
    matches: (agent) => matchesIdentity(agent, ["mistral-vibe", "vibe-acp", "vibe"]),
    bindEnvironment: (nativePath) => ({ VIBE_HOME: nativePath }),
    sessionArtifacts: (nativePath) => [directory(`${nativePath}/logs/session`, false)],
  },
  {
    id: "mimo",
    provenance: "oma",
    durability: "acp",
    resume: "acp-only",
    matches: (agent) => matchesIdentity(agent, ["mimo", "mimo-acp"]),
    bindEnvironment: () => ({}),
    sessionArtifacts: () => [],
  },
  {
    id: "dsh",
    provenance: "oma",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, [
      "dsh-acp",
      "deepseek-harness-acp",
    ]),
    // dsh-acp owns one append-only JSONL session tree. Keep provider config,
    // credentials, logs and caches outside the portable session contract.
    bindEnvironment: (nativePath) => ({
      // 0.4.6 profile composition reads $DSH_HOME/sessions; current releases
      // also honor the explicit DSH_SESSION_ROOT setting. Bind both so native
      // resume is stable across adapter versions while only sessions/ is
      // declared portable below.
      DSH_HOME: nativePath,
      DSH_SESSION_ROOT: `${nativePath}/sessions`,
    }),
    sessionArtifacts: (nativePath) => [directory(`${nativePath}/sessions`)],
  },
  {
    id: "hermes",
    provenance: "oma",
    durability: "native",
    resume: "native-and-acp",
    matches: (agent) => matchesIdentity(agent, ["hermes"]),
    bindEnvironment: (nativePath) => ({ HERMES_HOME: nativePath }),
    sessionArtifacts: (nativePath) => [sqlite(`${nativePath}/state.db`)],
  },
];

/** The environment installer writes pinned ACP launchers under this private
 * namespace. The command itself is intentionally generic (`acp-launch.sh`),
 * so the package path is the only stable adapter identity available after the
 * worker receives its prepared inventory. */
function isOpenmaPiInstalledLauncher(command: string): boolean {
  return /(?:^|\/)\.oma\/installed-agent\/pi-acp\/[^/]+\/acp-launch\.sh$/u.test(command);
}

export type HarborNativeStateCoverage =
  | {
      harborId: string;
      status: "native-resume" | "native-capture" | "acp-adapter";
      profileId: AcpNativeStateAdapterId;
    }
  | { harborId: string; status: "requires-acp-adapter" };

/** Harbor native-resume inventory. Non-ACP agents remain explicit gaps. */
export const HARBOR_NATIVE_STATE_COVERAGE: readonly HarborNativeStateCoverage[] = [
  { harborId: "aider", status: "acp-adapter", profileId: "aider" },
  { harborId: "claude-code", status: "native-resume", profileId: "claude-code" },
  { harborId: "codex", status: "native-resume", profileId: "codex" },
  { harborId: "copilot-cli", status: "native-resume", profileId: "copilot" },
  { harborId: "cortex-code", status: "native-resume", profileId: "cortex-code" },
  { harborId: "gemini-cli", status: "native-resume", profileId: "gemini" },
  { harborId: "goose", status: "native-resume", profileId: "goose" },
  { harborId: "junie", status: "native-resume", profileId: "junie" },
  { harborId: "kimi-cli", status: "native-resume", profileId: "kimi" },
  { harborId: "kimi-code", status: "acp-adapter", profileId: "kimi-code" },
  { harborId: "mcode", status: "native-resume", profileId: "mcode" },
  { harborId: "mimo", status: "acp-adapter", profileId: "mimo" },
  { harborId: "opencode", status: "native-resume", profileId: "opencode" },
  { harborId: "pi", status: "native-resume", profileId: "pi" },
  { harborId: "qwen-code", status: "native-resume", profileId: "qwen-code" },
  { harborId: "vibe", status: "native-capture", profileId: "mistral-vibe" },
];

export function bindAcpAgentState(input: {
  sessionId: string;
  agent: AcpStatefulAgentSpec;
  /** Durable root for checkpointed native state. Defaults to `/oma/harness-state` (ADR 0016). */
  stateRoot?: string;
  /** Ephemeral root for per-session agent homes (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `HOME`, etc.).
   * Defaults to `/oma/agent-homes` (ADR 0016). */
  agentHomesRoot?: string;
}): AcpAgentStateBinding {
  const profile = ACP_NATIVE_STATE_PROFILES.find((candidate) =>
    candidate.matches(input.agent)
  );
  const adapterId = profile?.id ?? "opaque";
  const encodedSession = encodeURIComponent(input.sessionId);
  const stateBase = (input.stateRoot ?? `${PLATFORM_ROOT}/harness-state`).replace(/\/+$/u, "");
  const homesBase = (input.agentHomesRoot ?? `${PLATFORM_ROOT}/agent-homes`).replace(/\/+$/u, "");
  const rootPath = `${stateBase}/acp/${encodedSession}/${adapterId}/v1`;
  const runtimeRootPath = `${homesBase}/acp/${encodedSession}/${adapterId}/v1`;
  const nativePath = `${runtimeRootPath}/native`;
  const checkpointNativePath = `${rootPath}/native`;
  const sessionArtifacts = (profile?.sessionArtifacts(nativePath) ?? []).map(
    (artifact) => ({
      ...artifact,
      runtimePath: artifact.path,
      path: `${checkpointNativePath}${artifact.path.slice(nativePath.length)}`,
    }),
  );
  const agent = {
    ...input.agent,
    env: {
      ...(input.agent.env ?? {}),
      ...(profile?.bindEnvironment(nativePath) ?? {}),
      OPENMA_ACP_STATE_ROOT: runtimeRootPath,
    },
  };

  return {
    adapterId,
    durability: profile?.durability ?? "opaque",
    resume: profile?.resume ?? "acp-only",
    rootPath,
    checkpointPath: `${rootPath}/acp-session.json`,
    nativePath,
    checkpointNativePath,
    sessionArtifacts,
    agent,
  };
}

function matchesIdentity(
  agent: AcpStatefulAgentSpec,
  identities: readonly string[],
): boolean {
  if (agent.id !== undefined && identities.includes(agent.id)) return true;
  const command = agent.command.replaceAll("\\", "/").split("/").at(-1);
  return command !== undefined && identities.includes(command);
}

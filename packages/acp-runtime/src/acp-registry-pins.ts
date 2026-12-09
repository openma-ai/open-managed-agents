/**
 * Pinned ACP registry distributions for agents OpenMA installs inside a
 * sandbox, mirroring Harbor's `acp:<id>@<version>` installed agents.
 *
 * Entries are copied verbatim from the official registry's `<id>/agent.json`
 * at the stated version. Resolution is deliberately offline: the version and
 * package are fixed in this definition, never discovered at runtime, and a
 * reference without an exact pinned version is rejected rather than floated to
 * latest. Bump an entry by copying the new upstream agent.json here.
 *
 * Browser-safe: pure data and validation, no node imports.
 */

import { MODEL_PROVIDER_SECRET_ENV_KEYS } from "@open-managed-agents/inference-proxy";

import type { OfficialRegistryAgent } from "./registry-fetch.js";

/** Provider credential env names that must never be baked into a launcher. */
const PROVIDER_SECRET_ENV_KEYS = new Set<string>([
  ...MODEL_PROVIDER_SECRET_ENV_KEYS,
  "ANTHROPIC_AUTH_TOKEN",
]);
/** Sorted provider secret env names, stripped from install-time npm calls. */
export const ACP_PROVIDER_SECRET_ENV_KEYS: readonly string[] = [...PROVIDER_SECRET_ENV_KEYS].sort();
const SHELL_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;
const EXACT_SEMVER = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const PI_INSTALLED_VERSION = /^([^+]+)\+pi-([^+]+)$/;

/** Pi SDK npm package loaded as a peer dependency by `@openma/pi-acp@0.1.9`. */
export const PI_CODING_AGENT_PACKAGE = "@earendil-works/pi-coding-agent";
/** Supported Pi SDK range declared by `@openma/pi-acp@0.1.9` (`peerDependencies`). */
export const PI_CODING_AGENT_SUPPORTED_RANGE = ">=1.3.0 <2";
/** Certified Pi SDK version used when `pi-acp@0.1.9` omits `pi_version`. */
export const DEFAULT_PI_CODING_AGENT_VERSION = "1.5.2";
/** Pinned `@openma/pi-acp` release that takes Pi as a peer dependency (`openma-ai/pi-acp#12`). */
export const PI_ACP_ADAPTER_VERSION = "0.1.9";

export const PINNED_ACP_REGISTRY_AGENTS: readonly OfficialRegistryAgent[] = [
  // agentclientprotocol/registry claude-acp/agent.json, version 0.94.0.
  {
    id: "claude-acp",
    name: "Claude Agent",
    version: "0.94.0",
    description: "ACP wrapper for Anthropic's Claude",
    repository: "https://github.com/agentclientprotocol/claude-agent-acp",
    distribution: {
      npx: { package: "@agentclientprotocol/claude-agent-acp@0.94.0" },
    },
  },
  // npm @agentclientprotocol/codex-acp, version 1.8.0 (OpenMA pin; same package as the registry entry).
  {
    id: "codex-acp",
    name: "Codex CLI",
    version: "1.8.0",
    description: "ACP adapter for OpenAI's Codex CLI",
    repository: "https://github.com/agentclientprotocol/codex-acp",
    distribution: {
      npx: { package: "@agentclientprotocol/codex-acp@1.8.0" },
    },
  },
  // OpenMA pi ACP adapter (npm @openma/pi-acp), version 0.1.9 (peer-dependency Pi SDK selection).
  {
    id: "pi-acp",
    name: "pi (OpenMA ACP)",
    version: PI_ACP_ADAPTER_VERSION,
    description: "ACP adapter for the pi coding agent, built in-process on the pi SDK",
    repository: "https://github.com/openma-ai/pi-acp",
    distribution: {
      npx: { package: `@openma/pi-acp@${PI_ACP_ADAPTER_VERSION}` },
    },
  },
  // Legacy OpenMA pi ACP adapter (npm @openma/pi-acp), version 0.1.8 (bundles Pi in dependencies).
  {
    id: "pi-acp",
    name: "pi (OpenMA ACP)",
    version: "0.1.8",
    description: "ACP adapter for the pi coding agent, built in-process on the pi SDK",
    repository: "https://github.com/openma-ai/pi-acp",
    distribution: {
      npx: { package: "@openma/pi-acp@0.1.8" },
    },
  },
];

/** Where an Environment-setup ACP install leaves its launcher for `home`
 * (the sandbox user's HOME). Must match the install script's `$HOME` layout. */
export function acpInstalledLauncherPath(home: string, id: string, version: string): string {
  if (!home.startsWith("/") || /["'$`\\\s]/.test(home + id + version)) throw new Error("Invalid ACP launcher location");
  return `${home.replace(/\/+$/u, "")}/.oma/installed-agent/${id}/${version}/acp-launch.sh`;
}

/** Peer runtime package installed alongside a pinned ACP adapter (for example Pi for `@openma/pi-acp@0.1.9`). */
export interface PinnedAcpPeerPackage {
  /** Exact npm package name, e.g. `@earendil-works/pi-coding-agent`. */
  readonly name: string;
  /** Exact pinned semver version, e.g. `1.5.2`. */
  readonly version: string;
  /** Exact `name@version` npm specifier. */
  readonly package: string;
  /** Supported semver range enforced by the adapter (`>=1.3.0 <2`). */
  readonly supportedRange: string;
  /** Adapter bin executable inside `<installDir>/pkg/node_modules/.bin/<adapterBin>`. */
  readonly adapterBin: string;
  /** CLI flag passed to the adapter to bind this peer package directory exclusively. */
  readonly packageDirFlag: string;
  /** Environment variable exported alongside the CLI flag. */
  readonly packageDirEnv: string;
}

/** The npx distribution selected for a pinned registry agent. */
export interface PinnedAcpRegistryAgent {
  readonly id: string;
  /** Adapter version from the pinned catalog, e.g. `0.1.9`. */
  readonly version: string;
  /**
   * Canonical installed harness version used for the launcher directory,
   * Environment inventory (`OPENMA_ACP_HARNESSES`), Work authority, and native
   * state checkpoints. Equals `version` when there is no selectable peer
   * package, or `${version}+pi-${peer.version}` when a Pi version is bound.
   */
  readonly installVersion: string;
  readonly distribution: "npx";
  /** Exact `name@version` npm specifier for the adapter package. */
  readonly package: string;
  readonly args: readonly string[];
  /** Non-secret registry constants only; exported by the launcher. */
  readonly env: Readonly<Record<string, string>>;
  /** Minimum Node major; matches Harbor's nvm default and the package engine. */
  readonly nodeMajor: number;
  /** Selectable peer runtime package (present for `pi-acp@0.1.9`). */
  readonly peer?: PinnedAcpPeerPackage;
}

export interface ResolvePinnedAcpRegistryOptions {
  catalog?: readonly OfficialRegistryAgent[];
  /** Exact Pi SDK version (`@earendil-works/pi-coding-agent`) for `pi-acp@0.1.9`. */
  piVersion?: string;
}

/**
 * Validate an exact Pi SDK version against `@openma/pi-acp`'s supported range
 * (`>=1.3.0 <2`). Rejects ranges, tags, prereleases, and versions outside the
 * supported range loudly with no fallback.
 */
export function validatePiVersion(version: string): string {
  const trimmed = version.trim();
  const match = EXACT_SEMVER.exec(trimmed);
  if (!match) {
    throw new Error(
      `Pi version "${version}" must be an exact semver version (for example "${DEFAULT_PI_CODING_AGENT_VERSION}"); supported range: ${PI_CODING_AGENT_SUPPORTED_RANGE}`,
    );
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major !== 1 || minor < 3) {
    throw new Error(
      `Pi version "${trimmed}" is outside the supported range ${PI_CODING_AGENT_SUPPORTED_RANGE} for ${PI_CODING_AGENT_PACKAGE}`,
    );
  }
  return trimmed;
}

/** Format the canonical installed harness version for a `pi-acp` adapter + Pi SDK pair. */
export function formatPiInstalledHarnessVersion(adapterVersion: string, piVersion: string): string {
  return `${adapterVersion}+pi-${piVersion}`;
}

/** Parse a `pi-acp` installed harness version (`<adapter>+pi-<piVersion>`). */
export function parsePiInstalledHarnessVersion(
  version: string,
): { adapterVersion: string; piVersion: string } | null {
  const match = PI_INSTALLED_VERSION.exec(version);
  if (!match) return null;
  return { adapterVersion: match[1]!, piVersion: match[2]! };
}

/** Extract the Pi version that `@openma/pi-acp@0.1.9` reports on ACP `initialize`. */
export function extractReportedPiVersion(agentCapabilities: unknown): string | undefined {
  if (agentCapabilities === null || typeof agentCapabilities !== "object") return undefined;
  const meta = (agentCapabilities as { _meta?: unknown })._meta;
  if (meta === null || typeof meta !== "object") return undefined;
  const pi = (meta as { pi?: unknown }).pi;
  if (pi === null || typeof pi !== "object") return undefined;
  const piVersion = (pi as { piVersion?: unknown }).piVersion;
  return typeof piVersion === "string" && piVersion.length > 0 ? piVersion : undefined;
}

/** Expected Pi version encoded in a `pi-acp` installed harness identity, if any. */
export function expectedPiVersionForHarness(
  harness: { id: string; version: string } | undefined,
): string | undefined {
  if (!harness || harness.id !== "pi-acp") return undefined;
  return parsePiInstalledHarnessVersion(harness.version)?.piVersion;
}

/** `id@version` for every pinned entry, in catalog order. */
export function pinnedAcpRegistryRefs(
  catalog: readonly OfficialRegistryAgent[] = PINNED_ACP_REGISTRY_AGENTS,
): string[] {
  return catalog.map((entry) => `${entry.id}@${entry.version}`);
}

/**
 * Save-time check for `_oma.acp.agent.registry`: the same resolution the
 * sandbox install uses, returning a readable error (with the pinned
 * references) instead of throwing. `undefined` means the reference is valid.
 */
export function acpRegistryRefError(
  ref: string,
  catalog: readonly OfficialRegistryAgent[] = PINNED_ACP_REGISTRY_AGENTS,
): string | undefined {
  try {
    resolvePinnedAcpRegistryAgent(ref, { catalog });
    return undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `${reason}; pinned ACP registry agents: ${pinnedAcpRegistryRefs(catalog).join(", ")}`;
  }
}

/**
 * Save-time check for `_oma.acp.agent` (`registry` + optional `pi_version`):
 * shares the exact same resolution and Pi version validation as sandbox install.
 */
export function acpAgentConfigError(
  agent: { command?: string; registry?: string; pi_version?: string },
  catalog: readonly OfficialRegistryAgent[] = PINNED_ACP_REGISTRY_AGENTS,
): { path: "registry" | "pi_version"; message: string } | undefined {
  if (agent.registry === undefined) {
    if (agent.pi_version !== undefined) {
      return {
        path: "pi_version",
        message: "pi_version requires a pi-acp registry reference, not an explicit command",
      };
    }
    return undefined;
  }
  const registryError = acpRegistryRefError(agent.registry, catalog);
  if (registryError !== undefined) {
    return { path: "registry", message: registryError };
  }
  if (agent.pi_version !== undefined) {
    try {
      resolvePinnedAcpRegistryAgent(agent.registry, { catalog, piVersion: agent.pi_version });
    } catch (error) {
      return {
        path: "pi_version",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return undefined;
}

/** Canonical Work / inventory harness identity for an ACP registry agent configuration. */
export function resolvePinnedAcpHarnessIdentity(
  agent: { registry: string; pi_version?: string },
  catalog: readonly OfficialRegistryAgent[] = PINNED_ACP_REGISTRY_AGENTS,
): { id: string; version: string } {
  const pinned = resolvePinnedAcpRegistryAgent(agent.registry, {
    catalog,
    ...(agent.pi_version === undefined ? {} : { piVersion: agent.pi_version }),
  });
  return { id: pinned.id, version: pinned.installVersion };
}

/**
 * Validate an installed harness entry (`OPENMA_ACP_HARNESSES`) against the
 * pinned catalog and peer version constraints.
 */
export function resolveInstalledAcpHarnessPin(
  id: string,
  installVersion: string,
  catalog: readonly OfficialRegistryAgent[] = PINNED_ACP_REGISTRY_AGENTS,
): PinnedAcpRegistryAgent {
  const parsedPi = id === "pi-acp" ? parsePiInstalledHarnessVersion(installVersion) : null;
  const pinned = parsedPi
    ? resolvePinnedAcpRegistryAgent(`${id}@${parsedPi.adapterVersion}`, {
        catalog,
        piVersion: parsedPi.piVersion,
      })
    : resolvePinnedAcpRegistryAgent(`${id}@${installVersion}`, { catalog });
  if (pinned.id !== id || pinned.installVersion !== installVersion) {
    throw new Error(`Installed ACP harness ${id}@${installVersion} does not match pinned identity ${pinned.id}@${pinned.installVersion}`);
  }
  return pinned;
}

/** Parse `id@version` (optionally `acp:`-prefixed, as in Harbor). */
export function parseAcpRegistryRef(ref: string): { id: string; version: string } {
  const normalized = ref.trim().replace(/^acp:/, "");
  const at = normalized.lastIndexOf("@");
  const id = at > 0 ? normalized.slice(0, at) : normalized;
  const version = at > 0 ? normalized.slice(at + 1) : "";
  if (!id) throw new Error("ACP registry reference must include an agent id");
  if (!version || version === "latest" || !VERSION.test(version)) {
    throw new Error(
      `ACP registry reference "${ref}" must pin a version, for example "${id}@<version>"`,
    );
  }
  return { id, version };
}

export function resolvePinnedAcpRegistryAgent(
  ref: string,
  catalogOrOptions?: readonly OfficialRegistryAgent[] | ResolvePinnedAcpRegistryOptions,
): PinnedAcpRegistryAgent {
  const options = catalogOrOptions !== undefined && !Array.isArray(catalogOrOptions)
    ? (catalogOrOptions as ResolvePinnedAcpRegistryOptions)
    : undefined;
  const catalog: readonly OfficialRegistryAgent[] = Array.isArray(catalogOrOptions)
    ? catalogOrOptions
    : (options?.catalog ?? PINNED_ACP_REGISTRY_AGENTS);
  const requestedPiVersion = options?.piVersion;
  const { id, version } = parseAcpRegistryRef(ref);
  const candidates = catalog.filter((entry) => entry.id === id);
  if (candidates.length === 0) {
    throw new Error(`Unknown ACP registry agent "${id}"`);
  }
  const entry = candidates.find((candidate) => candidate.version === version);
  if (!entry) {
    const pinned = candidates.map((candidate) => `${id}@${candidate.version}`).join(", ");
    throw new Error(`ACP registry agent ${id}@${version} is not pinned; available: ${pinned}`);
  }
  const npx = entry.distribution.npx;
  if (!npx) {
    throw new Error(
      `ACP registry agent ${id}@${version} has no npx distribution; `
        + "only npx registry installs are supported in acp-sandbox",
    );
  }
  if (!npx.package.endsWith(`@${version}`)) {
    throw new Error(`ACP registry agent ${id}@${version} npx package is not pinned to ${version}`);
  }
  const env = { ...(npx.env ?? {}) };
  for (const key of Object.keys(env)) {
    if (!SHELL_ENV_KEY.test(key)) {
      throw new Error(`ACP registry agent ${id}@${version} env key "${key}" is not a shell name`);
    }
    if (PROVIDER_SECRET_ENV_KEYS.has(key)) {
      throw new Error(`ACP registry agent ${id}@${version} must not set provider secret ${key}`);
    }
  }
  const supportsPeerPi = id === "pi-acp" && version === PI_ACP_ADAPTER_VERSION;
  if (requestedPiVersion !== undefined && !supportsPeerPi) {
    if (id === "pi-acp") {
      throw new Error(
        `ACP registry agent ${id}@${version} bundles Pi and does not support selecting pi_version; use pi-acp@${PI_ACP_ADAPTER_VERSION}`,
      );
    }
    throw new Error(`pi_version is only supported for pi-acp registry agents, not "${id}"`);
  }
  let peer: PinnedAcpPeerPackage | undefined;
  let installVersion = version;
  if (supportsPeerPi) {
    const piVersion = validatePiVersion(requestedPiVersion ?? DEFAULT_PI_CODING_AGENT_VERSION);
    peer = {
      name: PI_CODING_AGENT_PACKAGE,
      version: piVersion,
      package: `${PI_CODING_AGENT_PACKAGE}@${piVersion}`,
      supportedRange: PI_CODING_AGENT_SUPPORTED_RANGE,
      adapterBin: "openma-pi-acp",
      packageDirFlag: "--pi-package-dir",
      packageDirEnv: "PI_ACP_PI_PACKAGE_DIR",
    };
    installVersion = formatPiInstalledHarnessVersion(version, piVersion);
  }
  return {
    id,
    version,
    installVersion,
    distribution: "npx",
    package: npx.package,
    args: [...(npx.args ?? [])],
    env,
    nodeMajor: 22,
    ...(peer === undefined ? {} : { peer }),
  };
}

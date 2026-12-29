import { Context, Effect, Layer } from "effect";

export type BondPluginKind =
  | "channel"
  | "environment"
  | "mcp"
  | "code_mode"
  | "server_tool"
  | "harbor_eval";

export interface BondNavContribution {
  readonly id: string;
  readonly label: string;
  readonly route: string;
}

export interface BondSessionPanelContribution {
  readonly id: string;
  readonly title: string;
}

export interface BondPluginDescriptor {
  readonly id: string;
  readonly kind: BondPluginKind;
  readonly displayName: string;
  readonly navItems: ReadonlyArray<BondNavContribution>;
  readonly sessionPanels: ReadonlyArray<BondSessionPanelContribution>;
}

export interface BondPluginRegistryApi {
  readonly list: Effect.Effect<ReadonlyArray<BondPluginDescriptor>>;
  readonly listByKind: (kind: BondPluginKind) => Effect.Effect<ReadonlyArray<BondPluginDescriptor>>;
  readonly findById: (id: string) => Effect.Effect<BondPluginDescriptor | undefined>;
}

/**
 * First-class BondPlugin extension registry for Console v2.
 * OpenMatter (channels), Environment Bonds (sandboxes/workers), and Server Tools
 * plug in cleanly without polluting core console views or bundles.
 */
export class BondPluginRegistry extends Context.Tag("@openma/console-engine/BondPluginRegistry")<
  BondPluginRegistry,
  BondPluginRegistryApi
>() {}

export const makeBondPluginRegistryLayer = (
  plugins: ReadonlyArray<BondPluginDescriptor>,
): Layer.Layer<BondPluginRegistry> => {
  const seen = new Set<string>();
  const unique: BondPluginDescriptor[] = [];
  for (const p of plugins) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      unique.push(p);
    }
  }
  return Layer.succeed(BondPluginRegistry, {
    list: Effect.succeed(unique),
    listByKind: (kind) => Effect.succeed(unique.filter((p) => p.kind === kind)),
    findById: (id) => Effect.succeed(unique.find((p) => p.id === id)),
  });
};

export const OpenMatterBondPluginDescriptor: BondPluginDescriptor = {
  id: "bond-openmatter",
  kind: "channel",
  displayName: "OpenMatter Channels",
  navItems: [{ id: "matter-channels", label: "Channels (Matter)", route: "/bonds/matter" }],
  sessionPanels: [{ id: "matter-thread-link", title: "Channel Thread Binding" }],
};

export const EnvironmentBondPluginDescriptor: BondPluginDescriptor = {
  id: "bond-environment",
  kind: "environment",
  displayName: "Environment Bonds",
  navItems: [{ id: "env-instances", label: "Environments", route: "/bonds/environments" }],
  sessionPanels: [{ id: "env-lease-status", title: "Environment Lease & FUSE" }],
};

export const McpBondPluginDescriptor: BondPluginDescriptor = {
  id: "bond-mcp",
  kind: "mcp",
  displayName: "MCP Bonds",
  navItems: [{ id: "mcp-servers", label: "MCP Discovery", route: "/bonds/mcp" }],
  sessionPanels: [{ id: "mcp-prefix-freeze", title: "MCP Discovery & Prefix Freeze" }],
};

export const CodeModeBondPluginDescriptor: BondPluginDescriptor = {
  id: "bond-code-mode",
  kind: "code_mode",
  displayName: "Durable Code Mode",
  navItems: [{ id: "code-mode-runs", label: "Code Mode (Durable)", route: "/bonds/code-mode" }],
  sessionPanels: [{ id: "code-mode-replay", title: "Durable Code-Mode Replay" }],
};

export const ServerToolBondPluginDescriptor: BondPluginDescriptor = {
  id: "bond-server-tool",
  kind: "server_tool",
  displayName: "Server Tools (SSRF Shield)",
  navItems: [{ id: "server-tools", label: "Server Tools", route: "/bonds/server-tools" }],
  sessionPanels: [{ id: "server-tool-policy", title: "Server Tool SSRF & Allowlist" }],
};

export const HarborEvalsBondPluginDescriptor: BondPluginDescriptor = {
  id: "bond-harbor-evals",
  kind: "harbor_eval",
  displayName: "Harbor Evals",
  navItems: [{ id: "harbor-evals", label: "Harbor Evals", route: "/bonds/harbor" }],
  sessionPanels: [{ id: "harbor-eval-status", title: "Harbor Benchmark Trial" }],
};

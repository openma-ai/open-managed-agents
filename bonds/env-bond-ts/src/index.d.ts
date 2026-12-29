export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export interface SandboxCapabilities {
  readonly sandboxNativeBake?: boolean;
  readonly buildkit?: boolean;
  readonly nativeSnapshot?: boolean;
}

export interface LayerBuildResult {
  readonly artifactRef: string;
  readonly backend: "sandbox_native" | "build_kit" | "snapshot" | "direct_live";
  readonly secretsScrubbed: boolean;
}

/**
 * Unified Sandbox Adapter contract bridging cloud & microVM sandboxes
 * (E2B, Daytona, Mabox, Modal, OpenSandbox, Cloudflare Sandbox, Vercel Sandbox)
 * into OpenMA's ILVM-verified Environment Bond protocol.
 */
export interface SandboxAdapter {
  readonly providerName: string;
  readonly capabilities?: SandboxCapabilities;
  readonly sandboxNativeAvailable?: boolean;
  readonly buildkitAvailable?: boolean;
  bakeNativeLayer?(opts: {
    layer: Record<string, unknown>;
    plan?: Record<string, unknown>;
    dockerfile?: string;
    parentArtifactRef?: string | null;
    backend?: string;
  }): Promise<LayerBuildResult>;
  buildLayer?(opts: {
    layer: Record<string, unknown>;
    plan?: Record<string, unknown>;
    dockerfile?: string;
    parentArtifactRef?: string | null;
    backend?: string;
  }): Promise<LayerBuildResult>;
  createInstance(opts: {
    instanceId: string;
    templateId: string;
    workspaceId: string;
    sessionId: string;
    mountMemoryStores: ReadonlyArray<string>;
    resolvedArtifactRef?: string | null;
  }): Promise<{ metadata?: Record<string, unknown> }>;
  execCommand(instanceId: string, command: string, timeoutMs: number): Promise<SandboxExecResult>;
  readFile(instanceId: string, path: string): Promise<string>;
  writeFile(instanceId: string, path: string, contentUtf8: string): Promise<{ bytesWritten: number }>;
  snapshot(instanceId: string): Promise<{ snapshotId: string }>;
  hydrate?(instanceId: string): Promise<{ hydrated: boolean }>;
  destroy(instanceId: string): Promise<void>;
}

/** Alias preserved for existing consumers. */
export type SandboxAdapterPort = SandboxAdapter;

export type EnvironmentBondRequest =
  | {
      op: "resolve_layer_stack";
      workspace_id: string;
      strategy?: "sandbox_native_first" | "build_kit_first" | "snapshot_first" | "direct_live_setup";
      sandbox_native_available?: boolean;
      buildkit_available?: boolean;
      plan: Record<string, unknown>;
    }
  | {
      op: "provision";
      template_id: string;
      workspace_id: string;
      session_id: string;
      mount_memory_stores: string[];
      prep_strategy?: "sandbox_native_first" | "build_kit_first" | "snapshot_first" | "direct_live_setup";
      layer_plan?: Record<string, unknown>;
      resolved_artifact_ref?: string;
    }
  | {
      op: "claim_lease";
      instance_id: string;
      expected_epoch: number;
      owner_id: string;
      ttl_ms: number;
    }
  | {
      op: "renew_lease";
      instance_id: string;
      lease_epoch: number;
      owner_id: string;
      ttl_ms: number;
    }
  | {
      op: "release_lease";
      instance_id: string;
      lease_epoch: number;
      owner_id: string;
    }
  | {
      op: "exec_command";
      instance_id: string;
      lease_epoch: number;
      command: string;
      timeout_ms: number;
    }
  | {
      op: "read_file";
      instance_id: string;
      lease_epoch: number;
      path: string;
    }
  | {
      op: "write_file";
      instance_id: string;
      lease_epoch: number;
      path: string;
      content_base64: string;
    }
  | {
      op: "snapshot";
      instance_id: string;
      lease_epoch: number;
    }
  | {
      op: "hibernate";
      instance_id: string;
    }
  | {
      op: "hydrate";
      instance_id: string;
    }
  | {
      op: "reconcile_probe";
      instance_id: string;
    }
  | {
      op: "tombstone";
      instance_id: string;
    };

export type EnvironmentBondResponse =
  | { status: "ok"; instance_id: string; epoch: number; payload: unknown }
  | { status: "rejected"; code: string; message: string }
  | { status: "ambiguous"; reason: string };

export class InMemorySandboxAdapter implements SandboxAdapter {
  readonly providerName: string;
  readonly capabilities: SandboxCapabilities;
  constructor(
    providerName?: string,
    opts?: { buildkitAvailable?: boolean; sandboxNativeAvailable?: boolean },
  );
  bakeNativeLayer(opts: {
    layer: Record<string, unknown>;
    parentArtifactRef?: string | null;
  }): Promise<LayerBuildResult>;
  buildLayer(opts: {
    layer: Record<string, unknown>;
    parentArtifactRef?: string | null;
    backend?: string;
  }): Promise<LayerBuildResult>;
  createInstance(opts: {
    instanceId: string;
    templateId: string;
    workspaceId: string;
    sessionId: string;
    mountMemoryStores: ReadonlyArray<string>;
    resolvedArtifactRef?: string | null;
  }): Promise<{ metadata?: Record<string, unknown> }>;
  execCommand(instanceId: string, command: string, timeoutMs: number): Promise<SandboxExecResult>;
  readFile(instanceId: string, path: string): Promise<string>;
  writeFile(instanceId: string, path: string, contentUtf8: string): Promise<{ bytesWritten: number }>;
  snapshot(instanceId: string): Promise<{ snapshotId: string }>;
  hydrate(instanceId: string): Promise<{ hydrated: boolean }>;
  destroy(instanceId: string): Promise<void>;
}

export class E2BSandboxAdapter implements SandboxAdapter {
  readonly providerName: string;
  readonly capabilities: SandboxCapabilities;
  constructor(opts: {
    sdk: Record<string, unknown>;
    apiKey?: string;
    defaultTemplate?: string;
    cpuCount?: number;
    memoryMB?: number;
  });
  bakeNativeLayer(opts: Record<string, unknown>): Promise<LayerBuildResult>;
  buildLayer(opts: Record<string, unknown>): Promise<LayerBuildResult>;
  createInstance(opts: Record<string, unknown>): Promise<{ metadata?: Record<string, unknown> }>;
  execCommand(instanceId: string, command: string, timeoutMs: number): Promise<SandboxExecResult>;
  readFile(instanceId: string, path: string): Promise<string>;
  writeFile(instanceId: string, path: string, contentUtf8: string): Promise<{ bytesWritten: number }>;
  snapshot(instanceId: string): Promise<{ snapshotId: string }>;
  destroy(instanceId: string): Promise<void>;
}

export class DaytonaSandboxAdapter implements SandboxAdapter {
  readonly providerName: string;
  readonly capabilities: SandboxCapabilities;
  constructor(opts: { client: Record<string, unknown>; Image?: Record<string, unknown> });
  bakeNativeLayer(opts: Record<string, unknown>): Promise<LayerBuildResult>;
  buildLayer(opts: Record<string, unknown>): Promise<LayerBuildResult>;
  createInstance(opts: Record<string, unknown>): Promise<{ metadata?: Record<string, unknown> }>;
  execCommand(instanceId: string, command: string, timeoutMs: number): Promise<SandboxExecResult>;
  readFile(instanceId: string, path: string): Promise<string>;
  writeFile(instanceId: string, path: string, contentUtf8: string): Promise<{ bytesWritten: number }>;
  snapshot(instanceId: string): Promise<{ snapshotId: string }>;
  destroy(instanceId: string): Promise<void>;
}

export class MaboxSandboxAdapter implements SandboxAdapter {
  readonly providerName: string;
  readonly capabilities: SandboxCapabilities;
  constructor(opts: { client: Record<string, unknown>; tenant?: string; defaultImage?: string });
  buildLayer(opts: Record<string, unknown>): Promise<LayerBuildResult>;
  createInstance(opts: Record<string, unknown>): Promise<{ metadata?: Record<string, unknown> }>;
  execCommand(instanceId: string, command: string, timeoutMs: number): Promise<SandboxExecResult>;
  readFile(instanceId: string, path: string): Promise<string>;
  writeFile(instanceId: string, path: string, contentUtf8: string): Promise<{ bytesWritten: number }>;
  snapshot(instanceId: string): Promise<{ snapshotId: string }>;
  destroy(instanceId: string): Promise<void>;
}

export class GenericSandboxAdapter implements SandboxAdapter {
  readonly providerName: string;
  readonly capabilities: SandboxCapabilities;
  constructor(impl: SandboxAdapter);
  bakeNativeLayer(opts: Record<string, unknown>): Promise<LayerBuildResult>;
  buildLayer(opts: Record<string, unknown>): Promise<LayerBuildResult>;
  createInstance(opts: Record<string, unknown>): Promise<{ metadata?: Record<string, unknown> }>;
  execCommand(instanceId: string, command: string, timeoutMs: number): Promise<SandboxExecResult>;
  readFile(instanceId: string, path: string): Promise<string>;
  writeFile(instanceId: string, path: string, contentUtf8: string): Promise<{ bytesWritten: number }>;
  snapshot(instanceId: string): Promise<{ snapshotId: string }>;
  hydrate(instanceId: string): Promise<{ hydrated: boolean }>;
  destroy(instanceId: string): Promise<void>;
}

export function renderDockerfileFromPlan(plan: Record<string, unknown>): string;

export class EnvironmentBondBridge {
  constructor(adapter: SandboxAdapter, opts?: { nowMs?: () => number });
  handleOp(req: EnvironmentBondRequest): Promise<EnvironmentBondResponse>;
  fetch(request: Request): Promise<Response>;
}

export function startNodeEnvBondServer(opts?: {
  adapter?: SandboxAdapter;
  nowMs?: () => number;
  host?: string;
  port?: number;
}): Promise<{ url: string; bridge: EnvironmentBondBridge; close: () => Promise<void> }>;

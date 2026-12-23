export interface SandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

/**
 * Narrow v1/v2 Cloud Sandbox SDK bridge interface.
 * Existing TS cloud sandbox SDKs (E2B, Modal, Daytona, Cloudflare Sandbox, OpenSandbox, Sprites)
 * implement these 5 methods behind the language-agnostic Environment Bond HTTP/UDS/Service-Binding protocol.
 */
export interface SandboxAdapterPort {
  readonly providerName: string;
  createInstance(opts: {
    instanceId: string;
    templateId: string;
    workspaceId: string;
    sessionId: string;
    mountMemoryStores: ReadonlyArray<string>;
  }): Promise<{ metadata?: Record<string, unknown> }>;
  execCommand(instanceId: string, command: string, timeoutMs: number): Promise<SandboxExecResult>;
  readFile(instanceId: string, path: string): Promise<string>;
  writeFile(instanceId: string, path: string, contentUtf8: string): Promise<{ bytesWritten: number }>;
  snapshot(instanceId: string): Promise<{ snapshotId: string }>;
  destroy(instanceId: string): Promise<void>;
}

export type EnvironmentBondRequest =
  | {
      op: "provision";
      template_id: string;
      workspace_id: string;
      session_id: string;
      mount_memory_stores: string[];
    }
  | {
      op: "claim_lease";
      instance_id: string;
      expected_epoch: number;
      owner_id: string;
      ttl_ms: number;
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
      op: "tombstone";
      instance_id: string;
    };

export type EnvironmentBondResponse =
  | { status: "ok"; instance_id: string; epoch: number; payload: unknown }
  | { status: "rejected"; code: string; message: string }
  | { status: "ambiguous"; reason: string };

export class InMemorySandboxAdapter implements SandboxAdapterPort {
  readonly providerName: string;
  constructor(providerName?: string);
  createInstance(opts: {
    instanceId: string;
    templateId: string;
    workspaceId: string;
    sessionId: string;
    mountMemoryStores: ReadonlyArray<string>;
  }): Promise<{ metadata?: Record<string, unknown> }>;
  execCommand(instanceId: string, command: string, timeoutMs: number): Promise<SandboxExecResult>;
  readFile(instanceId: string, path: string): Promise<string>;
  writeFile(instanceId: string, path: string, contentUtf8: string): Promise<{ bytesWritten: number }>;
  snapshot(instanceId: string): Promise<{ snapshotId: string }>;
  destroy(instanceId: string): Promise<void>;
}

export class EnvironmentBondBridge {
  constructor(adapter: SandboxAdapterPort);
  handleOp(req: EnvironmentBondRequest): Promise<EnvironmentBondResponse>;
  fetch(request: Request): Promise<Response>;
}

export function startNodeEnvBondServer(opts?: {
  adapter?: SandboxAdapterPort;
  host?: string;
  port?: number;
}): Promise<{ url: string; close: () => Promise<void> }>;

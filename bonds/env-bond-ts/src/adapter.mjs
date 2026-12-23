/**
 * Built-in zero-dep InMemory SandboxAdapterPort implementing the exact v1/v2 TS
 * cloud sandbox bridge contract (reference oracle & local sidecar test provider).
 *
 * Real cloud SDKs (E2B / Modal / Daytona / Cloudflare Sandbox / OpenSandbox) plug into
 * `EnvironmentBondBridge` by implementing the exact same 6 async methods.
 */
export class InMemorySandboxAdapter {
  constructor(providerName = "memory-ts-bridge") {
    this.providerName = providerName;
    /** @type {Map<string, { files: Map<string, string>, meta: Record<string, unknown>, snapshots: number }>} */
    this.instances = new Map();
  }

  async createInstance({ instanceId, templateId, workspaceId, sessionId, mountMemoryStores }) {
    this.instances.set(instanceId, {
      files: new Map(),
      meta: {
        provider: this.providerName,
        templateId,
        workspaceId,
        sessionId,
        mountMemoryStores: [...mountMemoryStores],
      },
      snapshots: 0,
    });
    return { metadata: this.instances.get(instanceId).meta };
  }

  #normalizePath(rawPath) {
    if (!rawPath || rawPath.startsWith("/") || rawPath.split("/").includes("..")) {
      throw new Error(`path escape forbidden: ${rawPath}`);
    }
    return rawPath.replace(/^\.\//, "");
  }

  async writeFile(instanceId, rawPath, contentUtf8) {
    const inst = this.instances.get(instanceId);
    if (!inst) throw new Error(`unknown instance ${instanceId}`);
    const p = this.#normalizePath(rawPath);
    inst.files.set(p, contentUtf8);
    return { bytesWritten: Buffer.byteLength(contentUtf8, "utf8") };
  }

  async readFile(instanceId, rawPath) {
    const inst = this.instances.get(instanceId);
    if (!inst) throw new Error(`unknown instance ${instanceId}`);
    const p = this.#normalizePath(rawPath);
    if (!inst.files.has(p)) {
      throw new Error(`file not found: ${p}`);
    }
    return inst.files.get(p);
  }

  async execCommand(instanceId, command, timeoutMs) {
    const inst = this.instances.get(instanceId);
    if (!inst) throw new Error(`unknown instance ${instanceId}`);
    const trimmed = String(command ?? "").trim();
    if (trimmed === "__timeout__") {
      return { exitCode: -1, stdout: "", stderr: `timed out after ${timeoutMs}ms`, timedOut: true };
    }
    if (trimmed === "ls" || trimmed === "ls -la" || trimmed.startsWith("ls ")) {
      const files = [...inst.files.keys()].sort();
      return { exitCode: 0, stdout: files.join("\n"), stderr: "" };
    }
    if (trimmed.startsWith("echo ")) {
      return { exitCode: 0, stdout: trimmed.slice(5) + "\n", stderr: "" };
    }
    if (trimmed.startsWith("cat ")) {
      const target = this.#normalizePath(trimmed.slice(4).trim());
      if (!inst.files.has(target)) {
        return { exitCode: 1, stdout: "", stderr: `cat: ${target}: No such file` };
      }
      return { exitCode: 0, stdout: inst.files.get(target), stderr: "" };
    }
    return {
      exitCode: 0,
      stdout: `[${this.providerName}] executed: ${trimmed}\n`,
      stderr: "",
    };
  }

  async snapshot(instanceId) {
    const inst = this.instances.get(instanceId);
    if (!inst) throw new Error(`unknown instance ${instanceId}`);
    inst.snapshots += 1;
    return { snapshotId: `snap_${instanceId}_${inst.snapshots}` };
  }

  async destroy(instanceId) {
    this.instances.delete(instanceId);
  }
}

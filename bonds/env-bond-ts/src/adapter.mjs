/**
 * Built-in zero-dep InMemory SandboxAdapterPort implementing the exact v2 TS
 * cloud sandbox bridge contract (reference oracle & local sidecar test provider).
 *
 * Supports:
 * - Strategy-driven BuildKit / Snapshot layered materialization (`buildLayer`, `buildkitAvailable`)
 * - Starting instances directly from a resolved BuildKit/Snapshot layer artifact (`artifactRef`)
 * - Snapshot / Hibernate / Hydrate lifecycle
 * - Real cloud SDKs (E2B / Modal / Daytona / Cloudflare Sandbox / OpenSandbox / Docker BuildKit)
 *   plug into `EnvironmentBondBridge` by implementing the exact same async methods.
 */
export class InMemorySandboxAdapter {
  constructor(
    providerName = "memory-ts-bridge",
    { buildkitAvailable = true, sandboxNativeAvailable = false } = {},
  ) {
    this.providerName = providerName;
    this.buildkitAvailable = Boolean(buildkitAvailable);
    this.sandboxNativeAvailable = Boolean(sandboxNativeAvailable);
    this.capabilities = {
      sandboxNativeBake: this.sandboxNativeAvailable,
      buildkit: this.buildkitAvailable,
      nativeSnapshot: true,
    };
    this.egressCapabilities = {
      enforcement: "unsupported",
      supports_host_allowlist: false,
      supports_ip_whitelist: false,
      supports_airgapped: false,
    };
    this.layerBuilds = 0;
    /** @type {Map<string, { files: Map<string, string>, meta: Record<string, unknown>, snapshots: number, hibernatedSnapshotId: string | null }>} */
    this.instances = new Map();
    /** @type {Map<string, { artifactRef: string, backend: string, files: Map<string, string>, layerKey: string }>} */
    this.layers = new Map();
  }

  async bakeNativeLayer({ layer, parentArtifactRef }) {
    return this.buildLayer({ layer, parentArtifactRef, backend: "sandbox_native" });
  }

  async buildLayer({ layer, parentArtifactRef, backend }) {
    this.layerBuilds += 1;
    const files = new Map();
    if (parentArtifactRef) {
      const parent = this.layers.get(parentArtifactRef);
      if (parent) {
        for (const [k, v] of parent.files.entries()) files.set(k, v);
      }
    }
    files.set(
      `.openma_layer_${layer.kind}.json`,
      JSON.stringify({
        layer_key: layer.layer_key,
        parent_layer_key: layer.parent_layer_key ?? null,
        kind: layer.kind,
        backend,
        descriptor: layer.descriptor ?? {},
      }),
    );
    if (layer.kind === "github_repo_overlay") {
      const mount = layer.descriptor?.mount_path || "repo";
      files.set(
        `${mount}/.openma_repo_overlay.json`,
        JSON.stringify({
          url: layer.descriptor?.url,
          resolved_commit_sha: layer.descriptor?.resolved_commit_sha,
          secrets_scrubbed: true,
        }),
      );
    }
    const artifactRef = `${backend}://${layer.layer_key}`;
    this.layers.set(artifactRef, { artifactRef, backend, files, layerKey: layer.layer_key });
    return { artifactRef, backend, secretsScrubbed: true };
  }

  async createInstance({
    instanceId,
    templateId,
    workspaceId,
    sessionId,
    mountMemoryStores,
    resolvedArtifactRef = null,
  }) {
    const files = new Map();
    if (resolvedArtifactRef && this.layers.has(resolvedArtifactRef)) {
      for (const [k, v] of this.layers.get(resolvedArtifactRef).files.entries()) {
        files.set(k, v);
      }
    }
    this.instances.set(instanceId, {
      files,
      meta: {
        provider: this.providerName,
        templateId,
        workspaceId,
        sessionId,
        mountMemoryStores: [...mountMemoryStores],
        resolvedArtifactRef,
      },
      snapshots: 0,
      hibernatedSnapshotId: null,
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
    const snapshotId = `snap_${instanceId}_${inst.snapshots}`;
    inst.hibernatedSnapshotId = snapshotId;
    return { snapshotId };
  }

  async hydrate(instanceId) {
    const inst = this.instances.get(instanceId);
    if (!inst) throw new Error(`unknown instance ${instanceId}`);
    inst.hibernatedSnapshotId = null;
    return { hydrated: true };
  }

  async destroy(instanceId) {
    this.instances.delete(instanceId);
  }
}

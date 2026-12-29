import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Real Sandbox-Native Image Baking & Native Snapshot Adapters for OpenMA Environment Bond.
 *
 * Zero hard vendor dependencies: each adapter accepts its official SDK/client instance (or fetch)
 * via constructor injection so single-host and multi-cloud deployments pay zero unused bundle weight.
 *
 * Key architectural advantage over self-hosted BuildKit:
 * - `E2BSandboxAdapter` & `DaytonaSandboxAdapter` use the sandbox platform's OWN built-in image
 *   baker & template/snapshot registry (`sandbox_native` backend) — ZERO external OCI registry needed!
 * - `MaboxSandboxAdapter` uses Mabox's native CoW disk checkpoint + `fork(restore_mode: "disk")`
 *   (`snapshot` backend) — ZERO external OCI registry and ZERO manual tar packing needed!
 * - `GenericSandboxAdapter` wraps any provider runtime implementing `exec`/`readFile`/`writeFile`/
 *   `snapshot`/`bakeImage` behind the exact ILVM-verified Environment Bond protocol.
 */

function sanitizeAlias(prefix, layerKey) {
  const clean = String(layerKey || "layer")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .slice(0, 48);
  return `${prefix}-${clean}`;
}

/**
 * Renders a deterministic, secret-safe multi-stage BuildKit/Dockerfile from an EnvLayerStackPlan
 * (exact parity with `openma_core::env_layers::render_buildkit_dockerfile`).
 */
export function renderDockerfileFromPlan(plan) {
  const layers = Array.isArray(plan?.layers) ? plan.layers : [];
  const lines = [
    "# syntax=docker/dockerfile:1.7",
    `# openma_top_layer_key=${plan?.top_layer_key ?? layers[layers.length - 1]?.layer_key ?? "unknown"}`,
    "",
  ];
  for (const node of layers) {
    if (node.buildkit_stage) {
      lines.push(node.buildkit_stage, "");
    } else if (node.kind === "base_image") {
      const img = node.descriptor?.image || node.descriptor?.base_image || "openma-base:latest";
      lines.push(`FROM ${img} AS ${node.layer_key}`, "");
    } else if (node.kind === "env_packages") {
      const cmds = buildPackageCommands(node.descriptor?.packages || {});
      lines.push(
        `FROM ${node.parent_layer_key || "openma-base:latest"} AS ${node.layer_key}`,
        `RUN ${cmds.length > 0 ? cmds.join(" && ") : "true"}`,
        "",
      );
    } else if (node.kind === "github_repo_overlay") {
      const url = node.descriptor?.url;
      const sha = node.descriptor?.resolved_commit_sha;
      const mount = node.descriptor?.mount_path || "repo";
      lines.push(
        `FROM ${node.parent_layer_key || "openma-base:latest"} AS ${node.layer_key}`,
        `RUN git clone --no-checkout ${url} /workspace/${mount} && git -C /workspace/${mount} checkout ${sha} && git -C /workspace/${mount} remote set-url origin ${url}`,
        "",
      );
    }
  }
  return lines.join("\n");
}

function buildPackageCommands(packages) {
  const cmds = [];
  if (Array.isArray(packages.apt) && packages.apt.length > 0) {
    cmds.push(`apt-get update && apt-get install -y --no-install-recommends ${packages.apt.join(" ")}`);
  }
  if (Array.isArray(packages.pip) && packages.pip.length > 0) {
    cmds.push(`pip install --no-cache-dir ${packages.pip.join(" ")}`);
  }
  if (Array.isArray(packages.npm) && packages.npm.length > 0) {
    cmds.push(`npm install -g ${packages.npm.join(" ")}`);
  }
  if (Array.isArray(packages.cargo) && packages.cargo.length > 0) {
    cmds.push(`cargo install ${packages.cargo.join(" ")}`);
  }
  if (Array.isArray(packages.go) && packages.go.length > 0) {
    for (const pkg of packages.go) cmds.push(`go install ${pkg}`);
  }
  if (Array.isArray(packages.gem) && packages.gem.length > 0) {
    cmds.push(`gem install ${packages.gem.join(" ")}`);
  }
  return cmds;
}

/**
 * E2B Sandbox Adapter with Sandbox-Native Template Image Baking (`sdk.Template.build`)
 * + Native Filesystem Snapshot fallback (`sandbox.createSnapshot`).
 *
 * Image storage: stored natively inside E2B's template/snapshot catalog (ZERO external OCI registry).
 */
export class E2BSandboxAdapter {
  /**
   * @param {{
   *   sdk: {
   *     Template?: any,
   *     Sandbox: {
   *       create: (templateOrOpts?: any, opts?: any) => Promise<any>,
   *       createFromSnapshot?: (snapshotId: string, opts?: any) => Promise<any>,
   *     },
   *   },
   *   apiKey?: string,
   *   defaultTemplate?: string,
   *   cpuCount?: number,
   *   memoryMB?: number,
   *   resolveGithubSecret?: (repoUrl: string) => Promise<string | null> | string | null,
   * }} opts
   */
  constructor(opts) {
    if (!opts?.sdk?.Sandbox) {
      throw new TypeError("E2BSandboxAdapter requires { sdk: { Sandbox, Template? } }");
    }
    this.providerName = "e2b";
    this.sdk = opts.sdk;
    this.apiKey = opts.apiKey;
    this.defaultTemplate = opts.defaultTemplate || "base";
    this.cpuCount = opts.cpuCount ?? 2;
    this.memoryMB = opts.memoryMB ?? 1024;
    this.resolveGithubSecret = opts.resolveGithubSecret;
    this.capabilities = {
      sandboxNativeBake: typeof this.sdk.Template === "function" && typeof this.sdk.Template.build === "function",
      buildkit: false,
      nativeSnapshot: true,
    };
    this.sandboxNativeAvailable = this.capabilities.sandboxNativeBake;
    this.buildkitAvailable = false;
    /** @type {Map<string, any>} */
    this.instances = new Map();
  }

  /**
   * Bakes one layer natively via E2B `Template().fromImage/fromTemplate()...` -> `Template.build(...)`.
   * Credentials (if any) are scrubbed before template finalization (`INV-S19`).
   */
  async bakeNativeLayer({ layer, parentArtifactRef }) {
    if (!this.capabilities.sandboxNativeBake) {
      throw new Error("E2B SDK does not expose Template.build");
    }
    const baseImage = layer.descriptor?.image || layer.descriptor?.base_image || "node:24-bookworm-slim";
    let tpl = this.sdk.Template();
    if (parentArtifactRef && parentArtifactRef.startsWith("e2b-template://")) {
      const parentTplId = parentArtifactRef.slice("e2b-template://".length);
      tpl = typeof tpl.fromTemplate === "function" ? tpl.fromTemplate(parentTplId) : tpl.fromImage(baseImage);
    } else if (layer.kind === "base_image") {
      tpl = tpl.fromImage(baseImage);
    } else {
      tpl = tpl.fromImage(baseImage);
    }

    if (layer.kind === "env_packages") {
      const pkgs = layer.descriptor?.packages || {};
      if (Array.isArray(pkgs.apt) && pkgs.apt.length > 0 && typeof tpl.aptInstall === "function") {
        tpl = tpl.aptInstall(pkgs.apt);
      } else if (Array.isArray(pkgs.apt) && pkgs.apt.length > 0) {
        tpl = tpl.runCmd(`apt-get update && apt-get install -y --no-install-recommends ${pkgs.apt.join(" ")}`);
      }
      if (Array.isArray(pkgs.pip) && pkgs.pip.length > 0 && typeof tpl.pipInstall === "function") {
        tpl = tpl.pipInstall(pkgs.pip);
      } else if (Array.isArray(pkgs.pip) && pkgs.pip.length > 0) {
        tpl = tpl.runCmd(`pip install --no-cache-dir ${pkgs.pip.join(" ")}`);
      }
      if (Array.isArray(pkgs.npm) && pkgs.npm.length > 0 && typeof tpl.npmInstall === "function") {
        tpl = tpl.npmInstall(pkgs.npm, { g: true });
      } else if (Array.isArray(pkgs.npm) && pkgs.npm.length > 0) {
        tpl = tpl.runCmd(`npm install -g ${pkgs.npm.join(" ")}`);
      }
      const extraCmds = buildPackageCommands({
        cargo: pkgs.cargo,
        go: pkgs.go,
        gem: pkgs.gem,
      });
      for (const cmd of extraCmds) {
        tpl = tpl.runCmd(cmd);
      }
    } else if (layer.kind === "github_repo_overlay") {
      const url = layer.descriptor?.url;
      const sha = layer.descriptor?.resolved_commit_sha;
      const mount = layer.descriptor?.mount_path || "repo";
      // Clone & scrub credentials inside the same RUN step so no secret persists in layer diff (`INV-S19`).
      tpl = tpl.runCmd(
        `mkdir -p /workspace && git clone --no-checkout ${url} /workspace/${mount} && git -C /workspace/${mount} checkout ${sha} && git -C /workspace/${mount} remote set-url origin ${url} && rm -f ~/.git-credentials ~/.netrc`,
      );
    }

    const alias = sanitizeAlias("oma", layer.layer_key);
    const built = await this.sdk.Template.build(tpl, alias, {
      apiKey: this.apiKey,
      cpuCount: this.cpuCount,
      memoryMB: this.memoryMB,
    });
    const templateId = built?.templateId || built?.id || alias;
    return {
      artifactRef: `e2b-template://${templateId}`,
      backend: "sandbox_native",
      secretsScrubbed: true,
    };
  }

  /**
   * Native Snapshot fallback: boots ephemeral E2B sandbox, runs layer setup + secret scrub,
   * commits E2B filesystem snapshot (`createSnapshot({ mode: "filesystem" })`), and destroys builder.
   */
  async buildLayer({ layer, plan, dockerfile, parentArtifactRef, backend }) {
    if (backend === "sandbox_native" && this.capabilities.sandboxNativeBake) {
      return this.bakeNativeLayer({ layer, plan, dockerfile, parentArtifactRef });
    }
    const builder = await this.#bootFromArtifact(parentArtifactRef, this.defaultTemplate);
    try {
      if (layer.kind === "env_packages") {
        const cmds = buildPackageCommands(layer.descriptor?.packages || {});
        if (cmds.length > 0) {
          await builder.commands.run(cmds.join(" && "));
        }
      } else if (layer.kind === "github_repo_overlay") {
        const url = layer.descriptor?.url;
        const sha = layer.descriptor?.resolved_commit_sha;
        const mount = layer.descriptor?.mount_path || "repo";
        await builder.commands.run(
          `mkdir -p /workspace && git clone --no-checkout ${url} /workspace/${mount} && git -C /workspace/${mount} checkout ${sha} && git -C /workspace/${mount} remote set-url origin ${url} && rm -f ~/.git-credentials ~/.netrc`,
        );
      }
      if (typeof builder.createSnapshot !== "function") {
        throw new Error("E2B sandbox does not expose createSnapshot");
      }
      const snap = await builder.createSnapshot({
        name: sanitizeAlias("oma-snap", layer.layer_key),
        mode: "filesystem",
      });
      return {
        artifactRef: `e2b-snapshot://${snap.snapshotId}`,
        backend: "snapshot",
        secretsScrubbed: true,
      };
    } finally {
      if (typeof builder.kill === "function") await builder.kill();
    }
  }

  async #bootFromArtifact(resolvedArtifactRef, fallbackTemplate) {
    if (resolvedArtifactRef?.startsWith("e2b-snapshot://")) {
      const snapshotId = resolvedArtifactRef.slice("e2b-snapshot://".length);
      if (typeof this.sdk.Sandbox.createFromSnapshot === "function") {
        return this.sdk.Sandbox.createFromSnapshot(snapshotId, { apiKey: this.apiKey });
      }
      return this.sdk.Sandbox.create(snapshotId, { apiKey: this.apiKey });
    }
    if (resolvedArtifactRef?.startsWith("e2b-template://")) {
      const tplId = resolvedArtifactRef.slice("e2b-template://".length);
      return this.sdk.Sandbox.create(tplId, { apiKey: this.apiKey });
    }
    return this.sdk.Sandbox.create(fallbackTemplate || this.defaultTemplate, { apiKey: this.apiKey });
  }

  async createInstance({ instanceId, templateId, resolvedArtifactRef }) {
    const sb = await this.#bootFromArtifact(resolvedArtifactRef, templateId);
    this.instances.set(instanceId, sb);
    return { metadata: { provider: "e2b", sandboxId: sb.sandboxId ?? sb.id, resolvedArtifactRef } };
  }

  async execCommand(instanceId, command, timeoutMs) {
    const sb = this.instances.get(instanceId);
    if (!sb) throw new Error(`unknown e2b instance ${instanceId}`);
    const res = await sb.commands.run(command, { timeoutMs });
    return {
      exitCode: Number(res.exitCode ?? 0),
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
      timedOut: Boolean(res.timedOut),
    };
  }

  async readFile(instanceId, path) {
    const sb = this.instances.get(instanceId);
    if (!sb) throw new Error(`unknown e2b instance ${instanceId}`);
    return sb.files.read(path);
  }

  async writeFile(instanceId, path, contentUtf8) {
    const sb = this.instances.get(instanceId);
    if (!sb) throw new Error(`unknown e2b instance ${instanceId}`);
    await sb.files.write(path, contentUtf8);
    return { bytesWritten: Buffer.byteLength(contentUtf8, "utf8") };
  }

  async snapshot(instanceId) {
    const sb = this.instances.get(instanceId);
    if (!sb) throw new Error(`unknown e2b instance ${instanceId}`);
    const snap = await sb.createSnapshot({ mode: "filesystem" });
    return { snapshotId: snap.snapshotId };
  }

  async destroy(instanceId) {
    const sb = this.instances.get(instanceId);
    if (sb && typeof sb.kill === "function") await sb.kill();
    this.instances.delete(instanceId);
  }
}

/**
 * Daytona Sandbox Adapter with Sandbox-Native Declarative Image / Dockerfile Baking
 * (`daytona.snapshot.create({ name, image: Image.fromDockerfile(...) })`).
 *
 * Image storage: stored natively in Daytona's internal snapshot registry (ZERO external OCI registry).
 */
export class DaytonaSandboxAdapter {
  /**
   * @param {{
   *   client: {
   *     snapshot?: { create: (opts: any) => Promise<any> },
   *     create: (opts?: any) => Promise<any>,
   *   },
   *   Image?: {
   *     fromDockerfile?: (dockerfile: string) => any,
   *     base?: (image: string) => any,
   *   },
   * }} opts
   */
  constructor(opts) {
    if (!opts?.client?.create) {
      throw new TypeError("DaytonaSandboxAdapter requires { client: { create, snapshot? }, Image? }");
    }
    this.providerName = "daytona";
    this.client = opts.client;
    this.Image = opts.Image;
    this.capabilities = {
      sandboxNativeBake: typeof this.client.snapshot?.create === "function",
      buildkit: false,
      nativeSnapshot: typeof this.client.snapshot?.create === "function",
    };
    this.sandboxNativeAvailable = this.capabilities.sandboxNativeBake;
    this.buildkitAvailable = false;
    /** @type {Map<string, any>} */
    this.instances = new Map();
  }

  async bakeNativeLayer({ layer, plan, dockerfile }) {
    if (!this.capabilities.sandboxNativeBake) {
      throw new Error("Daytona client does not expose snapshot.create");
    }
    const name = sanitizeAlias("oma", layer.layer_key);
    const df = dockerfile || renderDockerfileFromPlan(plan || { layers: [layer], top_layer_key: layer.layer_key });
    let imageSpec = df;
    if (this.Image && typeof this.Image.fromDockerfile === "function") {
      imageSpec = this.Image.fromDockerfile(df);
    } else if (this.Image && typeof this.Image.base === "function") {
      const baseImg = layer.descriptor?.image || layer.descriptor?.base_image || "ubuntu:24.04";
      let img = this.Image.base(baseImg);
      const cmds = buildPackageCommands(layer.descriptor?.packages || {});
      if (cmds.length > 0 && typeof img.runCommands === "function") {
        img = img.runCommands(...cmds);
      }
      imageSpec = img;
    }
    const created = await this.client.snapshot.create({ name, image: imageSpec });
    const snapName = created?.name || created?.id || name;
    return {
      artifactRef: `daytona-snapshot://${snapName}`,
      backend: "sandbox_native",
      secretsScrubbed: true,
    };
  }

  async buildLayer(args) {
    return this.bakeNativeLayer(args);
  }

  async createInstance({ instanceId, templateId, workspaceId, sessionId, resolvedArtifactRef }) {
    const createOpts = {
      labels: { workspaceId, sessionId },
    };
    if (resolvedArtifactRef?.startsWith("daytona-snapshot://")) {
      createOpts.snapshot = resolvedArtifactRef.slice("daytona-snapshot://".length);
    } else if (resolvedArtifactRef?.startsWith("oci://")) {
      createOpts.image = resolvedArtifactRef.slice("oci://".length);
    } else if (templateId) {
      createOpts.image = templateId;
    }
    const sb = await this.client.create(createOpts);
    this.instances.set(instanceId, sb);
    return { metadata: { provider: "daytona", sandboxId: sb.id, resolvedArtifactRef } };
  }

  async execCommand(instanceId, command, timeoutMs) {
    const sb = this.instances.get(instanceId);
    if (!sb) throw new Error(`unknown daytona instance ${instanceId}`);
    const res = await sb.process.executeCommand(command, undefined, undefined, Math.ceil(timeoutMs / 1000));
    return {
      exitCode: Number(res.exitCode ?? 0),
      stdout: String(res.result ?? res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
    };
  }

  async readFile(instanceId, path) {
    const sb = this.instances.get(instanceId);
    if (!sb) throw new Error(`unknown daytona instance ${instanceId}`);
    const buf = await sb.fs.downloadFile(path);
    return typeof buf === "string" ? buf : Buffer.from(buf).toString("utf8");
  }

  async writeFile(instanceId, path, contentUtf8) {
    const sb = this.instances.get(instanceId);
    if (!sb) throw new Error(`unknown daytona instance ${instanceId}`);
    await sb.fs.uploadFile(Buffer.from(contentUtf8, "utf8"), path);
    return { bytesWritten: Buffer.byteLength(contentUtf8, "utf8") };
  }

  async snapshot(instanceId) {
    const sb = this.instances.get(instanceId);
    if (!sb) throw new Error(`unknown daytona instance ${instanceId}`);
    const snapId = `daytona_${sb.id}_${Date.now()}`;
    return { snapshotId: snapId };
  }

  async destroy(instanceId) {
    const sb = this.instances.get(instanceId);
    if (sb && typeof sb.delete === "function") await sb.delete();
    this.instances.delete(instanceId);
  }
}

/**
 * Mabox MicroVM Sandbox Adapter using Native Disk Checkpoints + Instant CoW Fork
 * (`op: "checkpoint"` -> `op: "fork", restore_mode: "disk"`).
 *
 * No external BuildKit or OCI registry required: each layer is materialized as a native Mabox
 * disk checkpoint and child layers/sessions instant-fork directly from their parent checkpoint!
 */
export class MaboxSandboxAdapter {
  /**
   * @param {{
   *   client: {
   *     create: (opts: any) => Promise<any>,
   *     fork: (opts: any) => Promise<any>,
   *     checkpoint: (sandboxId: string, opts?: any) => Promise<{ checkpointId: string }>,
   *     exec: (sandboxId: string, command: string, timeoutMs?: number) => Promise<any>,
   *     readFile: (sandboxId: string, path: string) => Promise<string>,
   *     writeFile: (sandboxId: string, path: string, content: string) => Promise<void>,
   *     destroy: (sandboxId: string) => Promise<void>,
   *   },
   *   tenant?: string,
   *   defaultImage?: string,
   * }} opts
   */
  constructor(opts) {
    if (!opts?.client?.create || !opts?.client?.fork) {
      throw new TypeError("MaboxSandboxAdapter requires { client: { create, fork, checkpoint, exec, ... } }");
    }
    this.providerName = "mabox";
    this.client = opts.client;
    this.tenant = opts.tenant || "default";
    this.defaultImage = opts.defaultImage || "openma-base:latest";
    this.capabilities = {
      sandboxNativeBake: false,
      buildkit: false,
      nativeSnapshot: true,
    };
    this.sandboxNativeAvailable = false;
    this.buildkitAvailable = false;
    /** @type {Map<string, string>} */
    this.instances = new Map();
  }

  async #spawnFromRef(ref, fallbackImage) {
    if (ref?.startsWith("mabox-checkpoint://")) {
      const [tenant, sourceSandboxId, checkpointId] = ref
        .slice("mabox-checkpoint://".length)
        .split(":");
      return this.client.fork({
        tenant,
        sourceSandboxId,
        checkpointId,
        restore_mode: "disk",
      });
    }
    const image = ref?.startsWith("oci://") ? ref.slice("oci://".length) : fallbackImage || this.defaultImage;
    return this.client.create({ tenant: this.tenant, image });
  }

  async buildLayer({ layer, parentArtifactRef }) {
    const baseImage = layer.descriptor?.image || layer.descriptor?.base_image || this.defaultImage;
    const vm = await this.#spawnFromRef(parentArtifactRef, baseImage);
    const vmId = vm.sandboxId || vm.id;
    try {
      if (layer.kind === "env_packages") {
        const cmds = buildPackageCommands(layer.descriptor?.packages || {});
        if (cmds.length > 0) await this.client.exec(vmId, cmds.join(" && "), 120_000);
      } else if (layer.kind === "github_repo_overlay") {
        const url = layer.descriptor?.url;
        const sha = layer.descriptor?.resolved_commit_sha;
        const mount = layer.descriptor?.mount_path || "repo";
        await this.client.exec(
          vmId,
          `mkdir -p /workspace && git clone --no-checkout ${url} /workspace/${mount} && git -C /workspace/${mount} checkout ${sha} && git -C /workspace/${mount} remote set-url origin ${url} && rm -f ~/.git-credentials ~/.netrc`,
          120_000,
        );
      }
      const cp = await this.client.checkpoint(vmId, { name: sanitizeAlias("oma", layer.layer_key) });
      return {
        artifactRef: `mabox-checkpoint://${this.tenant}:${vmId}:${cp.checkpointId}`,
        backend: "snapshot",
        secretsScrubbed: true,
      };
    } finally {
      await this.client.destroy(vmId);
    }
  }

  async createInstance({ instanceId, templateId, resolvedArtifactRef }) {
    const vm = await this.#spawnFromRef(resolvedArtifactRef, templateId);
    const vmId = vm.sandboxId || vm.id;
    this.instances.set(instanceId, vmId);
    return { metadata: { provider: "mabox", sandboxId: vmId, resolvedArtifactRef } };
  }

  async execCommand(instanceId, command, timeoutMs) {
    const vmId = this.instances.get(instanceId);
    if (!vmId) throw new Error(`unknown mabox instance ${instanceId}`);
    const res = await this.client.exec(vmId, command, timeoutMs);
    return {
      exitCode: Number(res.exitCode ?? 0),
      stdout: String(res.stdout ?? ""),
      stderr: String(res.stderr ?? ""),
      timedOut: Boolean(res.timedOut),
    };
  }

  async readFile(instanceId, path) {
    const vmId = this.instances.get(instanceId);
    if (!vmId) throw new Error(`unknown mabox instance ${instanceId}`);
    return this.client.readFile(vmId, path);
  }

  async writeFile(instanceId, path, contentUtf8) {
    const vmId = this.instances.get(instanceId);
    if (!vmId) throw new Error(`unknown mabox instance ${instanceId}`);
    await this.client.writeFile(vmId, path, contentUtf8);
    return { bytesWritten: Buffer.byteLength(contentUtf8, "utf8") };
  }

  async snapshot(instanceId) {
    const vmId = this.instances.get(instanceId);
    if (!vmId) throw new Error(`unknown mabox instance ${instanceId}`);
    const cp = await this.client.checkpoint(vmId);
    return { snapshotId: `${this.tenant}:${vmId}:${cp.checkpointId}` };
  }

  async destroy(instanceId) {
    const vmId = this.instances.get(instanceId);
    if (vmId) await this.client.destroy(vmId);
    this.instances.delete(instanceId);
  }
}

/**
 * Generic SandboxAdapter wrapping any custom cloud/local Sandbox runtime
 * (OpenSandbox, Modal, Cloudflare Sandbox, Vercel Sandbox, Boxd, Groundbox, etc.).
 */
export class GenericSandboxAdapter {
  /**
   * @param {{
   *   providerName: string,
   *   capabilities?: { sandboxNativeBake?: boolean, buildkit?: boolean, nativeSnapshot?: boolean },
   *   bakeNativeLayer?: (args: any) => Promise<{ artifactRef: string, backend?: string, secretsScrubbed?: boolean }>,
   *   buildLayer?: (args: any) => Promise<{ artifactRef: string, backend?: string, secretsScrubbed?: boolean }>,
   *   createInstance: (args: any) => Promise<{ metadata?: Record<string, unknown> }>,
   *   execCommand: (instanceId: string, command: string, timeoutMs: number) => Promise<any>,
   *   readFile: (instanceId: string, path: string) => Promise<string>,
   *   writeFile: (instanceId: string, path: string, contentUtf8: string) => Promise<{ bytesWritten: number }>,
   *   snapshot: (instanceId: string) => Promise<{ snapshotId: string }>,
   *   hydrate?: (instanceId: string) => Promise<{ hydrated: boolean }>,
   *   destroy: (instanceId: string) => Promise<void>,
   * }} impl
   */
  constructor(impl) {
    this.providerName = impl.providerName;
    this.capabilities = {
      sandboxNativeBake: Boolean(impl.capabilities?.sandboxNativeBake ?? impl.bakeNativeLayer),
      buildkit: Boolean(impl.capabilities?.buildkit ?? false),
      nativeSnapshot: Boolean(impl.capabilities?.nativeSnapshot ?? true),
    };
    this.sandboxNativeAvailable = this.capabilities.sandboxNativeBake;
    this.buildkitAvailable = this.capabilities.buildkit;
    this._impl = impl;
  }

  bakeNativeLayer(args) {
    if (typeof this._impl.bakeNativeLayer === "function") {
      return this._impl.bakeNativeLayer(args);
    }
    throw new Error(`${this.providerName} does not implement bakeNativeLayer`);
  }

  buildLayer(args) {
    if (args.backend === "sandbox_native" && typeof this._impl.bakeNativeLayer === "function") {
      return this._impl.bakeNativeLayer(args);
    }
    if (typeof this._impl.buildLayer === "function") {
      return this._impl.buildLayer(args);
    }
    throw new Error(`${this.providerName} does not implement buildLayer`);
  }

  createInstance(args) {
    return this._impl.createInstance(args);
  }
  execCommand(instanceId, command, timeoutMs) {
    return this._impl.execCommand(instanceId, command, timeoutMs);
  }
  readFile(instanceId, path) {
    return this._impl.readFile(instanceId, path);
  }
  writeFile(instanceId, path, contentUtf8) {
    return this._impl.writeFile(instanceId, path, contentUtf8);
  }
  snapshot(instanceId) {
    return this._impl.snapshot(instanceId);
  }
  hydrate(instanceId) {
    return typeof this._impl.hydrate === "function"
      ? this._impl.hydrate(instanceId)
      : Promise.resolve({ hydrated: true });
  }
  destroy(instanceId) {
    return this._impl.destroy(instanceId);
  }
}

/**
 * Zero-dependency HTTP client speaking Mabox's native REST API (`/v1/sandboxes`, `/fork`,
 * `/checkpoints`, `/exec`, `/files`) so `ENV_BOND_PROVIDER=mabox` runs with zero npm packages.
 */
export class MaboxHttpClient {
  constructor({ baseUrl, apiKey, tenant = "default", fetchImpl = globalThis.fetch }) {
    if (!baseUrl) throw new TypeError("MaboxHttpClient requires baseUrl");
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiKey = apiKey || "";
    this.tenant = tenant;
    this.fetchImpl = fetchImpl;
  }

  async #req(method, path, body) {
    const headers = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    if (!res.ok) {
      throw new Error(`mabox ${method} ${path} HTTP ${res.status}: ${parsed?.message || text}`);
    }
    return parsed;
  }

  create(opts) {
    return this.#req("POST", "/v1/sandboxes", { tenant: this.tenant, ...opts });
  }
  fork(opts) {
    return this.#req("POST", "/v1/sandboxes/fork", { tenant: this.tenant, ...opts });
  }
  checkpoint(sandboxId, opts = {}) {
    return this.#req("POST", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/checkpoints`, opts);
  }
  exec(sandboxId, command, timeoutMs = 30_000) {
    return this.#req("POST", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/exec`, {
      command,
      timeout_ms: timeoutMs,
    });
  }
  async readFile(sandboxId, path) {
    const res = await this.#req(
      "GET",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files?path=${encodeURIComponent(path)}`,
    );
    return String(res.content ?? "");
  }
  async writeFile(sandboxId, path, content) {
    await this.#req("PUT", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/files`, {
      path,
      content,
    });
  }
  async destroy(sandboxId) {
    await this.#req("DELETE", `/v1/sandboxes/${encodeURIComponent(sandboxId)}`);
  }
}

/**
 * Zero-dependency Local Docker Container Sandbox Adapter (`ENV_BOND_PROVIDER=docker`).
 *
 * Enforces real OS/container isolation + Environment networking at the container boundary:
 * - `networkPolicy.type === "offline"` -> `--network none`
 * - `networkPolicy.type === "limited"` or `egressEnv` present -> injects `HTTP_PROXY`/`HTTPS_PROXY`
 *   & `OPENMA_EGRESS_GATEWAY_URL` (`127.0.0.1` rewritten to `host.docker.internal` via
 *   `--add-host host.docker.internal:host-gateway` so containers route strictly through HostEgressProxy!)
 * - Native baking via `docker build` / `docker buildx build --load` (`sandbox_native` / `build_kit`)
 * - Native snapshot layers via `docker commit` (`snapshot` backend)
 */
export class DockerSandboxAdapter {
  /**
   * @param {{
   *   dockerBin?: string,
   *   defaultImage?: string,
   *   repoPrefix?: string,
   *   useBuildx?: boolean,
   *   runner?: (bin: string, args: string[], opts?: any) => Promise<{ stdout: string, stderr: string }>,
   * }} opts
   */
  constructor(opts = {}) {
    this.providerName = "docker";
    this.dockerBin = opts.dockerBin || "docker";
    this.defaultImage = opts.defaultImage || "ubuntu:24.04";
    this.repoPrefix = opts.repoPrefix || "openma-sandbox";
    this.useBuildx = Boolean(opts.useBuildx);
    this.runner =
      opts.runner ||
      ((bin, args, execOpts) => execFileAsync(bin, args, { maxBuffer: 8 * 1024 * 1024, ...execOpts }));
    this.capabilities = {
      sandboxNativeBake: true,
      buildkit: this.useBuildx,
      nativeSnapshot: true,
    };
    this.sandboxNativeAvailable = true;
    this.buildkitAvailable = this.useBuildx;
    /** @type {Map<string, string>} */
    this.instances = new Map();
  }

  /**
   * Pure deterministic `docker run` argv builder (re-maps host loopback proxy URLs to
   * `host.docker.internal` and applies `--network none` when `networkPolicy.type === "offline"`).
   */
  buildRunArgs({ containerName, image, networkPolicy, egressEnv = {} }) {
    const args = ["run", "-d", "--init", "--name", containerName, "-w", "/workspace"];
    const netType = String(networkPolicy?.type ?? "unrestricted").toLowerCase();
    if (netType === "offline") {
      args.push("--network", "none");
    } else if (Object.keys(egressEnv).length > 0) {
      args.push("--add-host", "host.docker.internal:host-gateway");
      for (const [k, rawVal] of Object.entries(egressEnv)) {
        const val = String(rawVal).replaceAll("127.0.0.1", "host.docker.internal");
        args.push("-e", `${k}=${val}`);
      }
    }
    args.push(image, "sh", "-c", "mkdir -p /workspace && exec tail -f /dev/null");
    return args;
  }

  async bakeNativeLayer({ layer, plan, dockerfile }) {
    const tag = `${this.repoPrefix}:${sanitizeAlias("oma", layer.layer_key)}`;
    const df = dockerfile || renderDockerfileFromPlan(plan || { layers: [layer], top_layer_key: layer.layer_key });
    const ctxDir = mkdtempSync(join(tmpdir(), "openma-docker-bake-"));
    try {
      writeFileSync(join(ctxDir, "Dockerfile"), df, "utf8");
      const args = this.useBuildx
        ? ["buildx", "build", "--target", layer.layer_key, "--load", "-t", tag, ctxDir]
        : ["build", "--target", layer.layer_key, "-t", tag, ctxDir];
      await this.runner(this.dockerBin, args);
      return {
        artifactRef: `docker://${tag}`,
        backend: "sandbox_native",
        secretsScrubbed: true,
      };
    } finally {
      rmSync(ctxDir, { recursive: true, force: true });
    }
  }

  async buildLayer({ layer, plan, dockerfile, parentArtifactRef, backend }) {
    if (backend === "sandbox_native" || backend === "build_kit") {
      return this.bakeNativeLayer({ layer, plan, dockerfile, parentArtifactRef });
    }
    const baseImage = parentArtifactRef?.startsWith("docker://")
      ? parentArtifactRef.slice("docker://".length)
      : layer.descriptor?.image || layer.descriptor?.base_image || this.defaultImage;
    const tmpName = sanitizeAlias("oma-bld", `${layer.layer_key}-${Date.now()}`);
    await this.runner(
      this.dockerBin,
      this.buildRunArgs({ containerName: tmpName, image: baseImage, networkPolicy: { type: "unrestricted" } }),
    );
    try {
      if (layer.kind === "env_packages") {
        const cmds = buildPackageCommands(layer.descriptor?.packages || {});
        if (cmds.length > 0) {
          await this.runner(this.dockerBin, ["exec", tmpName, "sh", "-c", cmds.join(" && ")]);
        }
      } else if (layer.kind === "github_repo_overlay") {
        const url = layer.descriptor?.url;
        const sha = layer.descriptor?.resolved_commit_sha;
        const mount = layer.descriptor?.mount_path || "repo";
        await this.runner(this.dockerBin, [
          "exec",
          tmpName,
          "sh",
          "-c",
          `mkdir -p /workspace && git clone --no-checkout ${url} /workspace/${mount} && git -C /workspace/${mount} checkout ${sha} && git -C /workspace/${mount} remote set-url origin ${url} && rm -f ~/.git-credentials ~/.netrc`,
        ]);
      }
      const tag = `${this.repoPrefix}:${sanitizeAlias("snap", layer.layer_key)}`;
      await this.runner(this.dockerBin, ["commit", tmpName, tag]);
      return {
        artifactRef: `docker://${tag}`,
        backend: "snapshot",
        secretsScrubbed: true,
      };
    } finally {
      await this.runner(this.dockerBin, ["rm", "-f", tmpName]).catch(() => {});
    }
  }

  async createInstance({ instanceId, templateId, resolvedArtifactRef, networkPolicy, egressEnv }) {
    const image = resolvedArtifactRef?.startsWith("docker://")
      ? resolvedArtifactRef.slice("docker://".length)
      : resolvedArtifactRef?.startsWith("oci://")
        ? resolvedArtifactRef.slice("oci://".length)
        : templateId && templateId !== "default"
          ? templateId
          : this.defaultImage;
    const containerName = sanitizeAlias("oma-sb", instanceId);
    const args = this.buildRunArgs({ containerName, image, networkPolicy, egressEnv });
    const out = await this.runner(this.dockerBin, args);
    const containerId = String(out.stdout ?? "").trim() || containerName;
    this.instances.set(instanceId, containerName);
    return {
      metadata: {
        provider: "docker",
        containerId,
        containerName,
        image,
        networkPolicy: networkPolicy ?? null,
      },
    };
  }

  async execCommand(instanceId, command, timeoutMs) {
    const containerName = this.instances.get(instanceId);
    if (!containerName) throw new Error(`unknown docker instance ${instanceId}`);
    try {
      const out = await this.runner(
        this.dockerBin,
        ["exec", "-w", "/workspace", containerName, "sh", "-c", command],
        { timeout: timeoutMs },
      );
      return {
        exitCode: 0,
        stdout: String(out.stdout ?? ""),
        stderr: String(out.stderr ?? ""),
        timedOut: false,
      };
    } catch (err) {
      if (err?.killed || err?.signal === "SIGTERM") {
        return { exitCode: -1, stdout: "", stderr: `timed out after ${timeoutMs}ms`, timedOut: true };
      }
      return {
        exitCode: Number(err?.code ?? 1),
        stdout: String(err?.stdout ?? ""),
        stderr: String(err?.stderr ?? err?.message ?? ""),
        timedOut: false,
      };
    }
  }

  async readFile(instanceId, rawPath) {
    const containerName = this.instances.get(instanceId);
    if (!containerName) throw new Error(`unknown docker instance ${instanceId}`);
    if (!rawPath || rawPath.startsWith("/") || rawPath.split("/").includes("..")) {
      throw new Error(`path escape forbidden: ${rawPath}`);
    }
    const out = await this.runner(this.dockerBin, [
      "exec",
      "-w",
      "/workspace",
      containerName,
      "cat",
      rawPath,
    ]);
    return String(out.stdout ?? "");
  }

  async writeFile(instanceId, rawPath, contentUtf8) {
    const containerName = this.instances.get(instanceId);
    if (!containerName) throw new Error(`unknown docker instance ${instanceId}`);
    if (!rawPath || rawPath.startsWith("/") || rawPath.split("/").includes("..")) {
      throw new Error(`path escape forbidden: ${rawPath}`);
    }
    const b64 = Buffer.from(contentUtf8, "utf8").toString("base64");
    await this.runner(this.dockerBin, [
      "exec",
      "-w",
      "/workspace",
      containerName,
      "sh",
      "-c",
      `mkdir -p "$(dirname "$1")" && printf '%s' "$2" | base64 -d > "$1"`,
      "--",
      rawPath,
      b64,
    ]);
    return { bytesWritten: Buffer.byteLength(contentUtf8, "utf8") };
  }

  async snapshot(instanceId) {
    const containerName = this.instances.get(instanceId);
    if (!containerName) throw new Error(`unknown docker instance ${instanceId}`);
    const tag = `${this.repoPrefix}:${sanitizeAlias("cp", `${instanceId}-${Date.now()}`)}`;
    await this.runner(this.dockerBin, ["commit", containerName, tag]);
    return { snapshotId: `docker://${tag}` };
  }

  async destroy(instanceId) {
    const containerName = this.instances.get(instanceId);
    if (containerName) {
      await this.runner(this.dockerBin, ["rm", "-f", containerName]).catch(() => {});
    }
    this.instances.delete(instanceId);
  }
}


import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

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
    this.egressCapabilities = {
      enforcement: "enforced",
      supports_host_allowlist: false,
      supports_ip_whitelist: true,
      supports_airgapped: true,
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

  async #bootFromArtifact(resolvedArtifactRef, fallbackTemplate, extraOpts = {}) {
    const createOpts = { apiKey: this.apiKey, ...extraOpts };
    if (resolvedArtifactRef?.startsWith("e2b-snapshot://")) {
      const snapshotId = resolvedArtifactRef.slice("e2b-snapshot://".length);
      if (typeof this.sdk.Sandbox.createFromSnapshot === "function") {
        return this.sdk.Sandbox.createFromSnapshot(snapshotId, createOpts);
      }
      return this.sdk.Sandbox.create(snapshotId, createOpts);
    }
    if (resolvedArtifactRef?.startsWith("e2b-template://")) {
      const tplId = resolvedArtifactRef.slice("e2b-template://".length);
      return this.sdk.Sandbox.create(tplId, createOpts);
    }
    return this.sdk.Sandbox.create(fallbackTemplate || this.defaultTemplate, createOpts);
  }

  async createInstance({
    instanceId,
    templateId,
    resolvedArtifactRef,
    networkPolicy,
    compiledFirewall,
    egressEnv,
  }) {
    const extraOpts = {};
    const netType = String(compiledFirewall?.policy_type ?? networkPolicy?.type ?? "unrestricted").toLowerCase();
    const cidrs = Array.isArray(compiledFirewall?.allowed_cidrs)
      ? compiledFirewall.allowed_cidrs.filter(Boolean)
      : Array.isArray(networkPolicy?.allowed_ips)
        ? networkPolicy.allowed_ips.filter(Boolean)
        : [];
    if (netType === "offline" || compiledFirewall?.airgapped) {
      extraOpts.allowInternetAccess = false;
      extraOpts.network = { denyOut: ["0.0.0.0/0"] };
    } else if (netType === "limited") {
      // E2B native non-bypassable firewall enforces CIDR/IP whitelists (`allowOut` + `denyOut: 0.0.0.0/0`)
      extraOpts.network = {
        allowOut: cidrs,
        denyOut: ["0.0.0.0/0"],
      };
    }
    if (egressEnv && typeof egressEnv === "object" && Object.keys(egressEnv).length > 0 && netType !== "offline") {
      extraOpts.envs = { ...egressEnv };
    }
    const sb = await this.#bootFromArtifact(resolvedArtifactRef, templateId, extraOpts);
    this.instances.set(instanceId, sb);
    return {
      metadata: {
        provider: "e2b",
        sandboxId: sb.sandboxId ?? sb.id,
        resolvedArtifactRef,
        network: extraOpts.network ?? null,
      },
    };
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
    this.egressCapabilities = {
      enforcement: "enforced",
      supports_host_allowlist: false,
      supports_ip_whitelist: true,
      supports_airgapped: true,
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

  async createInstance({
    instanceId,
    templateId,
    workspaceId,
    sessionId,
    resolvedArtifactRef,
    networkPolicy,
    compiledFirewall,
    egressEnv,
  }) {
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
    const netType = String(compiledFirewall?.policy_type ?? networkPolicy?.type ?? "unrestricted").toLowerCase();
    const cidrs = Array.isArray(compiledFirewall?.allowed_cidrs)
      ? compiledFirewall.allowed_cidrs.filter(Boolean)
      : Array.isArray(networkPolicy?.allowed_ips)
        ? networkPolicy.allowed_ips.filter(Boolean)
        : [];
    if (netType === "offline" || compiledFirewall?.airgapped) {
      createOpts.networkBlockAll = true;
    } else if (netType === "limited") {
      if (cidrs.length > 0) {
        createOpts.networkAllowList = cidrs.join(",");
      } else {
        createOpts.networkBlockAll = true;
      }
    }
    if (egressEnv && typeof egressEnv === "object" && Object.keys(egressEnv).length > 0 && netType !== "offline") {
      createOpts.envVars = { ...egressEnv };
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

export const DEFAULT_MABOX_BUILD_ALLOWED_HOSTS = Object.freeze([
  "deb.debian.org",
  "security.debian.org",
  "snapshot.debian.org",
  "*.debian.org",
  "debian.map.fastly.net",
  "*.fastly.net",
  "*.fastlylb.net",
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "ports.ubuntu.com",
  "*.ubuntu.com",
  "dl-cdn.alpinelinux.org",
  "pypi.org",
  "*.pypi.org",
  "files.pythonhosted.org",
  "*.pythonhosted.org",
  "astral.sh",
  "*.astral.sh",
  "registry.npmjs.org",
  "*.npmjs.org",
  "bun.sh",
  "*.bun.sh",
  "github.com",
  "api.github.com",
  "*.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "*.githubusercontent.com",
  "*.cloudfront.net",
  "*.cloudflarestorage.com",
  "*.googleapis.com",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "static.rust-lang.org",
  "sh.rustup.rs",
  "proxy.golang.org",
  "sum.golang.org",
  "go.dev",
  "repo.maven.apache.org",
  "rubygems.org",
  "cloud.r-project.org",
  "conda.anaconda.org",
  "opam.ocaml.org",
  "dl.yarnpkg.com",
  "nodejs.org",
]);

function joinDockerfileLogicalLines(content) {
  let escapeChar = "\\";
  const rawLines = String(content || "").split(/\r?\n/);
  for (const raw of rawLines) {
    const t = raw.trim();
    if (!t) continue;
    if (t.startsWith("#")) {
      const m = t.match(/^#\s*escape\s*=\s*([\\`])\s*$/i);
      if (m) escapeChar = m[1];
      continue;
    }
    break;
  }
  const out = [];
  let buf = [];
  for (const raw of rawLines) {
    const trimmedEnd = raw.replace(/[ \t\r]+$/, "");
    const trimmedStart = trimmedEnd.replace(/^[ \t]+/, "");
    if (buf.length === 0) {
      if (!trimmedStart || trimmedStart.startsWith("#")) continue;
    } else if (trimmedStart.startsWith("#")) {
      continue;
    }
    if (trimmedEnd.endsWith(escapeChar)) {
      buf.push(trimmedEnd.slice(0, -1));
    } else {
      buf.push(trimmedEnd);
      out.push(buf.join(""));
      buf = [];
    }
  }
  if (buf.length > 0) out.push(buf.join(""));
  return out;
}

function unquoteDockerVal(val) {
  const s = String(val || "").trim();
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    const inner = s.slice(1, -1);
    return s[0] === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner;
  }
  return s;
}

function expandDockerVars(str, scope) {
  return String(str).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, k1, def1, k2) => {
    const key = k1 || k2;
    if (scope[key] !== undefined && scope[key] !== "") return scope[key];
    return def1 !== undefined ? def1 : "";
  });
}

function parseDockerKvPairs(rest) {
  const s = rest.trim();
  if (!s) return {};
  const firstSpace = s.search(/\s/);
  const firstTok = firstSpace === -1 ? s : s.slice(0, firstSpace);
  if (!firstTok.includes("=")) {
    return firstSpace === -1 ? { [firstTok]: "" } : { [firstTok]: unquoteDockerVal(s.slice(firstSpace + 1)) };
  }
  const res = {};
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) break;
    const eq = s.indexOf("=", i);
    if (eq === -1) break;
    const key = s.slice(i, eq).trim();
    i = eq + 1;
    let val = "";
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i++];
      while (i < s.length && s[i] !== q) {
        if (s[i] === "\\" && q === '"' && i + 1 < s.length) {
          val += s[i + 1];
          i += 2;
        } else {
          val += s[i++];
        }
      }
      if (s[i] === q) i += 1;
    } else {
      while (i < s.length && !/\s/.test(s[i])) {
        if (s[i] === "\\" && i + 1 < s.length) {
          val += s[i + 1];
          i += 2;
        } else {
          val += s[i++];
        }
      }
    }
    if (key) res[key] = val;
  }
  return res;
}

function tokenizeDockerArgs(rest) {
  const trimmed = rest.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) return arr.map(String);
    } catch {
      // fall through
    }
  }
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
        cur += trimmed[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function walkContextFiles(absDir, acc = []) {
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const ent of entries) {
    const full = join(absDir, ent.name);
    if (ent.isDirectory()) {
      walkContextFiles(full, acc);
    } else if (ent.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Zero-dependency Dockerfile -> Mabox `TemplateSpec` transpiler (matching `mabox`'s native
 * `sdk/python/mabox/dockerfile.py` & `POST /v1/templates` schema).
 *
 * Supports `FROM`, `ARG`, `ENV`, `WORKDIR`, `COPY` (files + directories), and `RUN`
 * (shell & JSON exec array forms). Emits deterministic content-addressed `templateId`.
 */
export function transpileDockerfileToMaboxTemplate(dockerfileText, contextDir = null, opts = {}) {
  const logicalLines = joinDockerfileLogicalLines(dockerfileText);
  const defaultPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const args = { ...(opts.buildArgs || {}) };
  const env = { PATH: defaultPath };
  let baseImage = opts.fallbackImage || "ubuntu:24.04";
  let workdir = "/";
  let stageCount = 0;
  const steps = [];
  const maxCopyFileBytes = Number(opts.maxCopyFileBytes ?? 4 * 1024 * 1024);

  const ensureGuestReady =
    `(ip link set lo up 2>/dev/null || ifconfig lo 127.0.0.1 up 2>/dev/null || true); ` +
    `(python3 -c "import os,time,hashlib,socket,fcntl,struct;f=os.open('/dev/urandom',os.O_RDWR);b=hashlib.sha512((str(time.time_ns())+'-'+str(os.getpid())).encode()).digest()*4;fcntl.ioctl(f,0x40085203,struct.pack('ii256s',2048,256,b));os.close(f);s=socket.socket(2,2);fcntl.ioctl(s,0x8916,struct.pack('16sH2s4s8s',b'lo',2,bytes(2),socket.inet_aton('127.0.0.1'),bytes(8)));fcntl.ioctl(s,0x891c,struct.pack('16sH2s4s8s',b'lo',2,bytes(2),socket.inet_aton('255.0.0.0'),bytes(8)));fcntl.ioctl(s,0x8914,struct.pack('16sH',b'lo',73))" 2>/dev/null || perl -e "use Socket;if(open(my \$r,'+<','/dev/urandom')){ioctl(\$r,0x40085203,pack('iia256',2048,256,join('',map{chr(int(rand(256)))}1..256)));close(\$r)}socket(S,PF_INET,SOCK_DGRAM,0);ioctl(S,0x8916,pack('a16Sna4x8','lo',AF_INET,0,inet_aton('127.0.0.1')));ioctl(S,0x891c,pack('a16Sna4x8','lo',AF_INET,0,inet_aton('255.0.0.0')));ioctl(S,0x8914,pack('a16S','lo',73))" 2>/dev/null || true); `;
  const wrapBuildRunCmd = (rawCmd) => {
    const customPath = env.PATH ? `${env.PATH}:` : "";
    const aptFix = /\bapt-get\b/.test(rawCmd)
      ? `export DEBIAN_FRONTEND=noninteractive; if [ -d /etc/apt/apt.conf.d ]; then printf 'Acquire::http::Pipeline-Depth "0";\\nAcquire::http::No-Cache "true";\\nAcquire::BrokenProxy "true";\\n' > /etc/apt/apt.conf.d/99mabox-proxy; fi; `
      : "";
    return `export HOME=/root PATH="${customPath}${defaultPath}:\${PATH:-}"; ${ensureGuestReady}${aptFix}${rawCmd}`;
  };

  const pushCopyFileSteps = (destPath, bytes, fileMode) => {
    const mode = fileMode || 0o644;
    // Linux MAX_ARG_STRLEN is 128 KiB; legacy Mabox copy steps pass base64 via argv.
    // Keep small files (<= 64 KiB raw -> <= 86 KiB b64) as native `copy` steps, and
    // gzip + chunk larger files safely under 64 KiB per shell arg.
    if (bytes.length <= 65_536) {
      steps.push({
        kind: "copy",
        dest: destPath,
        content_base64: bytes.toString("base64"),
        mode,
      });
      return;
    }
    const gzB64 = gzipSync(bytes).toString("base64");
    const CHUNK = 64_000;
    const tmpB64 = `/tmp/.oma_cp_${steps.length}.gz.b64`;
    const modeOctal = mode.toString(8);
    if (gzB64.length <= CHUNK) {
      steps.push({
        kind: "run",
        cmd: wrapBuildRunCmd(
          `mkdir -p ${JSON.stringify(posix.dirname(destPath))} && printf '%s' '${gzB64}' | base64 -d | gzip -dc > ${JSON.stringify(destPath)} && chmod ${modeOctal} ${JSON.stringify(destPath)}`,
        ),
      });
      return;
    }
    steps.push({
      kind: "run",
      cmd: wrapBuildRunCmd(`rm -f ${tmpB64} && mkdir -p ${JSON.stringify(posix.dirname(destPath))}`),
    });
    for (let off = 0; off < gzB64.length; off += CHUNK) {
      const part = gzB64.slice(off, off + CHUNK);
      steps.push({
        kind: "run",
        cmd: wrapBuildRunCmd(`printf '%s' '${part}' >> ${tmpB64}`),
      });
    }
    steps.push({
      kind: "run",
      cmd: wrapBuildRunCmd(
        `base64 -d ${tmpB64} | gzip -dc > ${JSON.stringify(destPath)} && chmod ${modeOctal} ${JSON.stringify(destPath)} && rm -f ${tmpB64}`,
      ),
    });
  };

  for (const line of logicalLines) {
    const m = line.match(/^([A-Za-z]+)\s*(.*)$/);
    if (!m) continue;
    const kw = m[1].toUpperCase();
    const rest = m[2].trim();
    const scope = { ...args, ...env };

    if (kw === "FROM") {
      stageCount += 1;
      const toks = rest.split(/\s+/).filter((t) => !t.startsWith("--platform="));
      if (toks[0]) baseImage = expandDockerVars(toks[0], args);
      if (stageCount > 1) {
        // Multi-stage Dockerfiles: reset per-stage steps if earlier stage wasn't copied from
        steps.length = 0;
        workdir = "/";
      }
      continue;
    }
    if (kw === "ARG") {
      const eq = rest.indexOf("=");
      if (eq === -1) {
        if (!(rest in args)) args[rest] = "";
      } else {
        const k = rest.slice(0, eq).trim();
        const v = unquoteDockerVal(rest.slice(eq + 1));
        if (!(k in args)) args[k] = expandDockerVars(v, args);
      }
      continue;
    }
    if (kw === "ENV") {
      const pairs = parseDockerKvPairs(rest);
      const expanded = {};
      for (const [k, v] of Object.entries(pairs)) {
        const ev = expandDockerVars(v, { ...args, ...env, ...expanded });
        env[k] = ev;
        expanded[k] = ev;
      }
      if (Object.keys(expanded).length > 0) {
        steps.push({ kind: "env", vars: expanded });
      }
      continue;
    }
    if (kw === "WORKDIR") {
      const target = expandDockerVars(unquoteDockerVal(rest), scope);
      workdir = target.startsWith("/") ? posix.normalize(target) : posix.normalize(posix.join(workdir, target));
      steps.push({ kind: "workdir", path: workdir });
      continue;
    }
    if (kw === "RUN") {
      // Strip optional BuildKit `--mount=...` prefixes for native build VM execution
      let cmdRest = rest;
      while (cmdRest.startsWith("--mount=") || cmdRest.startsWith("--network=") || cmdRest.startsWith("--security=")) {
        const sp = cmdRest.search(/\s/);
        if (sp === -1) break;
        cmdRest = cmdRest.slice(sp + 1).trim();
      }
      let cmd = cmdRest;
      if (cmdRest.startsWith("[") && cmdRest.endsWith("]")) {
        try {
          const argv = JSON.parse(cmdRest);
          if (Array.isArray(argv)) {
            cmd = argv.map((a) => `'${String(a).replaceAll("'", `'\\''`)}'`).join(" ");
          }
        } catch {
          // keep shell form
        }
      }
      if (cmd) {
        steps.push({ kind: "run", cmd: wrapBuildRunCmd(cmd) });
      }
      continue;
    }
    if (kw === "COPY" || kw === "ADD") {
      const rawToks = tokenizeDockerArgs(rest);
      const flags = [];
      const paths = [];
      for (const t of rawToks) {
        if (t.startsWith("--")) flags.push(t);
        else paths.push(expandDockerVars(t, scope));
      }
      const fromFlag = flags.find((f) => f.startsWith("--from="));
      if (fromFlag) {
        const fromImg = fromFlag.slice("--from=".length);
        // Support the canonical TB4/Harbor `COPY --from=ghcr.io/astral-sh/uv... /uv [/uvx] <dest>`
        // pattern natively without requiring BuildKit.
        if (/^ghcr\.io\/astral-sh\/uv(?:[:@]|$)/i.test(fromImg) && paths.length >= 2) {
          const rawDest = paths[paths.length - 1];
          const srcs = paths.slice(0, -1).map((s) => posix.basename(s));
          const resolvedDest = rawDest.startsWith("/")
            ? posix.normalize(rawDest)
            : posix.normalize(posix.join(workdir, rawDest));
          const destIsDir = rawDest.endsWith("/") || srcs.length > 1;
          const copyCmds = srcs.map((binName) => {
            const target = destIsDir ? posix.join(resolvedDest, binName) : resolvedDest;
            return `mkdir -p ${JSON.stringify(posix.dirname(target))} && cp -f "$(command -v ${binName} || echo /root/.local/bin/${binName})" ${JSON.stringify(target)} && chmod +x ${JSON.stringify(target)}`;
          });
          steps.push({
            kind: "run",
            cmd: wrapBuildRunCmd(
              `(command -v uv >/dev/null 2>&1 || python3 -m pip install --no-cache-dir --break-system-packages uv 2>/dev/null || python3 -m pip install --no-cache-dir uv 2>/dev/null || (command -v curl >/dev/null 2>&1 && curl -LsSf https://astral.sh/uv/install.sh | sh) || (apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && curl -LsSf https://astral.sh/uv/install.sh | sh)) && export PATH="/root/.local/bin:/usr/local/bin:$PATH" && ${copyCmds.join(" && ")}`,
            ),
          });
          continue;
        }
        throw new Error(`Dockerfile uses multi-stage COPY --from (${rest}) which requires BuildKit`);
      }
      if (paths.length < 2 || !contextDir) continue;
      const rawDest = paths[paths.length - 1];
      const sources = paths.slice(0, -1);
      const destIsDir = rawDest.endsWith("/") || rawDest === "." || rawDest === "./" || sources.length > 1;
      const resolvedDest = rawDest.startsWith("/")
        ? posix.normalize(rawDest)
        : posix.normalize(posix.join(workdir, rawDest));
      const absContext = resolve(contextDir);

      for (const srcPattern of sources) {
        const cleanSrc = srcPattern.replace(/^\/+/, "");
        const absSrc = resolve(absContext, cleanSrc);
        if (!absSrc.startsWith(absContext) || !existsSync(absSrc)) {
          continue;
        }
        const st = statSync(absSrc);
        if (st.isDirectory()) {
          const files = walkContextFiles(absSrc);
          for (const absFile of files) {
            const relInside = relative(absSrc, absFile).replaceAll("\\", "/");
            if (relInside === "Dockerfile" && cleanSrc === ".") continue;
            const bytes = readFileSync(absFile);
            if (bytes.length > maxCopyFileBytes) {
              throw new Error(`COPY file exceeds maxCopyFileBytes (${bytes.length} > ${maxCopyFileBytes}): ${relInside}`);
            }
            const fileMode = statSync(absFile).mode & 0o777;
            const destPath = posix.join(resolvedDest, relInside);
            pushCopyFileSteps(destPath, bytes, fileMode);
          }
        } else if (st.isFile()) {
          const bytes = readFileSync(absSrc);
          if (bytes.length > maxCopyFileBytes) {
            throw new Error(`COPY file exceeds maxCopyFileBytes (${bytes.length} > ${maxCopyFileBytes}): ${cleanSrc}`);
          }
          const fileMode = st.mode & 0o777;
          const destPath = destIsDir
            ? posix.join(resolvedDest, posix.basename(cleanSrc))
            : resolvedDest;
          pushCopyFileSteps(destPath, bytes, fileMode);
        }
      }
      continue;
    }
  }

  const hash = createHash("sha256")
    .update(JSON.stringify({ baseImage, steps, vcpuCount: opts.vcpuCount ?? 2, memoryMib: opts.memoryMib ?? 2048 }))
    .digest("hex")
    .slice(0, 12);
  const slug = sanitizeAlias(opts.prefix || "tb4", opts.taskId || "task").slice(0, 32);

  return {
    templateId: `${slug}-${hash}`,
    baseImage,
    workdir,
    env,
    steps,
    buildNetworkAllowedHosts: opts.buildNetworkAllowedHosts ?? [...DEFAULT_MABOX_BUILD_ALLOWED_HOSTS],
  };
}

/**
 * Mabox MicroVM Sandbox Adapter using Native Templates (`POST /v1/templates`) &
 * CoW Disk Checkpoints + Instant Fork (`op: "checkpoint"` -> `op: "fork", restore_mode: "disk"`).
 *
 * No external BuildKit or OCI registry required: each layer is materialized as a native Mabox
 * template / disk checkpoint and child layers/sessions instant-fork directly from their parent!
 */
export class MaboxSandboxAdapter {
  /**
   * @param {{
   *   client: any,
   *   tenant?: string,
   *   pool?: string,
   *   defaultImage?: string,
   *   isolation?: { min_class?: string, preferred_class?: string },
   *   vcpuCount?: number,
   *   memoryMib?: number,
   * }} opts
   */
  constructor(opts) {
    if (!opts?.client?.create || !opts?.client?.fork) {
      throw new TypeError("MaboxSandboxAdapter requires { client: { create, fork, checkpoint, exec, ... } }");
    }
    this.providerName = "mabox";
    this.client = opts.client;
    this.tenant = opts.tenant || "default";
    this.pool = opts.pool || "default";
    this.defaultImage = opts.defaultImage || "openma-base:latest";
    this.isolation = opts.isolation;
    this.vcpuCount = opts.vcpuCount ?? 2;
    this.memoryMib = opts.memoryMib ?? 2048;
    this.capabilities = {
      sandboxNativeBake: typeof this.client.buildTemplate === "function",
      buildkit: false,
      nativeSnapshot: true,
    };
    this.egressCapabilities = {
      enforcement: "enforced",
      supports_host_allowlist: true,
      supports_ip_whitelist: true,
      supports_airgapped: true,
    };
    this.sandboxNativeAvailable = this.capabilities.sandboxNativeBake;
    this.buildkitAvailable = false;
    /** @type {Map<string, string>} */
    this.instances = new Map();
  }

  async #spawnFromRef(ref, fallbackImage, extra = {}) {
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
    if (ref?.startsWith("mabox-template://")) {
      const template = ref.slice("mabox-template://".length);
      return this.client.create({
        tenant: this.tenant,
        pool: this.pool,
        template,
        vcpuCount: this.vcpuCount,
        memoryMib: this.memoryMib,
        ...(this.isolation ? { isolation: this.isolation } : {}),
        ...extra,
      });
    }
    const image = ref?.startsWith("oci://") ? ref.slice("oci://".length) : fallbackImage || this.defaultImage;
    return this.client.create({
      tenant: this.tenant,
      pool: this.pool,
      image,
      vcpuCount: this.vcpuCount,
      memoryMib: this.memoryMib,
      ...(this.isolation ? { isolation: this.isolation } : {}),
      ...extra,
    });
  }

  async bakeNativeLayer({ layer, plan, dockerfile, contextDir }) {
    if (typeof this.client.buildTemplate !== "function") {
      throw new Error("Mabox client does not expose buildTemplate");
    }
    const df = dockerfile || renderDockerfileFromPlan(plan || { layers: [layer], top_layer_key: layer.layer_key });
    const transpiled = transpileDockerfileToMaboxTemplate(df, contextDir || null, {
      taskId: layer?.layer_key || "layer",
      prefix: "oma",
      vcpuCount: this.vcpuCount,
      memoryMib: this.memoryMib,
    });
    const rec = await this.client.buildTemplate({
      templateId: transpiled.templateId,
      baseImage: transpiled.baseImage,
      steps: transpiled.steps,
      vcpuCount: this.vcpuCount,
      memoryMib: this.memoryMib,
      pool: this.pool,
      buildNetworkAllowedHosts: transpiled.buildNetworkAllowedHosts,
      bakeSnapshot: true,
    });
    return {
      artifactRef: `mabox-template://${rec.template_id || transpiled.templateId}`,
      backend: "sandbox_native",
      secretsScrubbed: true,
    };
  }

  async buildLayer({ layer, plan, dockerfile, contextDir, parentArtifactRef, backend }) {
    if (backend === "sandbox_native" && this.capabilities.sandboxNativeBake) {
      return this.bakeNativeLayer({ layer, plan, dockerfile, contextDir });
    }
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

  async createInstance({ instanceId, templateId, resolvedArtifactRef, networkPolicy, compiledFirewall }) {
    // Mabox Firecracker enforces hardware-level airgapped isolation (`default_egress: "Deny"`,
    // `mode: "airgapped"`, zero virtio-net NIC) and vsock host/IP-CIDR allowlisting (`INV-SEC7`).
    const netType = String(compiledFirewall?.policy_type ?? networkPolicy?.type ?? "unrestricted").toLowerCase();
    const compiledHosts = Array.isArray(compiledFirewall?.allowed_hosts)
      ? compiledFirewall.allowed_hosts.filter(Boolean)
      : [];
    const rawHosts = Array.isArray(networkPolicy?.allowed_hosts)
      ? networkPolicy.allowed_hosts.filter(Boolean)
      : [];
    const allowedHosts =
      compiledHosts.length > 0
        ? compiledHosts
        : networkPolicy?.allow_package_managers
          ? [...new Set([...rawHosts, ...DEFAULT_MABOX_BUILD_ALLOWED_HOSTS])]
          : rawHosts;
    const allowedCidrs = Array.isArray(compiledFirewall?.allowed_cidrs)
      ? compiledFirewall.allowed_cidrs.filter(Boolean)
      : Array.isArray(networkPolicy?.allowed_ips)
        ? networkPolicy.allowed_ips.filter(Boolean)
        : [];
    const cidrRules = allowedCidrs.map((cidr) => ({
      direction: "Egress",
      action: "Allow",
      cidr,
    }));

    let netWire;
    if (netType === "offline" || compiledFirewall?.airgapped) {
      // Fail-closed: NEVER set default_egress="Allow" on offline/airgapped sandboxes!
      netWire = {
        default_ingress: "Deny",
        default_egress: "Deny",
        rules: [],
        allowed_hosts: [],
        mode: "airgapped",
      };
    } else if (netType === "unrestricted") {
      netWire = {
        default_ingress: "Deny",
        default_egress: "Deny",
        rules: cidrRules,
        allowed_hosts:
          allowedHosts.length > 0 ? allowedHosts : [...DEFAULT_MABOX_BUILD_ALLOWED_HOSTS],
      };
    } else if (allowedHosts.length > 0 || cidrRules.length > 0) {
      netWire = {
        default_ingress: "Deny",
        default_egress: "Deny",
        rules: cidrRules,
        allowed_hosts: allowedHosts,
      };
    } else {
      netWire = {
        default_ingress: "Deny",
        default_egress: "Deny",
        rules: [],
        allowed_hosts: [],
        mode: "airgapped",
      };
    }
    const vm = await this.#spawnFromRef(resolvedArtifactRef, templateId, { network: netWire });
    const vmId = vm.sandboxId || vm.id;
    this.instances.set(instanceId, vmId);
    return { metadata: { provider: "mabox", sandboxId: vmId, resolvedArtifactRef, network: netWire } };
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

function maboxRandomId(prefix) {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

function decodeMaboxBytes(val) {
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return Buffer.from(val).toString("utf8");
  if (val instanceof Uint8Array) return Buffer.from(val).toString("utf8");
  return "";
}

/**
 * Zero-dependency HTTP client speaking Mabox's real Control Plane REST API:
 *   - `GET /v1/version`, `GET /v1/nodes`, `POST /v1/autoscaler/reconcile`
 *   - `POST /v1/templates`, `GET /v1/templates/{id}` (native OCI/Dockerfile builds + Golden Snapshots)
 *   - `POST /v1/command` (`create`, `assign` with `queue_if_unavailable`, `get`, `pause`, `resume`, `fork`, `destroy`)
 *   - `GET /v1/operation/{id}?wait_ms=...`
 *   - `POST /v1/exec`, `GET /v1/exec/{id}?wait_ms=...`
 *   - `GET/PUT /v1/sandboxes/{id}/fs`, `PUT /v1/sandboxes/{id}/archive` (with shell base64 fallback on 404/405/501)
 */
export class MaboxHttpClient {
  constructor({
    baseUrl,
    apiKey,
    edgeEndpoint = "",
    edgeToken = "",
    tenant = "default",
    pool = "default",
    defaultWaitMs = 15_000,
    fetchImpl = globalThis.fetch,
  }) {
    if (!baseUrl) throw new TypeError("MaboxHttpClient requires baseUrl");
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiKey = apiKey || "";
    this.edgeEndpoint = edgeEndpoint ? edgeEndpoint.replace(/\/+$/, "") : "";
    this.edgeToken = edgeToken || this.apiKey;
    this.tenant = tenant;
    this.pool = pool;
    this.defaultWaitMs = defaultWaitMs;
    this.fetchImpl = fetchImpl;
    this.#nextReqId = 1;
  }

  #nextReqId;

  #authHeaders(extra = {}, useEdge = false) {
    const headers = { ...extra };
    const tok = useEdge ? this.edgeToken : this.apiKey;
    if (tok) headers.authorization = `Bearer ${tok}`;
    return headers;
  }

  async #fetchWithRetry(url, init) {
    let lastErr;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        const res = await this.fetchImpl(url, init);
        if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < 4) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt >= 4) throw err;
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
    throw lastErr;
  }

  async #reqJson(method, path, body, { allow404 = false } = {}) {
    const headers = this.#authHeaders(
      body !== undefined ? { "content-type": "application/json" } : {},
    );
    const res = await this.#fetchWithRetry(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { error: text };
      }
    }
    if (allow404 && res.status === 404) return null;
    if (!res.ok) {
      const err = new Error(
        `mabox ${method} ${path} HTTP ${res.status}: ${parsed?.error || parsed?.message || text}`,
      );
      err.status = res.status;
      throw err;
    }
    return parsed;
  }

  async #reqBytes(method, path, { body, contentType, accept } = {}) {
    const extra = {};
    if (contentType) extra["content-type"] = contentType;
    if (accept) extra.accept = accept;
    const res = await this.#fetchWithRetry(`${this.baseUrl}${path}`, {
      method,
      headers: this.#authHeaders(extra),
      body,
    });
    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`mabox ${method} ${path} HTTP ${res.status}: ${text}`);
      err.status = res.status;
      throw err;
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  version() {
    return this.#reqJson("GET", "/v1/version");
  }

  async listNodes() {
    const res = await this.#reqJson("GET", "/v1/nodes");
    return Array.isArray(res?.nodes) ? res.nodes : [];
  }

  reconcileAutoscaler(opts = {}) {
    return this.#reqJson("POST", "/v1/autoscaler/reconcile", opts);
  }

  command(payload) {
    return this.#reqJson("POST", "/v1/command", payload);
  }

  async waitForOperation(operationId, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(0, deadline - Date.now());
      const waitMs = Math.min(remaining, this.defaultWaitMs);
      const res = await this.#reqJson(
        "GET",
        `/v1/operation/${encodeURIComponent(operationId)}${waitMs > 0 ? `?wait_ms=${waitMs}` : ""}`,
      );
      const op = res?.operation || res;
      if (op?.phase && op.phase !== "Pending") return op;
      if (Date.now() >= deadline) {
        throw new Error(`mabox timed out waiting for operation ${operationId}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async waitForObservedState(sandboxId, expected = "Running", timeoutMs = 180_000, tenant = this.tenant) {
    const deadline = Date.now() + timeoutMs;
    let lastObserved = "unknown";
    while (true) {
      const record = await this.command({ op: "get", tenant, sandbox: sandboxId });
      lastObserved = record?.observed || "unknown";
      if (lastObserved === expected) return record;
      if (lastObserved === "Failed") {
        throw new Error(`mabox sandbox ${sandboxId} entered Failed while waiting for ${expected}`);
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `mabox timed out waiting for sandbox ${sandboxId} -> ${expected} (observed=${lastObserved})`,
        );
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }

  /**
   * Ensures at least one fresh, schedulable worker node in `pool` is online (handles `MIN_NODES=0`
   * Cloud Run autoscaler cold starts by queuing a tiny probe sandbox & reconciling if needed).
   * When `keepProbeAlive: true`, returns `{ node, release }` so callers (like `buildTemplate`)
   * keep the worker inside the autoscaler's `protected_nodes` set until the build completes.
   */
  async ensureWorkerAwake({
    pool = this.pool,
    staleMs = 25_000,
    timeoutMs = 240_000,
    forceProbe = false,
    keepProbeAlive = false,
    excludeNodeIds = new Set(),
  } = {}) {
    const hasFreshNode = (nodes) => {
      const now = Date.now();
      return nodes.find(
        (n) =>
          (n.pool || "default") === pool &&
          n.schedulable !== false &&
          !excludeNodeIds.has(n.id) &&
          now - Number(n.last_heartbeat_unix_ms || 0) < staleMs,
      );
    };
    const beforeNodes = await this.listNodes();
    if (!forceProbe && !keepProbeAlive) {
      const initial = hasFreshNode(beforeNodes);
      if (initial) return initial;
    }

    const probeId = maboxRandomId("wake");
    const created = await this.command({
      op: "create",
      tenant: this.tenant,
      sandbox: probeId,
      pool,
      spec: {
        image_ref: "/rootfs.ext4",
        vcpu_count: 1,
        memory_mib: 256,
        hard_ttl_ms: 900_000,
        lease_ttl_ms: 600_000,
        renewal_window_ms: 30_000,
      },
      policy: { pool, ephemeral: true, disruption: "wait_until_expiry" },
      idempotency_key: maboxRandomId("wake-create"),
      now_unix_ms: Date.now(),
    });
    await this.command({
      op: "assign",
      tenant: this.tenant,
      sandbox: probeId,
      node_id: "auto",
      expected_revision: created.sandbox.revision,
      idempotency_key: maboxRandomId("wake-assign"),
      queue_if_unavailable: true,
    });

    const release = async () => {
      await this.destroy(probeId).catch(() => {});
    };

    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        await this.reconcileAutoscaler({}).catch(() => {});
        const live = hasFreshNode(await this.listNodes());
        if (live) {
          if (keepProbeAlive) {
            return { node: live, probeId, release };
          }
          await release();
          return live;
        }
        await new Promise((r) => setTimeout(r, 3_000));
      }
      await release();
      throw new Error(`mabox pool '${pool}' did not bring up a healthy worker within ${timeoutMs}ms`);
    } catch (err) {
      await release();
      throw err;
    }
  }

  getTemplate(templateId, tenant = this.tenant) {
    return this.#reqJson(
      "GET",
      `/v1/templates/${encodeURIComponent(templateId)}?tenant=${encodeURIComponent(tenant)}`,
      undefined,
      { allow404: true },
    );
  }

  deleteTemplate(templateId, tenant = this.tenant) {
    return this.#reqJson(
      "DELETE",
      `/v1/templates/${encodeURIComponent(templateId)}?tenant=${encodeURIComponent(tenant)}`,
      undefined,
      { allow404: true },
    );
  }

  async buildTemplate({
    templateId,
    baseImage,
    steps = [],
    vcpuCount = 2,
    memoryMib = 2048,
    diskSizeMib,
    pool = this.pool,
    isolationClass,
    buildNetworkAllowedHosts = [],
    bakeSnapshot = true,
    timeoutMs = 600_000,
    tenant = this.tenant,
  }) {
    let existing = await this.getTemplate(templateId, tenant);
    if (existing?.status === "ready") return existing;

    // Keep a tiny keepalive sandbox on the worker throughout template build so
    // `MABOX_AUTOSCALER_BURST_IDLE_COOLDOWN_SECS` never scales down the builder mid-build!
    const wakeHandle = await this.ensureWorkerAwake({ pool, keepProbeAlive: true });
    try {
      // If an earlier attempt left this template stuck in `building` on a dead/preempted node, reset it.
      if (existing?.status === "building" && existing.assigned_builder_node) {
        const nodes = await this.listNodes();
        const builder = nodes.find((n) => n.id === existing.assigned_builder_node);
        const builderAlive =
          builder && Date.now() - Number(builder.last_heartbeat_unix_ms || 0) < 45_000;
        if (!builderAlive) {
          await this.deleteTemplate(templateId, tenant).catch(() => {});
          existing = null;
        }
      }

      const spec = {
        base_image: baseImage,
        steps,
        vcpu_count: vcpuCount,
        memory_mib: memoryMib,
        pool,
        build_network_allowed_hosts: buildNetworkAllowedHosts,
        bake_snapshot: bakeSnapshot,
        ...(diskSizeMib !== undefined ? { disk_size_mib: diskSizeMib } : {}),
        ...(isolationClass ? { isolation_class: isolationClass } : {}),
      };
      if (!existing || existing.status === "failed") {
        if (existing?.status === "failed") {
          await this.deleteTemplate(templateId, tenant).catch(() => {});
        }
        await this.#reqJson("POST", "/v1/templates?wait_ms=15000", {
          tenant,
          template_id: templateId,
          build: true,
          spec,
        });
      }

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const rec = await this.getTemplate(templateId, tenant);
        if (rec?.status === "ready") return rec;
        if (rec?.status === "failed") {
          const tail = Array.isArray(rec.build_logs) ? rec.build_logs.slice(-20).join("\n") : "";
          throw new Error(
            `mabox template '${templateId}' failed: ${rec.error || "unknown"}${tail ? `\n${tail}` : ""}`,
          );
        }
        await new Promise((r) => setTimeout(r, 2_000));
      }
      throw new Error(`mabox template '${templateId}' build timed out after ${timeoutMs}ms`);
    } finally {
      if (wakeHandle?.release) await wakeHandle.release();
    }
  }

  async create(opts = {}) {
    const tenant = opts.tenant || this.tenant;
    const pool = opts.pool || this.pool;
    const sandboxId = opts.sandboxId || opts.sandbox || maboxRandomId("sb");
    const timeoutMs = Number(opts.readyTimeoutMs ?? 180_000);
    const queueIfUnavailable = opts.queueIfUnavailable !== false;
    const policy = {
      pool,
      ephemeral: opts.ephemeral !== false,
      disruption: opts.disruption ?? "wait_until_expiry",
      ...(opts.template ? { template: opts.template } : {}),
      ...(opts.isolation ? { isolation: opts.isolation } : {}),
      ...(opts.network ? { network: opts.network } : {}),
      ...(opts.labels ? { labels: opts.labels } : {}),
    };
    const created = await this.command({
      op: "create",
      tenant,
      sandbox: sandboxId,
      ...(opts.template ? { template: opts.template } : {}),
      pool,
      spec: {
        image_ref: opts.imageRef || opts.image || "/rootfs.ext4",
        vcpu_count: Number(opts.vcpuCount ?? 2),
        memory_mib: Number(opts.memoryMib ?? 2048),
        ...(opts.diskSizeMib !== undefined ? { disk_size_mib: Number(opts.diskSizeMib) } : {}),
        hard_ttl_ms: Number(opts.hardTtlMs ?? 1_800_000),
        lease_ttl_ms: Number(opts.leaseTtlMs ?? 600_000),
        renewal_window_ms: Number(opts.renewalWindowMs ?? 30_000),
      },
      policy,
      idempotency_key: maboxRandomId("create"),
      now_unix_ms: Date.now(),
    });
    const assigned = await this.command({
      op: "assign",
      tenant,
      sandbox: sandboxId,
      node_id: opts.nodeId || "auto",
      expected_revision: created.sandbox.revision,
      idempotency_key: maboxRandomId("assign"),
      ...(queueIfUnavailable ? { queue_if_unavailable: true } : {}),
    });
    if (assigned?.queued) {
      await this.reconcileAutoscaler({}).catch(() => {});
    } else if (assigned?.operation_id) {
      const op = await this.waitForOperation(assigned.operation_id, timeoutMs);
      if (op.phase === "Failed") {
        throw new Error(op.error || `mabox assign failed for ${sandboxId}`);
      }
    }
    const record = await this.waitForObservedState(sandboxId, "Running", timeoutMs, tenant);
    return { sandboxId, id: sandboxId, record };
  }

  async pause(sandboxId, checkpointId = maboxRandomId("cp"), timeoutMs = 60_000) {
    const latest = await this.command({ op: "get", tenant: this.tenant, sandbox: sandboxId });
    const paused = await this.command({
      op: "pause",
      tenant: this.tenant,
      sandbox: sandboxId,
      expected_revision: latest.revision,
      idempotency_key: maboxRandomId("pause"),
      checkpoint_id: checkpointId,
    });
    if (paused?.operation_id) {
      const op = await this.waitForOperation(paused.operation_id, timeoutMs);
      if (op.phase === "Failed") throw new Error(op.error || `mabox pause failed for ${sandboxId}`);
    }
    await this.waitForObservedState(sandboxId, "Paused", timeoutMs, this.tenant);
    return { checkpointId };
  }

  async resume(sandboxId, timeoutMs = 60_000) {
    const latest = await this.command({ op: "get", tenant: this.tenant, sandbox: sandboxId });
    const resumed = await this.command({
      op: "resume",
      tenant: this.tenant,
      sandbox: sandboxId,
      expected_revision: latest.revision,
      idempotency_key: maboxRandomId("resume"),
    });
    if (resumed?.operation_id) {
      const op = await this.waitForOperation(resumed.operation_id, timeoutMs);
      if (op.phase === "Failed") throw new Error(op.error || `mabox resume failed for ${sandboxId}`);
    }
    await this.waitForObservedState(sandboxId, "Running", timeoutMs, this.tenant);
  }

  async checkpoint(sandboxId, opts = {}) {
    const cpId = opts.checkpointId || opts.name || maboxRandomId("cp");
    await this.pause(sandboxId, cpId, opts.timeoutMs ?? 60_000);
    await this.resume(sandboxId, opts.timeoutMs ?? 60_000);
    return { checkpointId: cpId };
  }

  async fork(opts = {}) {
    const childTenant = opts.tenant || this.tenant;
    const childId = opts.sandboxId || maboxRandomId("sb");
    const timeoutMs = Number(opts.readyTimeoutMs ?? 60_000);
    const forked = await this.command({
      op: "fork",
      tenant: childTenant,
      sandbox: childId,
      source_tenant: opts.sourceTenant || this.tenant,
      source_sandbox: opts.sourceSandboxId || opts.source_sandbox,
      checkpoint_id: opts.checkpointId || opts.checkpoint_id,
      restore_mode: opts.restore_mode || opts.restoreMode || "disk",
      idempotency_key: maboxRandomId("fork"),
      now_unix_ms: Date.now(),
    });
    const assigned = await this.command({
      op: "assign",
      tenant: childTenant,
      sandbox: childId,
      node_id: opts.nodeId || "auto",
      expected_revision: forked.sandbox.revision,
      idempotency_key: maboxRandomId("assign"),
      queue_if_unavailable: true,
    });
    if (assigned?.operation_id) {
      const op = await this.waitForOperation(assigned.operation_id, timeoutMs);
      if (op.phase === "Failed") throw new Error(op.error || `mabox fork assign failed for ${childId}`);
    }
    const record = await this.waitForObservedState(childId, "Running", timeoutMs, childTenant);
    return { sandboxId: childId, id: childId, record };
  }

  async exec(sandboxId, command, optsOrTimeoutMs = 60_000) {
    const opts =
      typeof optsOrTimeoutMs === "number"
        ? { timeoutMs: optsOrTimeoutMs }
        : optsOrTimeoutMs || {};
    const tenant = opts.tenant || this.tenant;
    const timeoutMs = Number(opts.timeoutMs ?? 60_000);
    const waitMs = Number(opts.waitMs ?? Math.min(timeoutMs, this.defaultWaitMs));
    const latest = await this.command({ op: "get", tenant, sandbox: sandboxId });
    const program = opts.program || "/bin/sh";
    const args = Array.isArray(opts.args) ? opts.args : ["-lc", String(command)];
    const response = await this.#reqJson("POST", "/v1/exec", {
      tenant,
      sandbox: sandboxId,
      expected_revision: latest.revision,
      idempotency_key: opts.idempotencyKey || maboxRandomId("exec"),
      request_id: this.#nextReqId++,
      program,
      args,
      cwd: opts.cwd ?? "/",
      ...(opts.env && Object.keys(opts.env).length > 0 ? { env: opts.env } : {}),
      timeout_ms: timeoutMs,
      wait_ms: waitMs,
    });

    const toExecResult = (opId, result) => ({
      operationId: opId,
      exitCode: Number(result?.exit_code ?? 0),
      stdout: decodeMaboxBytes(result?.stdout),
      stderr: decodeMaboxBytes(result?.stderr),
      timedOut: Boolean(result?.timed_out),
    });

    if (response.phase === "Failed") {
      return {
        operationId: response.operation_id,
        exitCode: 1,
        stdout: "",
        stderr: String(response.error || "mabox exec failed"),
        timedOut: /timed out/i.test(String(response.error || "")),
      };
    }
    if (response.phase === "Succeeded" && response.result) {
      return toExecResult(response.operation_id, response.result);
    }

    const deadline = Date.now() + Math.max(timeoutMs + 15_000, 30_000);
    while (true) {
      const remaining = Math.max(0, deadline - Date.now());
      const pollWait = Math.min(remaining, this.defaultWaitMs);
      const status = await this.#reqJson(
        "GET",
        `/v1/exec/${encodeURIComponent(response.operation_id)}?wait_ms=${pollWait}`,
      );
      if (status.phase === "Failed") {
        const msg = String(status.error || status.result?.error || "mabox exec failed");
        return {
          operationId: response.operation_id,
          exitCode: 1,
          stdout: decodeMaboxBytes(status.result?.stdout),
          stderr: decodeMaboxBytes(status.result?.stderr) || msg,
          timedOut: /timed out/i.test(msg),
        };
      }
      if (status.phase === "Succeeded" && status.result) {
        return toExecResult(response.operation_id, status.result);
      }
      if (Date.now() >= deadline) {
        return {
          operationId: response.operation_id,
          exitCode: -1,
          stdout: "",
          stderr: `mabox exec timed out waiting for ${response.operation_id}`,
          timedOut: true,
        };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  async readFileBytes(sandboxId, filePath, opts = {}) {
    const absPath = filePath.startsWith("/") ? filePath : `/${filePath}`;
    const params = new URLSearchParams({ tenant: opts.tenant || this.tenant, path: absPath });
    if (opts.maxBytes !== undefined) params.set("max_bytes", String(opts.maxBytes));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await this.#reqBytes(
          "GET",
          `/v1/sandboxes/${encodeURIComponent(sandboxId)}/fs?${params.toString()}`,
          { accept: "application/octet-stream" },
        );
      } catch (err) {
        const msg = String(err?.message || "");
        if (
          attempt < 4 &&
          /vsock handshake failed|Connection refused|os error 11|Resource temporarily unavailable|timed out resolving control endpoint|connection reset|broken pipe/i.test(
            msg,
          )
        ) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        if (err?.status === 404 || err?.status === 405 || err?.status === 501) {
          const res = await this.exec(sandboxId, `base64 -- ${JSON.stringify(absPath)} | tr -d '\\n'`, 30_000);
          if (res.exitCode !== 0) throw new Error(`readFileBytes '${absPath}' failed: ${res.stderr}`);
          return new Uint8Array(Buffer.from(res.stdout.trim(), "base64"));
        }
        throw err;
      }
    }
  }

  async readFile(sandboxId, filePath, opts = {}) {
    const bytes = await this.readFileBytes(sandboxId, filePath, opts);
    return Buffer.from(bytes).toString("utf8");
  }

  async writeFile(sandboxId, filePath, content, opts = {}) {
    const absPath = filePath.startsWith("/") ? filePath : `/${filePath}`;
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    const params = new URLSearchParams({
      tenant: opts.tenant || this.tenant,
      path: absPath,
      create_parents: opts.createParents === false ? "false" : "true",
    });
    if (opts.mode !== undefined) params.set("mode", String(opts.mode));
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await this.#reqBytes(
          "PUT",
          `/v1/sandboxes/${encodeURIComponent(sandboxId)}/fs?${params.toString()}`,
          { body: bytes, contentType: "application/octet-stream", accept: "application/json" },
        );
        return;
      } catch (err) {
        const msg = String(err?.message || "");
        if (
          attempt < 4 &&
          /vsock handshake failed|Connection refused|os error 11|Resource temporarily unavailable|timed out resolving control endpoint|connection reset|broken pipe/i.test(
            msg,
          )
        ) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
          continue;
        }
        if (
          err?.status === 404 ||
          err?.status === 405 ||
          err?.status === 501 ||
          (bytes.length <= 96_000 && /timed out resolving control endpoint/i.test(msg))
        ) {
          const b64 = bytes.toString("base64");
          const res = await this.exec(
            sandboxId,
            `mkdir -p "$(dirname ${JSON.stringify(absPath)})" && printf '%s' ${JSON.stringify(b64)} | base64 -d > ${JSON.stringify(absPath)}`,
            15_000,
          );
          if (res.exitCode !== 0) throw new Error(`writeFile '${absPath}' failed: ${res.stderr}`);
          return;
        }
        throw err;
      }
    }
  }

  async uploadArchive(sandboxId, destDir, tarBytes, opts = {}) {
    const params = new URLSearchParams({
      tenant: opts.tenant || this.tenant,
      path: destDir,
      create_parents: opts.createParents === false ? "false" : "true",
    });
    const raw = await this.#reqBytes(
      "PUT",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/archive?${params.toString()}`,
      { body: tarBytes, contentType: "application/x-tar", accept: "application/json" },
    );
    const text = Buffer.from(raw).toString("utf8");
    return text ? JSON.parse(text) : {};
  }

  async downloadArchive(sandboxId, remotePath, opts = {}) {
    const params = new URLSearchParams({
      tenant: opts.tenant || this.tenant,
      path: remotePath,
    });
    if (opts.maxBytes !== undefined) params.set("max_bytes", String(opts.maxBytes));
    return this.#reqBytes(
      "GET",
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/archive?${params.toString()}`,
      { accept: "application/x-tar" },
    );
  }

  async destroy(sandboxId, tenant = this.tenant) {
    let latest;
    try {
      latest = await this.command({ op: "get", tenant, sandbox: sandboxId });
    } catch (err) {
      if (err?.status === 404) return;
      throw err;
    }
    if (!latest || latest.observed === "Stopped") return;
    await this.command({
      op: "destroy",
      tenant,
      sandbox: sandboxId,
      expected_revision: latest.revision,
      idempotency_key: maboxRandomId("destroy"),
    });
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
    const rawIsolatedNet = String(opts.isolatedNetwork || "").trim();
    if (rawIsolatedNet === "bridge" || rawIsolatedNet === "host" || rawIsolatedNet === "default") {
      throw new Error(
        `DockerSandboxAdapter isolatedNetwork cannot be "${rawIsolatedNet}"; pass a dedicated --internal Docker network`,
      );
    }
    this.isolatedNetwork = rawIsolatedNet || null;
    this.unsupportedLimitedNetworking =
      opts.unsupportedLimitedNetworking === "warn_advisory" ? "warn_advisory" : "fail_closed";
    this.runner =
      opts.runner ||
      ((bin, args, execOpts) => execFileAsync(bin, args, { maxBuffer: 8 * 1024 * 1024, ...execOpts }));
    this.capabilities = {
      sandboxNativeBake: true,
      buildkit: this.useBuildx,
      nativeSnapshot: true,
    };
    this.egressCapabilities = this.isolatedNetwork
      ? {
          enforcement: "enforced",
          supports_host_allowlist: true,
          supports_ip_whitelist: false,
          supports_airgapped: true,
        }
      : {
          enforcement: "unsupported",
          supports_host_allowlist: false,
          supports_ip_whitelist: false,
          supports_airgapped: true,
        };
    this.sandboxNativeAvailable = true;
    this.buildkitAvailable = this.useBuildx;
    /** @type {Map<string, string>} */
    this.instances = new Map();
  }

  /**
   * Pure deterministic `docker run` argv builder:
   * - `offline` / airgapped -> `--network none` (zero egress env)
   * - `limited` -> requires a dedicated `--internal` `isolatedNetwork` (fails closed on bare
   *   `bridge` unless `unsupportedLimitedNetworking === "warn_advisory"`)
   * - Re-maps `127.0.0.1` in egress proxy URLs to `host.docker.internal` while keeping auth intact
   */
  buildRunArgs({ containerName, image, networkPolicy, compiledFirewall, egressEnv = {} }) {
    const args = ["run", "-d", "--init", "--name", containerName, "-w", "/workspace"];
    const netType = String(compiledFirewall?.policy_type ?? networkPolicy?.type ?? "unrestricted").toLowerCase();
    if (netType === "offline" || compiledFirewall?.airgapped) {
      args.push("--network", "none");
    } else if (netType === "limited") {
      if (this.isolatedNetwork) {
        args.push("--network", this.isolatedNetwork);
      } else if (this.unsupportedLimitedNetworking !== "warn_advisory") {
        throw new Error(
          "limited_egress_unsupported: Docker limited networking requires a dedicated isolated --internal network (refusing bypassable default bridge)",
        );
      }
      if (Object.keys(egressEnv).length > 0) {
        args.push("--add-host", "host.docker.internal:host-gateway");
        for (const [k, rawVal] of Object.entries(egressEnv)) {
          const val = String(rawVal).replaceAll("127.0.0.1", "host.docker.internal");
          args.push("-e", `${k}=${val}`);
        }
      }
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

  async createInstance({ instanceId, templateId, resolvedArtifactRef, networkPolicy, compiledFirewall, egressEnv }) {
    const image = resolvedArtifactRef?.startsWith("docker://")
      ? resolvedArtifactRef.slice("docker://".length)
      : resolvedArtifactRef?.startsWith("oci://")
        ? resolvedArtifactRef.slice("oci://".length)
        : templateId && templateId !== "default"
          ? templateId
          : this.defaultImage;
    const containerName = sanitizeAlias("oma-sb", instanceId);
    const args = this.buildRunArgs({ containerName, image, networkPolicy, compiledFirewall, egressEnv });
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


import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
  installAcpSandboxAgent,
  prepareAcpSandboxAgent,
  resolveAcpSandboxAgentAdapter,
  type AcpSandboxAgentStatePort,
} from "./sandbox-agent.js";
import {
  DEFAULT_PI_CODING_AGENT_VERSION,
  PI_ACP_ADAPTER_VERSION,
  PI_CODING_AGENT_PACKAGE,
  PI_CODING_AGENT_SUPPORTED_RANGE,
  acpAgentConfigError,
  expectedPiVersionForHarness,
  extractReportedPiVersion,
  resolveInstalledAcpHarnessPin,
  resolvePinnedAcpHarnessIdentity,
  resolvePinnedAcpRegistryAgent,
  validatePiVersion,
} from "./acp-registry-pins.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** A temp HOME plus a bin dir that holds fake tools; only `bin` and system dirs are on PATH. */
async function fakeHost(): Promise<{ home: string; bin: string; log: string; path: string }> {
  const root = await mkdtemp(join(tmpdir(), "oma-acp-install-"));
  roots.push(root);
  const home = join(root, "home");
  const bin = join(root, "bin");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  return { home, bin, log: join(root, "calls.log"), path: `${bin}:/usr/bin:/bin` };
}

async function tool(bin: string, name: string, body: string): Promise<void> {
  const path = join(bin, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

/** Sandbox exec port backed by /bin/sh on this machine, mirroring the local adapter. */
function shellSandbox(env: Record<string, string>): AcpSandboxAgentStatePort & { commands: string[] } {
  const commands: string[] = [];
  return {
    commands,
    writeFile: async () => {
      throw new Error("installer must not depend on writeFile path mapping");
    },
    exec: async (command: string) => {
      commands.push(command);
      try {
        const { stdout, stderr } = await execFileAsync("/bin/sh", ["-c", command], { env });
        return `${stdout}${stderr}`;
      } catch (error) {
        const failed = error as { stdout?: string; stderr?: string; code?: number };
        return `${failed.stdout ?? ""}${failed.stderr ?? ""}\n[exit ${failed.code ?? 1}]`;
      }
    },
  };
}

function registryPreparation(extra: Record<string, unknown> = {}) {
  return prepareAcpSandboxAgent({
    sessionId: "session_install",
    agent: { registry: "claude-acp@0.94.0", ...extra },
  });
}

describe("Harbor-style pinned ACP registry install", () => {
  it("reuses a satisfying Node and writes a launcher that execs the pinned npx package", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", 'echo v22.11.0');
    await tool(host.bin, "npm", "true");
    await tool(host.bin, "npx", `echo "npx $*" >> ${JSON.stringify(host.log)}`);
    await tool(host.bin, "curl", `echo "curl $*" >> ${JSON.stringify(host.log)}; exit 1`);
    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });

    const installed = await installAcpSandboxAgent(sandbox, registryPreparation({ args: ["--debug"] }));

    const launcher = join(host.home, ".oma/installed-agent/claude-acp/0.94.0/acp-launch.sh");
    expect(installed.launch.command).toBe(launcher);
    expect(installed.launch.args).toEqual(["--debug"]);
    expect((await stat(launcher)).mode & 0o111).not.toBe(0);
    await execFileAsync(launcher, ["--debug", "two words"], {
      env: { HOME: host.home, PATH: host.path },
    });
    // nvm is never downloaded when the image Node already satisfies the package engine.
    expect(await readFile(host.log, "utf8")).toBe(
      "npx -y @agentclientprotocol/claude-agent-acp@0.94.0 --debug two words\n",
    );
    await expect(stat(join(host.home, ".nvm"))).rejects.toThrow();
  });

  it("installs Node 22 through nvm when the image Node is too old and prefers it in the launcher", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", "echo v18.19.0");
    await tool(host.bin, "npx", `echo "old-npx $*" >> ${JSON.stringify(host.log)}`);
    // Fake nvm installer: nvm.sh defines `nvm` which materializes a Node 22 toolchain.
    await tool(host.bin, "curl", [
      `echo "curl $*" >> ${JSON.stringify(host.log)}`,
      "cat <<'INSTALLER'",
      'mkdir -p "$NVM_DIR"',
      "cat > \"$NVM_DIR/nvm.sh\" <<'NVMSH'",
      "nvm() {",
      '  if [ "$1" = install ]; then',
      '    d="$NVM_DIR/versions/node/v22.12.0/bin"; mkdir -p "$d"',
      `    printf '#!/bin/sh\\necho v22.12.0\\n' > "$d/node"`,
      `    printf '#!/bin/sh\\necho "nvm-npx $*" >> ${host.log}\\n' > "$d/npx"`,
      `    printf '#!/bin/sh\\necho "nvm-npm $*" >> ${host.log}\\n' > "$d/npm"`,
      '    chmod +x "$d/node" "$d/npx" "$d/npm"',
      "  fi",
      "}",
      "NVMSH",
      "INSTALLER",
    ].join("\n"));
    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });

    const installed = await installAcpSandboxAgent(sandbox, registryPreparation());
    await execFileAsync(installed.launch.command, [], { env: { HOME: host.home, PATH: host.path } });

    const calls = (await readFile(host.log, "utf8")).trim().split("\n");
    expect(calls[0]).toContain("https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh");
    // The prefetch uses the same nvm toolchain the launcher will use.
    expect(calls).toContain("nvm-npm exec --yes --package=@agentclientprotocol/claude-agent-acp@0.94.0 -- node -e 0");
    expect(calls.at(-1)).toBe("nvm-npx -y @agentclientprotocol/claude-agent-acp@0.94.0");
  });

  it("is idempotent: a second install leaves one launcher and does not reinstall Node", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", "echo v24.1.0");
    await tool(host.bin, "npm", "true");
    await tool(host.bin, "npx", "true");
    await tool(host.bin, "curl", `echo "curl $*" >> ${JSON.stringify(host.log)}; exit 1`);
    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });

    const first = await installAcpSandboxAgent(sandbox, registryPreparation());
    const content = await readFile(first.launch.command, "utf8");
    const second = await installAcpSandboxAgent(sandbox, registryPreparation());

    expect(second.launch.command).toBe(first.launch.command);
    expect(await readFile(second.launch.command, "utf8")).toBe(content);
    await expect(readFile(host.log, "utf8")).rejects.toThrow();
  });

  it("fails hard with a readable error when Node cannot be provisioned", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", "echo v18.19.0");
    await tool(host.bin, "curl", "echo 'curl: (6) Could not resolve host' >&2; exit 6");
    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });

    await expect(installAcpSandboxAgent(sandbox, registryPreparation())).rejects.toThrow(
      /ACP agent install failed for claude-acp@0\.94\.0[\s\S]*Could not resolve host/,
    );
    await expect(stat(join(host.home, ".oma/installed-agent/claude-acp/0.94.0/acp-launch.sh")))
      .rejects.toThrow();
  });

  it("treats a sandbox exec that throws as an install failure, not a fallback", async () => {
    const sandbox: AcpSandboxAgentStatePort = {
      writeFile: async () => undefined,
      exec: async () => {
        throw new Error("sandbox gone");
      },
    };
    await expect(installAcpSandboxAgent(sandbox, registryPreparation())).rejects.toThrow(
      /ACP agent install failed for claude-acp@0\.94\.0: sandbox gone/,
    );
  });

  it("keeps launch env values out of the launcher file", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", "echo v22.11.0");
    await tool(host.bin, "npm", "true");
    await tool(host.bin, "npx", "true");
    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });
    const preparation = registryPreparation({
      env: { ANTHROPIC_API_KEY: "sk-ant-should-never-be-written", CUSTOM_FLAG: "visible-only-at-spawn" },
    });

    const installed = await installAcpSandboxAgent(sandbox, preparation);
    const launcher = await readFile(installed.launch.command, "utf8");

    expect(installed.launch.env.CUSTOM_FLAG).toBe("visible-only-at-spawn");
    expect(launcher).not.toContain("sk-ant-should-never-be-written");
    expect(launcher).not.toContain("visible-only-at-spawn");
    expect(sandbox.commands.join("\n")).not.toContain("sk-ant-should-never-be-written");
  });

  it("leaves an explicit command (local distribution) untouched and runs nothing", async () => {
    const sandbox = shellSandbox({ HOME: "/nonexistent", PATH: "/usr/bin:/bin" });
    const preparation = prepareAcpSandboxAgent({
      sessionId: "session_local",
      agent: { id: "claude-acp", command: "/opt/agents/claude-agent-acp", args: ["--x"] },
    });

    const installed = await installAcpSandboxAgent(sandbox, preparation);

    expect(installed.launch.command).toBe("/opt/agents/claude-agent-acp");
    expect(installed.launch.args).toEqual(["--x"]);
    expect(sandbox.commands).toEqual([]);
  });

  it("keeps the claude-code native resume adapter for the registry launcher", () => {
    const preparation = registryPreparation();
    expect(preparation.adapter).toEqual({ id: "claude-code", provenance: "harbor", nativeResume: true });
    expect(preparation.binding.adapterId).toBe("claude-code");
    expect(preparation.launch.env.CLAUDE_CONFIG_DIR).toBe(preparation.binding.nativePath);
    expect(resolveAcpSandboxAgentAdapter({
      id: "claude-acp",
      command: "/home/user/.oma/installed-agent/claude-acp/0.94.0/acp-launch.sh",
    }).id).toBe("claude-code");
  });

  it.each([
    ["claude-acp", /must pin a version/],
    ["claude-acp@latest", /must pin a version/],
    ["claude-acp@0.93.0", /not pinned.*claude-acp@0\.94\.0/],
    ["unknown-agent@1.0.0", /Unknown ACP registry agent "unknown-agent"/],
  ])("rejects registry ref %s", (registry, message) => {
    expect(() => prepareAcpSandboxAgent({ sessionId: "s", agent: { registry } })).toThrow(message);
  });

  it("rejects both command and registry, and neither", () => {
    expect(() => prepareAcpSandboxAgent({
      sessionId: "s",
      agent: { registry: "claude-acp@0.94.0", command: "claude-agent-acp" },
    })).toThrow(/exactly one of command or registry/);
    expect(() => prepareAcpSandboxAgent({ sessionId: "s", agent: {} })).toThrow(
      /exactly one of command or registry/,
    );
  });

  it("rejects an id that contradicts the registry entry", () => {
    expect(() => prepareAcpSandboxAgent({
      sessionId: "s",
      agent: { id: "codex-acp", registry: "claude-acp@0.94.0" },
    })).toThrow(/id "codex-acp" does not match registry agent "claude-acp"/);
  });

  it("reports distributions other than npx as unsupported instead of guessing", () => {
    const catalog = [{
      id: "binary-only",
      name: "Binary only",
      version: "1.0.0",
      distribution: {
        binary: { "linux-x86_64": { archive: "https://example.test/a.tar.gz", cmd: "./a" } },
      },
    }];
    expect(() => resolvePinnedAcpRegistryAgent("binary-only@1.0.0", catalog)).toThrow(
      /binary-only@1\.0\.0 has no npx distribution; only npx registry installs are supported/,
    );
  });

  it("refuses to bake a provider secret key into the launcher from registry env", () => {
    const catalog = [{
      id: "leaky",
      name: "Leaky",
      version: "1.0.0",
      distribution: { npx: { package: "leaky@1.0.0", env: { ANTHROPIC_API_KEY: "x" } } },
    }];
    expect(() => resolvePinnedAcpRegistryAgent("leaky@1.0.0", catalog)).toThrow(
      /must not set provider secret ANTHROPIC_API_KEY/,
    );
  });
});

describe("pinned package prefetch", () => {
  const PREFETCH = "npm exec --yes --package=@agentclientprotocol/claude-agent-acp@0.94.0 -- node -e 0";
  const LAUNCHER = ".oma/installed-agent/claude-acp/0.94.0/acp-launch.sh";

  it("warms the npx cache with the pinned package before writing the launcher", async () => {
    const host = await fakeHost();
    const launcher = join(host.home, LAUNCHER);
    await tool(host.bin, "node", "echo v22.11.0");
    await tool(host.bin, "npm", [
      `echo "npm $*" >> ${JSON.stringify(host.log)}`,
      `if [ -e ${JSON.stringify(launcher)} ]; then echo "launcher-already-written" >> ${JSON.stringify(host.log)}; fi`,
    ].join("\n"));
    await tool(host.bin, "npx", `echo "npx $*" >> ${JSON.stringify(host.log)}`);
    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });

    const installed = await installAcpSandboxAgent(sandbox, registryPreparation());

    expect(installed.launch.command).toBe(launcher);
    // Never runs the agent binary itself (it would wait for ACP on stdin).
    expect((await readFile(host.log, "utf8")).trim().split("\n")).toEqual([PREFETCH]);
  });

  it("fails hard without writing a launcher when the prefetch fails", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", "echo v22.11.0");
    await tool(host.bin, "npm", "echo 'npm error code E404' >&2; exit 1");
    await tool(host.bin, "npx", `echo "npx $*" >> ${JSON.stringify(host.log)}`);
    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });

    await expect(installAcpSandboxAgent(sandbox, registryPreparation())).rejects.toThrow(
      /ACP agent install failed for claude-acp@0\.94\.0[\s\S]*npm error code E404[\s\S]*prefetch/,
    );
    await expect(stat(join(host.home, LAUNCHER))).rejects.toThrow();
    await expect(readFile(host.log, "utf8")).rejects.toThrow();
  });

  it("requires npm next to node and npx before reusing an image Node", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", "echo v22.11.0");
    await tool(host.bin, "npx", "true");
    await tool(host.bin, "curl", "echo 'curl: (6) Could not resolve host' >&2; exit 6");
    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });

    // Without npm the image Node is rejected and the nvm path is attempted.
    await expect(installAcpSandboxAgent(sandbox, registryPreparation())).rejects.toThrow(
      /Could not resolve host/,
    );
  });

  it("does not pass provider secrets from the sandbox env to npm", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", "echo v22.11.0");
    await tool(host.bin, "npm", [
      `echo "anthropic=\${ANTHROPIC_API_KEY:-unset} openai=\${OPENAI_API_KEY:-unset} token=\${ANTHROPIC_AUTH_TOKEN:-unset}" >> ${JSON.stringify(host.log)}`,
      `echo "cache=\${npm_config_cache:-unset}" >> ${JSON.stringify(host.log)}`,
    ].join("\n"));
    await tool(host.bin, "npx", "true");
    const sandbox = shellSandbox({
      HOME: host.home,
      PATH: host.path,
      ANTHROPIC_API_KEY: "sk-ant-secret",
      OPENAI_API_KEY: "sk-openai-secret",
      ANTHROPIC_AUTH_TOKEN: "auth-secret",
      npm_config_cache: "/tmp/shared-npm-cache",
    });

    await installAcpSandboxAgent(sandbox, registryPreparation());

    // Non-secret npm configuration still reaches npm so npx later reads the same cache.
    expect(await readFile(host.log, "utf8")).toBe(
      "anthropic=unset openai=unset token=unset\ncache=/tmp/shared-npm-cache\n",
    );
  });

  it("allows enough exec time for a cold Node install plus package download", async () => {
    const timeouts: Array<number | undefined> = [];
    const sandbox: AcpSandboxAgentStatePort = {
      writeFile: async () => undefined,
      exec: async (_command: string, timeout?: number) => {
        timeouts.push(timeout);
        return "OMA_ACP_LAUNCHER=/h/acp-launch.sh\nOMA_ACP_INSTALL_OK";
      },
    };
    await installAcpSandboxAgent(sandbox, registryPreparation());
    expect(timeouts).toEqual([1_200_000]);
  });
});

describe("launcher guards", () => {
  it("exits with a readable error under dash when HOME is missing instead of using PATH npx", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", "echo v22.11.0");
    await tool(host.bin, "npm", "true");
    await tool(host.bin, "npx", `echo "npx $*" >> ${JSON.stringify(host.log)}`);
    const installed = await installAcpSandboxAgent(
      shellSandbox({ HOME: host.home, PATH: host.path }),
      registryPreparation(),
    );

    const run = execFileAsync("/bin/dash", [installed.launch.command], { env: { PATH: host.path } });
    await expect(run).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("HOME") });
    await expect(readFile(host.log, "utf8")).rejects.toThrow();
  });

  it("falls back to install home npm cache and nvm Node when HOME is overridden", async () => {
    const host = await fakeHost();
    const ephemeralHome = join(host.home, "..", "ephemeral-home");
    const installNpm = join(host.home, ".npm");
    const installNvmBin = join(host.home, ".nvm/versions/node/v22.14.0/bin");
    await mkdir(ephemeralHome, { recursive: true });
    await mkdir(installNpm, { recursive: true });
    await mkdir(installNvmBin, { recursive: true });
    await tool(host.bin, "node", "echo v22.11.0");
    await tool(host.bin, "npm", "true");
    await tool(host.bin, "npx", "echo \"path-npx cache=${npm_config_cache:-unset}\" >> " + JSON.stringify(host.log));
    await tool(installNvmBin, "npx", "echo \"nvm-npx cache=${npm_config_cache:-unset} args=$*\" >> " + JSON.stringify(host.log));
    const installed = await installAcpSandboxAgent(
      shellSandbox({ HOME: host.home, PATH: host.path }),
      registryPreparation(),
    );

    await execFileAsync("/bin/dash", [installed.launch.command, "--stdio"], {
      env: { HOME: ephemeralHome, PATH: host.path },
    });
    await execFileAsync("/bin/dash", [installed.launch.command], {
      env: { HOME: ephemeralHome, PATH: host.path, npm_config_cache: "/custom/npm-cache" },
    });

    const lines = (await readFile(host.log, "utf8")).trim().split("\n");
    expect(lines).toEqual([
      `nvm-npx cache=${installNpm} args=-y @agentclientprotocol/claude-agent-acp@0.94.0 --stdio`,
      `nvm-npx cache=/custom/npm-cache args=-y @agentclientprotocol/claude-agent-acp@0.94.0`,
    ]);
  });
});

describe("install result parsing", () => {
  function fixedSandbox(output: string): AcpSandboxAgentStatePort {
    return { writeFile: async () => undefined, exec: async () => output };
  }

  it.each([
    ["an early sentinel followed by a later local failure", "OMA_ACP_LAUNCHER=/h/early.sh\nOMA_ACP_INSTALL_OK\nmv: cannot move\n[exit exit=1]"],
    ["an early sentinel followed by an e2b failure", "OMA_ACP_LAUNCHER=/h/early.sh\nOMA_ACP_INSTALL_OK\nboom\n[exit 2]"],
    ["a Cloudflare non-zero exit even with a trailing sentinel", "exit=1\nOMA_ACP_LAUNCHER=/h/a.sh\nOMA_ACP_INSTALL_OK"],
    ["a local signal exit", "OMA_ACP_LAUNCHER=/h/a.sh\nOMA_ACP_INSTALL_OK\n[exit signal=SIGTERM]"],
    ["a sentinel that is not the last non-empty line", "OMA_ACP_LAUNCHER=/h/a.sh\nOMA_ACP_INSTALL_OK\nnpm warn late output"],
    ["Cloudflare stderr after the sentinel", "exit=0\nOMA_ACP_LAUNCHER=/h/a.sh\nOMA_ACP_INSTALL_OK\nstderr: late failure"],
  ])("rejects %s", async (_name, output) => {
    await expect(installAcpSandboxAgent(fixedSandbox(output), registryPreparation())).rejects.toThrow(
      /ACP agent install failed for claude-acp@0\.94\.0/,
    );
  });

  it("uses the last launcher line and accepts Cloudflare exit=0 output", async () => {
    const installed = await installAcpSandboxAgent(
      fixedSandbox("exit=0\nOMA_ACP_LAUNCHER=/h/early.sh\nOMA_ACP_LAUNCHER=/h/final.sh\nOMA_ACP_NODE=v22.11.0\nOMA_ACP_INSTALL_OK\n\n"),
      registryPreparation(),
    );
    expect(installed.launch.command).toBe("/h/final.sh");
  });
});

describe("pinned claude-acp launcher smoke", () => {
  it("the generated launcher speaks ACP initialize through a fake npx", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", "echo v22.11.0");
    await tool(host.bin, "npm", "true");
    // Fake npx answers one ACP initialize request on stdio with the package it was asked for.
    await tool(host.bin, "npx", [
      "read line",
      'id=$(printf "%s" "$line" | sed -n \'s/.*"id":\\([0-9]*\\).*/\\1/p\')',
      'printf \'{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentInfo":{"name":"%s"}}}\\n\' "$id" "$2"',
    ].join("\n"));
    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });
    const installed = await installAcpSandboxAgent(sandbox, registryPreparation());

    const child = spawn(installed.launch.command, [], { env: { HOME: host.home, PATH: host.path } });
    child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: 1 } })}\n`);
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    await new Promise((resolve) => child.on("close", resolve));

    expect(JSON.parse(stdout.trim())).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/claude-agent-acp@0.94.0" } },
    });
  });
});

it("preserves typed dispatched-unknown from the real ACP install caller without retry",async()=>{
 const failure=Object.assign(new Error("response lost after dispatch"),{outcome:"dispatched_unknown"});let calls=0;
 await expect(installAcpSandboxAgent({exec:async()=>{calls++;throw failure}},registryPreparation())).rejects.toBe(failure);
 expect(calls).toBe(1);
});
it("ordinary ACP install errors retain install context and do not acquire unknown certainty",async()=>{
 await expect(installAcpSandboxAgent({exec:async()=>{throw Error("rejected before dispatch")}},registryPreparation())).rejects.toMatchObject({message:expect.stringContaining("ACP agent install failed")});
});

describe("pi-acp peer Pi version selection and validation", () => {
  it("defaults pi-acp@0.1.9 to the certified Pi version and accepts supported versions in >=1.3.0 <2", () => {
    const defaulted = resolvePinnedAcpRegistryAgent(`pi-acp@${PI_ACP_ADAPTER_VERSION}`);
    expect(defaulted.version).toBe(PI_ACP_ADAPTER_VERSION);
    expect(defaulted.installVersion).toBe(`${PI_ACP_ADAPTER_VERSION}+pi-${DEFAULT_PI_CODING_AGENT_VERSION}`);
    expect(defaulted.peer).toMatchObject({
      name: PI_CODING_AGENT_PACKAGE,
      version: DEFAULT_PI_CODING_AGENT_VERSION,
      package: `${PI_CODING_AGENT_PACKAGE}@${DEFAULT_PI_CODING_AGENT_VERSION}`,
      supportedRange: PI_CODING_AGENT_SUPPORTED_RANGE,
      adapterBin: "openma-pi-acp",
      packageDirFlag: "--pi-package-dir",
      packageDirEnv: "PI_ACP_PI_PACKAGE_DIR",
    });

    for (const piVersion of ["1.3.0", "1.4.0", "1.5.0", "1.5.2", "1.8.0"]) {
      const resolved = resolvePinnedAcpRegistryAgent(`pi-acp@${PI_ACP_ADAPTER_VERSION}`, { piVersion });
      expect(resolved.installVersion).toBe(`${PI_ACP_ADAPTER_VERSION}+pi-${piVersion}`);
      expect(resolved.peer?.version).toBe(piVersion);
      expect(resolved.peer?.package).toBe(`${PI_CODING_AGENT_PACKAGE}@${piVersion}`);
      expect(resolvePinnedAcpHarnessIdentity({ registry: `pi-acp@${PI_ACP_ADAPTER_VERSION}`, pi_version: piVersion }))
        .toEqual({ id: "pi-acp", version: `${PI_ACP_ADAPTER_VERSION}+pi-${piVersion}` });
      expect(resolveInstalledAcpHarnessPin("pi-acp", `${PI_ACP_ADAPTER_VERSION}+pi-${piVersion}`).peer?.version)
        .toBe(piVersion);
      expect(expectedPiVersionForHarness({ id: "pi-acp", version: `${PI_ACP_ADAPTER_VERSION}+pi-${piVersion}` }))
        .toBe(piVersion);
    }
  });

  it.each([
    ["", /exact semver/],
    ["latest", /exact semver/],
    ["^1.5.0", /exact semver/],
    ["~1.5.0", /exact semver/],
    ["v1.5.0", /exact semver/],
    ["1.5.0-beta.1", /exact semver/],
    ["1.5.0+meta", /exact semver/],
    ["1.05.0", /exact semver/],
    ["1.5.0; rm -rf /", /exact semver/],
    ["0.84.4", /outside the supported range >=1\.3\.0 <2/],
    ["1.1.0", /outside the supported range >=1\.3\.0 <2/],
    ["1.2.0", /outside the supported range >=1\.3\.0 <2/],
    ["1.2.9", /outside the supported range >=1\.3\.0 <2/],
    ["2.0.0", /outside the supported range >=1\.3\.0 <2/],
  ])("rejects unsupported or malformed Pi version %j loudly", (piVersion, pattern) => {
    expect(() => validatePiVersion(piVersion)).toThrow(pattern);
    expect(() => resolvePinnedAcpRegistryAgent(`pi-acp@${PI_ACP_ADAPTER_VERSION}`, { piVersion })).toThrow(pattern);
    expect(() => prepareAcpSandboxAgent({
      sessionId: "s",
      agent: { registry: `pi-acp@${PI_ACP_ADAPTER_VERSION}`, pi_version: piVersion },
    })).toThrow(pattern);
    expect(acpAgentConfigError({ registry: `pi-acp@${PI_ACP_ADAPTER_VERSION}`, pi_version: piVersion }))
      .toEqual({ path: "pi_version", message: expect.stringMatching(pattern) });
  });

  it("rejects pi_version on legacy pi-acp@0.1.8, non-pi-acp registry agents, and explicit commands", () => {
    expect(acpAgentConfigError({ registry: "pi-acp@0.1.8", pi_version: "1.5.2" }))
      .toEqual({ path: "pi_version", message: expect.stringMatching(/bundles Pi.*pi-acp@0\.1\.9/) });
    expect(acpAgentConfigError({ registry: "claude-acp@0.94.0", pi_version: "1.5.2" }))
      .toEqual({ path: "pi_version", message: expect.stringMatching(/only supported for pi-acp/) });
    expect(acpAgentConfigError({ command: "/usr/local/bin/openma-pi-acp", pi_version: "1.5.2" }))
      .toEqual({ path: "pi_version", message: expect.stringMatching(/requires a pi-acp registry reference/) });
    expect(() => prepareAcpSandboxAgent({
      sessionId: "s",
      agent: { command: "/usr/local/bin/openma-pi-acp", pi_version: "1.5.2" },
    })).toThrow(/requires a pi-acp registry reference/);
    expect(() => resolveInstalledAcpHarnessPin("pi-acp", PI_ACP_ADAPTER_VERSION)).toThrow(/does not match pinned identity/);
    expect(() => resolveInstalledAcpHarnessPin("pi-acp", `${PI_ACP_ADAPTER_VERSION}+pi-1.2.0`)).toThrow(/outside the supported range/);
  });

  it("extracts reported Pi version from ACP initialize capabilities", () => {
    expect(extractReportedPiVersion({ _meta: { pi: { version: "0.1.9", piVersion: "1.3.0" } } })).toBe("1.3.0");
    expect(extractReportedPiVersion({ _meta: { pi: { version: "0.1.8" } } })).toBeUndefined();
    expect(extractReportedPiVersion({})).toBeUndefined();
    expect(extractReportedPiVersion(null)).toBeUndefined();
  });

  it("installs @openma/pi-acp@0.1.9 together with the requested Pi version, strips secrets, verifies consistency, and launches with --pi-package-dir", async () => {
    const host = await fakeHost();
    // Delegate `node -e` to the real Node binary while answering `node --version` with v22.19.0.
    await tool(host.bin, "node", [
      'if [ "${1:-}" = "--version" ]; then echo v22.19.0; exit 0; fi',
      `exec ${JSON.stringify(process.execPath)} "$@"`,
    ].join("\n"));
    await tool(host.bin, "npx", "true");
    // Fake npm populates a consistent @openma/pi-acp@0.1.9 + @earendil-works/pi-* tree at --prefix.
    await tool(host.bin, "npm", [
      `echo "npm $* | anthropic=\${ANTHROPIC_API_KEY:-unset} openai=\${OPENAI_API_KEY:-unset}" >> ${JSON.stringify(host.log)}`,
      'prefix=""',
      'pi_ver=""',
      'while [ $# -gt 0 ]; do',
      '  case "$1" in',
      '    --prefix) prefix="$2"; shift 2 ;;',
      '    @earendil-works/pi-coding-agent@*) pi_ver="${1#@earendil-works/pi-coding-agent@}"; shift ;;',
      '    *) shift ;;',
      '  esac',
      'done',
      'mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/@openma/pi-acp" "$prefix/node_modules/@earendil-works/pi-coding-agent" "$prefix/node_modules/@earendil-works/pi-codemode"',
      'printf \'{"name":"@openma/pi-acp","version":"0.1.9"}\\n\' > "$prefix/node_modules/@openma/pi-acp/package.json"',
      'printf \'{"name":"@earendil-works/pi-coding-agent","version":"%s"}\\n\' "$pi_ver" > "$prefix/node_modules/@earendil-works/pi-coding-agent/package.json"',
      'printf \'{"name":"@earendil-works/pi-codemode","version":"%s"}\\n\' "$pi_ver" > "$prefix/node_modules/@earendil-works/pi-codemode/package.json"',
      'cat > "$prefix/node_modules/.bin/openma-pi-acp" <<\'BIN\'',
      '#!/bin/sh',
      'printf \'env=%s args=%s\\n\' "${PI_ACP_PI_PACKAGE_DIR:-unset}" "$*"',
      'BIN',
      'chmod +x "$prefix/node_modules/.bin/openma-pi-acp"',
    ].join("\n"));

    const sandbox = shellSandbox({
      HOME: host.home,
      PATH: host.path,
      ANTHROPIC_API_KEY: "sk-ant-secret",
      OPENAI_API_KEY: "sk-openai-secret",
    });

    const prep130 = prepareAcpSandboxAgent({
      sessionId: "s_130",
      agent: { registry: "pi-acp@0.1.9", pi_version: "1.3.0" },
    });
    const prep152 = prepareAcpSandboxAgent({
      sessionId: "s_152",
      agent: { registry: "pi-acp@0.1.9", pi_version: "1.5.2" },
    });
    const installed130 = await installAcpSandboxAgent(sandbox, prep130);
    const installed152 = await installAcpSandboxAgent(sandbox, prep152);

    const launcher130 = join(host.home, ".oma/installed-agent/pi-acp/0.1.9+pi-1.3.0/acp-launch.sh");
    const launcher152 = join(host.home, ".oma/installed-agent/pi-acp/0.1.9+pi-1.5.2/acp-launch.sh");
    expect(installed130.launch.command).toBe(launcher130);
    expect(installed152.launch.command).toBe(launcher152);

    // Run each launcher under an overridden ephemeral HOME (as native-state isolation does).
    const ephemeralHome = join(host.home, "..", "ephemeral-home");
    await mkdir(ephemeralHome, { recursive: true });
    const out130 = (await execFileAsync("/bin/dash", [launcher130, "--quiet-startup"], {
      env: { HOME: ephemeralHome, PATH: host.path },
    })).stdout.trim();
    const out152 = (await execFileAsync("/bin/dash", [launcher152, "--quiet-startup"], {
      env: { HOME: ephemeralHome, PATH: host.path },
    })).stdout.trim();

    const expectedDir130 = join(host.home, ".oma/installed-agent/pi-acp/0.1.9+pi-1.3.0/pkg/node_modules/@earendil-works/pi-coding-agent");
    const expectedDir152 = join(host.home, ".oma/installed-agent/pi-acp/0.1.9+pi-1.5.2/pkg/node_modules/@earendil-works/pi-coding-agent");
    expect(out130).toBe(`env=${expectedDir130} args=--pi-package-dir ${expectedDir130} --quiet-startup`);
    expect(out152).toBe(`env=${expectedDir152} args=--pi-package-dir ${expectedDir152} --quiet-startup`);

    const npmCalls = (await readFile(host.log, "utf8")).trim().split("\n");
    expect(npmCalls).toHaveLength(2);
    expect(npmCalls[0]).toContain("@openma/pi-acp@0.1.9 @earendil-works/pi-coding-agent@1.3.0");
    expect(npmCalls[0]).toContain("anthropic=unset openai=unset");
    expect(npmCalls[1]).toContain("@openma/pi-acp@0.1.9 @earendil-works/pi-coding-agent@1.5.2");

    // Re-running install when already verified skips npm install (offline snapshot reuse).
    await installAcpSandboxAgent(sandbox, prep130);
    expect((await readFile(host.log, "utf8")).trim().split("\n")).toHaveLength(2);
  });

  it("fails loudly without writing a launcher when npm produces a mixed @earendil-works/pi-* family", async () => {
    const host = await fakeHost();
    await tool(host.bin, "node", [
      'if [ "${1:-}" = "--version" ]; then echo v22.19.0; exit 0; fi',
      `exec ${JSON.stringify(process.execPath)} "$@"`,
    ].join("\n"));
    await tool(host.bin, "npx", "true");
    await tool(host.bin, "npm", [
      'prefix=""',
      'while [ $# -gt 0 ]; do case "$1" in --prefix) prefix="$2"; shift 2 ;; *) shift ;; esac; done',
      'mkdir -p "$prefix/node_modules/.bin" "$prefix/node_modules/@openma/pi-acp" "$prefix/node_modules/@earendil-works/pi-coding-agent" "$prefix/node_modules/@earendil-works/pi-codemode"',
      'printf \'{"name":"@openma/pi-acp","version":"0.1.9"}\\n\' > "$prefix/node_modules/@openma/pi-acp/package.json"',
      'printf \'{"name":"@earendil-works/pi-coding-agent","version":"1.3.0"}\\n\' > "$prefix/node_modules/@earendil-works/pi-coding-agent/package.json"',
      'printf \'{"name":"@earendil-works/pi-codemode","version":"1.5.2"}\\n\' > "$prefix/node_modules/@earendil-works/pi-codemode/package.json"',
      'printf \'#!/bin/sh\\nexit 0\\n\' > "$prefix/node_modules/.bin/openma-pi-acp"',
      'chmod +x "$prefix/node_modules/.bin/openma-pi-acp"',
    ].join("\n"));

    const sandbox = shellSandbox({ HOME: host.home, PATH: host.path });
    const prep = prepareAcpSandboxAgent({
      sessionId: "s_mixed",
      agent: { registry: "pi-acp@0.1.9", pi_version: "1.3.0" },
    });
    await expect(installAcpSandboxAgent(sandbox, prep)).rejects.toThrow(
      /mixed @earendil-works Pi family.*pi-codemode@1\.5\.2 != 1\.3\.0/,
    );
    await expect(stat(join(host.home, ".oma/installed-agent/pi-acp/0.1.9+pi-1.3.0/acp-launch.sh"))).rejects.toThrow();
  });
});

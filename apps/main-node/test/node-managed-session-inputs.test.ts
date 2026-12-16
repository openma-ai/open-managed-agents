import { zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import type { Session } from "@open-managed-agents/managed-agents-application";

import { ZipSkillPackageCompiler } from "../../../packages/managed-agents-adapters-runtime/src/skill-package-compiler.js";
import { planSkillExposure } from "../../../packages/agent-harness/src/assembly/strategies/skill-exposure.js";
import { NodeManagedSessionInputPreparer } from "../../../packages/control-plane-node/src/lib/node-managed-session-inputs.js";
import * as nodeManagedInputs from "../../../packages/control-plane-node/src/lib/node-managed-session-inputs.js";

const bytes = (value: string) => new TextEncoder().encode(value);
// Stands in for node-repository-egress: git only ever sees this, never the token.
const repositoryPlaceholder = async ({ resourceId }: { resourceId: string }) => `oma_vault_placeholder_${resourceId}`;
const basicFor = (secret: string) => `Authorization: Basic ${Buffer.from(`x-access-token:${secret}`).toString("base64")}`;

function managedSession(): Session {
  return {
    id: "session_inputs_01",
    agent: {
      id: "agent_inputs_01",
      description: null,
      mcpServers: [],
      model: { id: "model_inputs" },
      multiagent: null,
      name: "Input verifier",
      skills: [{ type: "custom", skillId: "skill_inputs", version: "latest" }],
      system: null,
      tools: [],
      version: 1,
    },
    archivedAt: null,
    budget: null,
    createdAt: "2026-09-08T00:00:00.000Z",
    environmentId: "env_inputs_01",
    metadata: {},
    outcomeEvaluations: [],
    resources: [
      {
        id: "resource_file_01",
        type: "file",
        fileId: "file_inputs_01",
        mountPath: "/workspace/inputs/attached.txt",
        createdAt: "2026-09-08T00:00:00.000Z",
        updatedAt: "2026-09-08T00:00:00.000Z",
      },
      {
        id: "resource_repo_01",
        type: "github_repository",
        url: "http://git.example.test/repository.git",
        mountPath: "/workspace/repository",
        checkout: { type: "commit", sha: "abcdef0123456789" },
        createdAt: "2026-09-08T00:00:00.000Z",
        updatedAt: "2026-09-08T00:00:00.000Z",
      },
    ],
    stats: {},
    status: "running",
    title: null,
    updatedAt: "2026-09-08T00:00:00.000Z",
    usage: {},
    vaultIds: [],
  };
}

describe("NodeManagedSessionInputPreparer", () => {
  describe.each([
    { layout: "nested", uploadedRoot: "example-skill/", name: "example-skill", directory: "example-skill" },
    { layout: "flat", uploadedRoot: "", name: "flat-skill", directory: "flat-skill" },
    { layout: "different directory and name", uploadedRoot: "my-pkg/", name: "other-name", directory: "my-pkg" },
  ])("skill paths: $layout", ({ uploadedRoot, name, directory }) => {
    it.each(["123", "latest", undefined])("matches materialized files for version %s, including recreation", async (requestedVersion) => {
      const manifest = bytes(`---\nname: ${name}\ndescription: Verify skill paths\n---\nRead [guide](references/guide.md).\n`);
      const guide = bytes("REFERENCE_OK");
      const compiled = await new ZipSkillPackageCompiler().compile({
        files: [
          { filename: `${uploadedRoot}SKILL.md`, mimeType: "text/markdown", content: manifest },
          { filename: `${uploadedRoot}references/guide.md`, mimeType: "text/markdown", content: guide },
        ],
      });
      if (compiled.type !== "compiled") throw new Error(compiled.message);
      expect(compiled.package.directory).toBe(directory);
      const view = {
        id: "skv_inputs_01",
        createdAt: "2026-09-08T00:00:00.000Z",
        description: compiled.package.description,
        directory: compiled.package.directory,
        name: compiled.package.name,
        skillId: "skill_inputs",
        version: "123",
      };
      const skillVersions = {
        listSkillVersions: vi.fn(async () => ({
          type: "page" as const, page: { versions: [view], nextCursor: null },
        })),
        retrieveSkillVersion: vi.fn(async () => ({ type: "found" as const, version: view })),
        downloadSkillVersion: vi.fn(async () => ({
          type: "found" as const,
          file: { content: compiled.package.archive.content, mimeType: "application/zip" },
        })),
      };
      const session = managedSession();
      session.resources = [];
      session.agent.skills = [
        { type: "custom", skillId: "skill_inputs", ...(requestedVersion ? { version: requestedVersion } : {}) },
        { type: "anthropic", skillId: "pdf" },
      ];
      const preparer = new NodeManagedSessionInputPreparer({
        files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
        skillVersions,
        repositoryCredentials: { findGithubToken: async () => null },
        memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
      });
      const mountRoot = `/oma/skills/skill_inputs/${requestedVersion ?? "latest"}/${directory}/`;
      for (const incarnation of ["initial", "recreated"]) {
        const written = new Map<string, Uint8Array>();
        const sandbox = {
          sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
          mountSessionOutputs: async () => undefined,
          writeFileBytes: async (path: string, content: Uint8Array) => { written.set(path, content); return "written"; },
        } as unknown as SandboxExecutor;
        await preparer.prepare({ workspaceId: "workspace_inputs", session, sandbox });
        expect(written.get(`${mountRoot}SKILL.md`), incarnation).toEqual(manifest);
        expect(written.get(`${mountRoot}references/guide.md`), incarnation).toEqual(guide);

        const mounts = await nodeManagedInputs.resolveNodeManagedSkillMounts(session, skillVersions);
        expect(mounts).toHaveLength(1);
        expect.soft(mounts[0]).toMatchObject({ mountRoot, name });
        const plan = planSkillExposure({
          mounts,
          loadedSkillIds: new Set(),
          config: { mode: "progressive", listBudgetFraction: 0.02, maxDescriptionChars: 1024 },
          model: { contextWindow: 10_000 } as Parameters<typeof planSkillExposure>[0]["model"],
        });
        const advertisedPath = /Read: `([^`]+)`/u.exec(plan.systemSection)?.[1];
        expect.soft(advertisedPath).toBe(`${mountRoot}SKILL.md`);
        expect.soft(written.get(advertisedPath!)).toEqual(manifest);
        expect.soft(written.get(`${mounts[0]!.mountRoot}references/guide.md`)).toEqual(guide);
        expect.soft(await nodeManagedInputs.buildNodeManagedSkillMounts(session, skillVersions)).toEqual(mounts);
        const [skillFact] = await nodeManagedInputs.resolveNodeManagedSkillFacts(session, skillVersions);
        expect.soft(skillFact?.manifestPath).toBe(`${mountRoot}SKILL.md`);
        expect.soft(written.get(skillFact!.manifestPath)).toEqual(manifest);
        expect.soft(written.get(`${skillFact!.directory}/references/guide.md`)).toEqual(guide);
        const reminders = await nodeManagedInputs.buildNodeManagedResourceReminders(session, skillVersions, { skills: true });
        expect.soft(reminders.map((reminder) => reminder.source)).toEqual(["skill_files:skill_inputs"]);
        expect.soft(reminders[0]?.text).toContain(`installed at ${mountRoot} (manifest: ${mountRoot}SKILL.md)`);
      }
      if (requestedVersion === "123") {
        expect(skillVersions.retrieveSkillVersion).toHaveBeenCalledWith({ skillId: "skill_inputs", version: "123" });
        expect(skillVersions.listSkillVersions).not.toHaveBeenCalled();
      } else {
        expect(skillVersions.listSkillVersions).toHaveBeenCalledWith({ skillId: "skill_inputs", pageSize: 1 });
        expect(skillVersions.retrieveSkillVersion).not.toHaveBeenCalled();
      }
      expect(skillVersions.downloadSkillVersion).toHaveBeenCalledTimes(2);
      expect(skillVersions.downloadSkillVersion).toHaveBeenCalledWith({ skillId: "skill_inputs", version: "123" });
    });
  });

  it("resolves version-pinned appendable prompts into system prompt reminders", () => {
    const session = managedSession();
    session.agent.openma = { appendablePrompts: ["linear-mcp", "missing"] };
    const buildReminders = (nodeManagedInputs as Record<string, unknown>)
      .buildNodeManagedAppendablePromptReminders as undefined | ((session: Session) => Array<{
        source: string;
        text: string;
      }>);
    expect(buildReminders).toBeTypeOf("function");
    if (buildReminders === undefined) return;

    expect(buildReminders(session)).toEqual([
      expect.objectContaining({
        source: "appendable:linear-mcp",
        text: expect.stringContaining("linear_say"),
      }),
    ]);
  });

  it("prepares local provider outputs without calling a FUSE mount when shared OSS publication is selected", async () => {
    const session = managedSession();
    session.resources = [];
    session.agent.skills = [];
    const commands: string[] = [];
    let mounted = false;
    let executed = false;
    const preparer = new NodeManagedSessionInputPreparer({
      sharedOutputs: true,
      files: {} as never, skillVersions: {} as never,
      repositoryCredentials: {} as never, memoryStores: { mode: "native", snapshots: {} as never },
    });
    const sandbox = {
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: async () => { mounted = true; throw new Error("FUSE unavailable"); },
      exec: async (command: string) => { executed = true; commands.push(command); return ""; },
      setEnvVars: async (env: Record<string, string>) => {
        expect(executed).toBe(false);
        expect(env).toEqual({ OMA_OUTPUTS_DIR: "/mnt/session/outputs" });
      },
    } as unknown as SandboxExecutor;
    await preparer.prepare({ workspaceId: "default", session, sandbox, runtimeGeneration: "runtime_1" });
    expect(mounted).toBe(false);
    expect(commands).toEqual(["mkdir -p /mnt/session/outputs"]);
  });

  it("lets the Node-local output collector own persistence without a provider mount", async () => {
    const session = managedSession();
    session.resources = [];
    session.agent.skills = [];
    const preparer = new NodeManagedSessionInputPreparer({
      localOutputs: true,
      files: {} as never,
      skillVersions: {} as never,
      repositoryCredentials: {} as never,
      memoryStores: { mode: "file_sync", memories: {} as never },
    });
    const setEnvVars = vi.fn(async () => undefined);
    const commands: string[] = [];
    const exec = vi.fn(async (command: string) => { commands.push(command); return ""; });
    const sandbox = { setEnvVars, exec } as unknown as SandboxExecutor;

    await expect(preparer.prepareStorage({
      workspaceId: "default",
      session,
      sandbox,
      runtimeGeneration: "runtime_1",
    })).resolves.toBeUndefined();
    expect(setEnvVars).toHaveBeenCalledWith({ OMA_OUTPUTS_DIR: "/mnt/session/outputs" });
    // The turn-end collector enumerates this directory; without it every turn
    // fails with "Sandbox failed to enumerate Session outputs".
    expect(commands).toEqual(["mkdir -p /mnt/session/outputs"]);
  });

  it("still mounts provider-native session outputs when the local collector is enabled", async () => {
    const session = managedSession();
    session.resources = [];
    session.agent.skills = [];
    const preparer = new NodeManagedSessionInputPreparer({
      localOutputs: true,
      files: {} as never,
      skillVersions: {} as never,
      repositoryCredentials: {} as never,
      memoryStores: { mode: "file_sync", memories: {} as never },
    });
    const mountSessionOutputs = vi.fn(async () => undefined);
    const setEnvVars = vi.fn(async () => undefined);
    const sandbox = {
      setEnvVars,
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs,
    } as unknown as SandboxExecutor;

    await expect(preparer.prepareStorage({
      workspaceId: "default",
      session,
      sandbox,
      runtimeGeneration: "runtime_1",
    })).resolves.toBeUndefined();
    expect(mountSessionOutputs).toHaveBeenCalledWith({ tenantId: "default", sessionId: session.id });
    expect(setEnvVars).toHaveBeenCalledWith({ OMA_OUTPUTS_DIR: "/mnt/session/outputs" });
  });

  it("materializes file, pinned repository revision, and custom skill before execution", async () => {
    const writeFileBytes = vi.fn(async () => "written");
    const gitCheckout = vi.fn(async () => undefined);
    const exec = vi.fn(async () => "");
    const sandbox = {
      writeFileBytes,
      gitCheckout,
      exec,
      readFile: vi.fn(async () => { throw new Error("missing"); }),
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: vi.fn(async () => undefined),
      registerCommandSecrets: vi.fn(),
    } as unknown as SandboxExecutor;
    const files = {
      downloadFile: vi.fn(async () => ({
        type: "found" as const,
        file: {
          content: bytes("FILE_INPUT_OK"),
          filename: "attached.txt",
          mimeType: "text/plain",
        },
      })),
    };
    const skillArchive = zipSync({
      "certification-skill/SKILL.md": bytes(
        "---\nname: certification-skill\ndescription: Verify mounted inputs\n---\nSKILL_INPUT_OK\n",
      ),
      "certification-skill/reference.txt": bytes("REFERENCE_OK"),
    });
    const skillVersions = {
      listSkillVersions: vi.fn(async () => ({
        type: "page" as const,
        page: {
          versions: [{
            id: "skv_inputs_01",
            createdAt: "2026-09-08T00:00:00.000Z",
            description: "Verify mounted inputs",
            directory: "certification-skill",
            name: "certification-skill",
            skillId: "skill_inputs",
            version: "123",
          }],
          nextCursor: null,
        },
      })),
      downloadSkillVersion: vi.fn(async () => ({
        type: "found" as const,
        file: {
          content: skillArchive,
          filename: "certification-skill.zip",
          mimeType: "application/zip",
        },
      })),
    };
    const repositoryCredentials = {
      findGithubToken: vi.fn(async () => "ghp_private"),
    };
    const preparer = new NodeManagedSessionInputPreparer({
      files,
      skillVersions,
      repositoryCredentials,
      repositoryPlaceholder,
      memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
    });

    await preparer.prepare({
      workspaceId: "workspace_inputs",
      session: managedSession(),
      sandbox,
    });

    expect(files.downloadFile).toHaveBeenCalledWith({ fileId: "file_inputs_01" });
    expect(writeFileBytes).toHaveBeenCalledWith(
      "/workspace/inputs/attached.txt",
      bytes("FILE_INPUT_OK"),
    );
    expect(gitCheckout).toHaveBeenCalledWith(
      "http://git.example.test/repository.git",
      { targetDir: "/workspace/repository" },
    );
    expect(repositoryCredentials.findGithubToken).toHaveBeenCalledWith({
      workspaceId: "workspace_inputs",
      sessionId: "session_inputs_01",
      resourceId: "resource_repo_01",
    });
    expect(sandbox.registerCommandSecrets).toHaveBeenCalledWith("git", {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.http://git.example.test/repository.git.extraHeader",
      GIT_CONFIG_VALUE_0: basicFor("oma_vault_placeholder_resource_repo_01"),
    });
    expect(JSON.stringify(vi.mocked(sandbox.registerCommandSecrets).mock.calls)).not.toContain("ghp_private");
    expect(exec).toHaveBeenCalledWith(
      "git -C 'repository' checkout --detach 'abcdef0123456789'",
      60_000,
    );
    expect(skillVersions.listSkillVersions).toHaveBeenCalledWith({
      skillId: "skill_inputs",
      pageSize: 1,
    });
    expect(skillVersions.downloadSkillVersion).toHaveBeenCalledWith({
      skillId: "skill_inputs",
      version: "123",
    });
    expect(writeFileBytes).toHaveBeenCalledWith(
      "/oma/skills/skill_inputs/latest/certification-skill/SKILL.md",
      expect.any(Uint8Array),
    );
    expect(writeFileBytes).toHaveBeenCalledWith(
      "/oma/skills/skill_inputs/latest/certification-skill/reference.txt",
      expect.any(Uint8Array),
    );
  });

  it("mounts durable outputs and memory stores before materializing inputs", async () => {
    const order: string[] = [];
    const session = managedSession();
    session.resources.push({
      type: "memory_store",
      memoryStoreId: "memory_01",
      name: "project-memory",
      access: "read_only",
      mountPath: "/mnt/memory/project-memory",
    });
    const sandbox = {
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: async () => { order.push("outputs"); },
      mountMemoryStore: async () => { order.push("memory-mount"); },
      writeFileBytes: async () => { order.push("file-or-skill"); return "written"; },
      gitCheckout: async () => { order.push("repository"); },
      exec: async () => "",
      readFile: async () => { throw new Error("missing"); },
      registerCommandSecrets: () => undefined,
    } as unknown as SandboxExecutor;
    const preparer = new NodeManagedSessionInputPreparer({
      files: {
        downloadFile: async () => ({
          type: "found" as const,
          file: { content: bytes("FILE_INPUT_OK"), mimeType: "text/plain" },
        }),
      },
      skillVersions: {
        listSkillVersions: async () => ({
          type: "page" as const,
          page: {
            versions: [{
              id: "skv_inputs_01",
              createdAt: "2026-09-08T00:00:00.000Z",
              description: "Verify mounted inputs",
              directory: "certification-skill",
              name: "certification-skill",
              skillId: "skill_inputs",
              version: "123",
            }],
            nextCursor: null,
          },
        }),
        downloadSkillVersion: async () => ({
          type: "found" as const,
          file: {
            content: zipSync({ "certification-skill/SKILL.md": bytes("SKILL_INPUT_OK") }),
            mimeType: "application/zip",
          },
        }),
      },
      repositoryCredentials: { findGithubToken: async () => "ghp_private" },
      repositoryPlaceholder,
      memoryStores: {
        mode: "native",
        snapshots: {
          materialize: async () => {
            order.push("memory-snapshot");
            return { mountStoreId: "managed-snapshot/memory_01/revision" };
          },
        },
      },
    });

    await preparer.prepare({ workspaceId: "workspace_inputs", session, sandbox });

    expect(order.slice(0, 3)).toEqual(["outputs", "memory-snapshot", "memory-mount"]);
  });

  it("validates a retained repository before preserving its working tree", async () => {
    const session = managedSession();
    session.agent.skills = [];
    session.resources = [session.resources[1]!];
    const exec = vi.fn(async (command: string) => {
      if (command.includes("remote get-url origin")) {
        return "http://git.example.test/repository.git";
      }
      return "";
    });
    const sandbox = {
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: vi.fn(async () => undefined),
      readFile: vi.fn(async () => "ref: refs/heads/main"),
      exec,
      gitCheckout: vi.fn(async () => undefined),
      registerCommandSecrets: vi.fn(),
    } as unknown as SandboxExecutor;
    const preparer = new NodeManagedSessionInputPreparer({
      files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
      skillVersions: {
        listSkillVersions: async () => { throw new Error("unexpected skill listing"); },
        downloadSkillVersion: async () => { throw new Error("unexpected skill download"); },
      },
      repositoryCredentials: { findGithubToken: async () => "ghp_private" },
      repositoryPlaceholder,
      memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
    });

    await preparer.prepare({ workspaceId: "workspace_inputs", session, sandbox });

    expect(exec).toHaveBeenCalledWith(
      "git -C 'repository' remote get-url origin",
      30_000,
    );
    expect(exec).toHaveBeenCalledWith(
      "git -C 'repository' cat-file -e 'abcdef0123456789^{commit}'",
      30_000,
    );
    expect(sandbox.gitCheckout).not.toHaveBeenCalled();
  });

  it("refuses a credentialed repository when no egress placeholder is wired", async () => {
    const session = managedSession();
    session.agent.skills = [];
    session.resources = [session.resources[1]!];
    const sandbox = {
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: vi.fn(async () => undefined),
      readFile: vi.fn(async () => { throw new Error("missing"); }),
      exec: vi.fn(async () => ""),
      gitCheckout: vi.fn(async () => undefined),
      registerCommandSecrets: vi.fn(),
    } as unknown as SandboxExecutor;
    const preparer = new NodeManagedSessionInputPreparer({
      files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
      skillVersions: {
        listSkillVersions: async () => { throw new Error("unexpected skill listing"); },
        downloadSkillVersion: async () => { throw new Error("unexpected skill download"); },
      },
      repositoryCredentials: { findGithubToken: async () => "ghp_private" },
      memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
    });
    await expect(preparer.prepare({ workspaceId: "workspace_inputs", session, sandbox })).rejects.toThrow(/credential egress/);
    expect(sandbox.registerCommandSecrets).not.toHaveBeenCalled();
  });

  it("fails closed when retained repository identity does not match the Session resource", async () => {
    const session = managedSession();
    session.agent.skills = [];
    session.resources = [session.resources[1]!];
    const sandbox = {
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: vi.fn(async () => undefined),
      readFile: vi.fn(async () => "ref: refs/heads/main"),
      exec: vi.fn(async () => "http://git.example.test/another-repository.git"),
      registerCommandSecrets: vi.fn(),
    } as unknown as SandboxExecutor;
    const preparer = new NodeManagedSessionInputPreparer({
      files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
      skillVersions: {
        listSkillVersions: async () => { throw new Error("unexpected skill listing"); },
        downloadSkillVersion: async () => { throw new Error("unexpected skill download"); },
      },
      repositoryCredentials: { findGithubToken: async () => "ghp_private" },
      repositoryPlaceholder,
      memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
    });

    await expect(preparer.prepare({
      workspaceId: "workspace_inputs",
      session,
      sandbox,
    })).rejects.toThrow(/retained repository.*does not match/i);
  });

  describe("repositories cloned with the workspace's Bond", () => {
    const bondSession = () => {
      const session = managedSession();
      session.agent.skills = [];
      session.resources = [{
        id: "resource_repo_bond",
        type: "github_repository",
        url: "https://gitlab.example.test/group/app.git",
        mountPath: "/workspace/app",
        credentialSource: "bond",
        createdAt: "2026-09-08T00:00:00.000Z",
        updatedAt: "2026-09-08T00:00:00.000Z",
      }];
      return session;
    };
    const sandboxWith = (retained: boolean) => ({
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: vi.fn(async () => undefined),
      readFile: vi.fn(async () => {
        if (retained) return "ref: refs/heads/main";
        throw new Error("missing");
      }),
      exec: vi.fn(async (command: string) =>
        command.includes("remote get-url origin") ? "https://gitlab.example.test/group/app.git" : ""),
      registerCommandSecrets: vi.fn(),
    });
    const preparerWith = (repositoryBonds?: { repositoryToken: (input: { workspaceId: string; url: string }) => Promise<string> }) =>
      new NodeManagedSessionInputPreparer({
        files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
        skillVersions: {
          listSkillVersions: async () => { throw new Error("unexpected skill listing"); },
          downloadSkillVersion: async () => { throw new Error("unexpected skill download"); },
        },
        repositoryCredentials: { findGithubToken: async () => { throw new Error("a Bond repository has no stored token"); } },
        repositoryPlaceholder,
        memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
        ...(repositoryBonds === undefined ? {} : { repositoryBonds }),
      });

    it("asks the Bond for the token and scopes it to git commands", async () => {
      const repositoryToken = vi.fn(async () => "glpat-bond");
      const sandbox = sandboxWith(false);
      await preparerWith({ repositoryToken }).prepare({
        workspaceId: "workspace_inputs",
        session: bondSession(),
        sandbox: sandbox as unknown as SandboxExecutor,
      });
      expect(repositoryToken).toHaveBeenCalledWith({
        workspaceId: "workspace_inputs",
        url: "https://gitlab.example.test/group/app.git",
      });
      expect(sandbox.registerCommandSecrets).toHaveBeenCalledWith("git", {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://gitlab.example.test/group/app.git.extraHeader",
        GIT_CONFIG_VALUE_0: basicFor("oma_vault_placeholder_resource_repo_bond"),
      });
      expect(JSON.stringify(sandbox.registerCommandSecrets.mock.calls)).not.toContain("glpat-bond");
      const commands = sandbox.exec.mock.calls.map(([command]) => command);
      expect(commands).toContain("git clone -- 'https://gitlab.example.test/group/app.git' 'app' 2>&1");
      expect(commands.join("\n")).not.toContain("glpat-bond");
    });

    it("fetches new tags into a retained repository without touching its working tree", async () => {
      const sandbox = sandboxWith(true);
      await preparerWith({ repositoryToken: async () => "glpat-bond" }).prepare({
        workspaceId: "workspace_inputs",
        session: bondSession(),
        sandbox: sandbox as unknown as SandboxExecutor,
      });
      const commands = sandbox.exec.mock.calls.map(([command]) => command);
      expect(commands).toEqual([
        "git -C 'app' remote get-url origin",
        "git -C 'app' fetch --quiet --tags --force --prune origin",
      ]);
    });

    it("keeps a token repository's retained clone as it is", async () => {
      const session = managedSession();
      session.agent.skills = [];
      session.resources = [{ ...session.resources[1]!, checkout: null } as Session["resources"][number]];
      const sandbox = sandboxWith(true);
      sandbox.exec = vi.fn(async () => "http://git.example.test/repository.git");
      await new NodeManagedSessionInputPreparer({
        files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
        skillVersions: {
          listSkillVersions: async () => { throw new Error("unexpected skill listing"); },
          downloadSkillVersion: async () => { throw new Error("unexpected skill download"); },
        },
        repositoryCredentials: { findGithubToken: async () => "ghp_private" },
        repositoryPlaceholder,
        repositoryBonds: { repositoryToken: async () => { throw new Error("a token repository never asks a Bond"); } },
        memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
      }).prepare({ workspaceId: "workspace_inputs", session, sandbox: sandbox as unknown as SandboxExecutor });
      expect(sandbox.exec.mock.calls.map(([command]) => command)).toEqual([
        "git -C 'repository' remote get-url origin",
      ]);
    });

    it("clones anonymously, with no credential, when the deployment has no Bonds", async () => {
      const sandbox = sandboxWith(false);
      await preparerWith().prepare({
        workspaceId: "workspace_inputs",
        session: bondSession(),
        sandbox: sandbox as unknown as SandboxExecutor,
      });
      expect(sandbox.registerCommandSecrets).toHaveBeenCalledWith("git", { GIT_TERMINAL_PROMPT: "0" });
      expect(sandbox.exec.mock.calls.map(([command]) => command)).toContain("git clone -- 'https://gitlab.example.test/group/app.git' 'app' 2>&1");
    });

    it("reports a failed anonymous clone as a repository that may be private", async () => {
      const sandbox = sandboxWith(false);
      sandbox.exec = vi.fn(async (command: string) => command.startsWith("git clone") ? "exit=128\nfatal: Authentication failed" : "");
      await expect(preparerWith().prepare({
        workspaceId: "workspace_inputs",
        session: bondSession(),
        sandbox: sandbox as unknown as SandboxExecutor,
      })).rejects.toThrow(/has no token.*private/s);
    });

    it("fails closed when the Bond refuses", async () => {
      const sandbox = sandboxWith(false);
      await expect(preparerWith({
        repositoryToken: async () => { throw new Error("No Bond credential for repository x: no GitLab Bond for this host"); },
      }).prepare({
        workspaceId: "workspace_inputs",
        session: bondSession(),
        sandbox: sandbox as unknown as SandboxExecutor,
      })).rejects.toThrow(/no GitLab Bond for this host/);
      expect(sandbox.exec).not.toHaveBeenCalled();
    });
  });

  it("fails closed when the selected sandbox cannot mount durable outputs", async () => {
    const preparer = new NodeManagedSessionInputPreparer({
      files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
      skillVersions: {
        listSkillVersions: async () => { throw new Error("unexpected skill listing"); },
        downloadSkillVersion: async () => { throw new Error("unexpected skill download"); },
      },
      repositoryCredentials: { findGithubToken: async () => null },
      memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
    });

    await expect(preparer.prepare({
      workspaceId: "workspace_inputs",
      session: { ...managedSession(), resources: [], agent: { ...managedSession().agent, skills: [] } },
      sandbox: {} as SandboxExecutor,
    })).rejects.toThrow(/durable session outputs/i);
  });

  it("does not require binary writes for provider-owned built-in skills", async () => {
    const preparer = new NodeManagedSessionInputPreparer({
      files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
      skillVersions: {
        listSkillVersions: async () => { throw new Error("unexpected skill listing"); },
        downloadSkillVersion: async () => { throw new Error("unexpected skill download"); },
      },
      repositoryCredentials: { findGithubToken: async () => null },
      memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
    });
    const session = managedSession();
    session.resources = [];
    session.agent.skills = [{ type: "anthropic", skillId: "pdf" }];

    await expect(preparer.prepare({
      workspaceId: "workspace_inputs",
      session,
      sandbox: {
        sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
        mountSessionOutputs: async () => undefined,
      } as unknown as SandboxExecutor,
    })).resolves.toBeUndefined();
  });

  it("fails closed when a memory store is attached to a sandbox without memory mounts", async () => {
    const session = managedSession();
    session.agent.skills = [];
    session.resources = [{
      type: "memory_store",
      memoryStoreId: "memory_01",
      name: "project-memory",
      access: "read_write",
    }];
    const preparer = new NodeManagedSessionInputPreparer({
      files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
      skillVersions: {
        listSkillVersions: async () => { throw new Error("unexpected skill listing"); },
        downloadSkillVersion: async () => { throw new Error("unexpected skill download"); },
      },
      repositoryCredentials: { findGithubToken: async () => null },
      memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
    });
    const sandbox = {
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: async () => undefined,
    } as unknown as SandboxExecutor;

    await expect(preparer.prepare({
      workspaceId: "workspace_inputs",
      session,
      sandbox,
    })).rejects.toThrow(/memory store mounts/i);
  });

  it("materializes read-write Managed Memory in a fenced runtime generation", async () => {
    const session = managedSession();
    session.agent.skills = [];
    session.resources = [{
      type: "memory_store",
      memoryStoreId: "memory_01",
      name: "project-memory",
      access: "read_write",
    }];
    const materialize = vi.fn(async () => ({ mountStoreId: "unused" }));
    const mountMemoryStore = vi.fn(async () => undefined);
    const setEnvVars = vi.fn(async () => undefined);
    const preparer = new NodeManagedSessionInputPreparer({
      files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
      skillVersions: {
        listSkillVersions: async () => { throw new Error("unexpected skill listing"); },
        downloadSkillVersion: async () => { throw new Error("unexpected skill download"); },
      },
      repositoryCredentials: { findGithubToken: async () => null },
      memoryStores: { mode: "native", snapshots: { materialize } },
    });
    const sandbox = {
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: async () => undefined,
      mountMemoryStore,
      setEnvVars,
    } as unknown as SandboxExecutor;

    await expect(preparer.prepare({
      workspaceId: "workspace_inputs",
      session,
      sandbox,
      runtimeGeneration: "runtime_generation_01",
    })).resolves.toBeUndefined();
    expect(materialize).toHaveBeenCalledWith({
      workspaceId: "workspace_inputs",
      sessionId: "session_inputs_01",
      memoryStoreId: "memory_01",
      access: "read_write",
      runtimeGeneration: "runtime_generation_01",
    });
    expect(mountMemoryStore).toHaveBeenCalledWith({
      storeName: "project-memory",
      storeId: "unused",
      readOnly: false,
    });
    expect(setEnvVars).toHaveBeenCalledWith({
      OMA_OUTPUTS_DIR: "/mnt/session/outputs",
    });
    expect(setEnvVars).toHaveBeenCalledWith({
      OMA_MEMORY_DIR: "/mnt/memory",
      OMA_MEMORY_PROJECT_MEMORY: "/mnt/memory/project-memory",
    });
  });

  it("fails closed when a skill archive contains a parent traversal", async () => {
    const preparer = new NodeManagedSessionInputPreparer({
      files: {
        downloadFile: vi.fn(async () => ({
          type: "found" as const,
          file: { content: bytes("FILE_INPUT_OK"), mimeType: "text/plain" },
        })),
      },
      skillVersions: {
        listSkillVersions: vi.fn(async () => ({
          type: "page" as const,
          page: {
            versions: [{
              id: "skv_inputs_01",
              createdAt: "2026-09-08T00:00:00.000Z",
              description: "unsafe",
              directory: "unsafe",
              name: "unsafe",
              skillId: "skill_inputs",
              version: "123",
            }],
            nextCursor: null,
          },
        })),
        downloadSkillVersion: vi.fn(async () => ({
          type: "found" as const,
          file: {
            content: zipSync({ "../SKILL.md": bytes("unsafe") }),
            filename: "unsafe.zip",
            mimeType: "application/zip",
          },
        })),
      },
      repositoryCredentials: { findGithubToken: async () => null },
      memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
    });
    const session = managedSession();
    session.resources = [];
    const sandbox = {
      writeFileBytes: vi.fn(async () => "written"),
      readFile: vi.fn(async () => ""),
      exec: vi.fn(async () => ""),
      sessionOutputMountCapabilities: () => ({ durability: "durable" as const }),
      mountSessionOutputs: vi.fn(async () => undefined),
    } as unknown as SandboxExecutor;

    await expect(preparer.prepare({
      workspaceId: "workspace_inputs",
      session,
      sandbox,
    })).rejects.toThrow(/unsafe skill archive path/i);
  });

  // Characterization (design §0.7 regression rule 1), locked before the
  // repository checkout moved into packages/session-runtime.
  // Behaviour change (shared checkout, CF semantics): the default branch is
  // cloned, then the branch is fetched + checked out, or created locally when
  // the remote lacks it, instead of failing the clone.
  it("clones the default branch, then checks out or creates the requested branch", async () => {
    const session = managedSession();
    session.agent.skills = [];
    session.resources = [{ ...session.resources[1]!, checkout: { type: "branch", name: "topic" } } as Session["resources"][number]];
    const gitCheckout = vi.fn(async () => undefined);
    const exec = vi.fn(async () => "");
    await new NodeManagedSessionInputPreparer({
      files: { downloadFile: async () => { throw new Error("unexpected file download"); } },
      skillVersions: {} as never,
      repositoryCredentials: { findGithubToken: async () => "ghp_private" },
      repositoryPlaceholder,
      memoryStores: { mode: "native", snapshots: { materialize: async () => ({ mountStoreId: "unused" }) } },
    }).prepareInputs({
      workspaceId: "workspace_inputs",
      session,
      sandbox: {
        exec, gitCheckout,
        readFile: async () => { throw new Error("missing"); },
        registerCommandSecrets: vi.fn(),
      } as unknown as SandboxExecutor,
    });
    expect(gitCheckout).toHaveBeenCalledWith("http://git.example.test/repository.git", { targetDir: "/workspace/repository" });
    expect(exec.mock.calls.map(([command]) => command)).toEqual([
      "git -C 'repository' config user.name \"Agent\" && git -C 'repository' config user.email \"agent@managed-agents.dev\"",
      "(git -C 'repository' fetch origin 'topic:refs/remotes/origin/topic' 2>/dev/null && git -C 'repository' checkout 'topic') || git -C 'repository' checkout -b 'topic'",
    ]);
  });
});

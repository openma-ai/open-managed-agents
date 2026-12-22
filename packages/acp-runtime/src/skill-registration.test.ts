import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

import { bindAcpAgentState } from "./native-state.js";
import {
  nativeSkillsDirectoryForAdapter,
  registerAcpHarnessSkills,
  supportsAcpMetaSystemPrompt,
} from "./skill-registration.js";

const execFileAsync = promisify(execFile);

describe("Native per-harness skill registration (ADR 0016)", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  function hostExec(cwd: string) {
    return {
      async exec(command: string) {
        const result = await execFileAsync("/bin/sh", ["-c", command], { cwd });
        return result.stdout;
      },
    };
  }

  it("registers mounted /oma/skills into Claude Code's $CLAUDE_CONFIG_DIR/skills outside the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "oma-skills-claude-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const oma = join(root, "oma");
    const skillDir = join(oma, "skills", "skill_1", "4", "repo-guide");
    await mkdir(workspace, { recursive: true });
    await mkdir(join(skillDir, "scripts"), { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "# Repo Guide\n");
    await writeFile(join(skillDir, "scripts", "run.sh"), "echo ok\n");

    const binding = bindAcpAgentState({
      sessionId: "sess_claude",
      agent: { id: "claude-acp", command: "claude-agent-acp" },
      stateRoot: join(oma, "harness-state"),
      agentHomesRoot: join(oma, "agent-homes"),
    });

    expect(supportsAcpMetaSystemPrompt(binding.adapterId)).toBe(true);
    expect(nativeSkillsDirectoryForAdapter(binding)).toBe(
      `${binding.agent.env?.CLAUDE_CONFIG_DIR}/skills`,
    );

    const registered = await registerAcpHarnessSkills(hostExec(workspace), {
      binding,
      workspaceRoot: workspace,
      skills: [{
        skillId: "skill_1",
        name: "repo-guide",
        manifestPath: join(skillDir, "SKILL.md"),
      }],
    });

    expect(registered).toEqual([{
      skillId: "skill_1",
      skillName: "repo-guide",
      sourceDir: skillDir,
      targetPath: join(binding.agent.env!.CLAUDE_CONFIG_DIR!, "skills", "repo-guide"),
      method: "symlink",
    }]);

    const linkStat = await lstat(registered[0]!.targetPath);
    expect(linkStat.isSymbolicLink()).toBe(true);
    expect(await readFile(join(registered[0]!.targetPath, "SKILL.md"), "utf8")).toBe("# Repo Guide\n");
    expect(await readFile(join(registered[0]!.targetPath, "scripts", "run.sh"), "utf8")).toBe("echo ok\n");
    // Workspace must remain completely untouched.
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(workspace)).toEqual([]);
  });

  it("registers mounted /oma/skills into Codex's $HOME/.agents/skills outside the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "oma-skills-codex-"));
    roots.push(root);
    const workspace = join(root, "app");
    const oma = join(root, "oma");
    const skillDir = join(oma, "skills", "skill_2", "1", "sql-helper");
    await mkdir(workspace, { recursive: true });
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "# SQL Helper\n");

    const binding = bindAcpAgentState({
      sessionId: "sess_codex",
      agent: { id: "codex-acp", command: "codex-acp" },
      stateRoot: join(oma, "harness-state"),
      agentHomesRoot: join(oma, "agent-homes"),
    });

    expect(supportsAcpMetaSystemPrompt(binding.adapterId)).toBe(false);
    expect(binding.agent.env?.HOME).toBe(`${binding.nativePath}/home`);
    expect(nativeSkillsDirectoryForAdapter(binding)).toBe(
      `${binding.agent.env?.HOME}/.agents/skills`,
    );

    const registered = await registerAcpHarnessSkills(hostExec(workspace), {
      binding,
      workspaceRoot: workspace,
      skills: [{
        skillId: "skill_2",
        name: "sql-helper",
        manifestPath: join(skillDir, "SKILL.md"),
      }],
    });

    expect(registered).toEqual([{
      skillId: "skill_2",
      skillName: "sql-helper",
      sourceDir: skillDir,
      targetPath: join(binding.agent.env!.HOME!, ".agents", "skills", "sql-helper"),
      method: "symlink",
    }]);
    expect(await readFile(join(registered[0]!.targetPath, "SKILL.md"), "utf8")).toBe("# SQL Helper\n");
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(workspace)).toEqual([]);
  });

  it("supports copy mode, collision disambiguation, and rejects unsafe paths or workspace overlap", async () => {
    const root = await mkdtemp(join(tmpdir(), "oma-skills-copy-"));
    roots.push(root);
    const workspace = join(root, "workspace");
    const oma = join(root, "oma");
    const dirA = join(oma, "skills", "skill_a", "1", "shared");
    const dirB = join(oma, "skills", "skill_b", "1", "shared");
    await mkdir(workspace, { recursive: true });
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    await writeFile(join(dirA, "SKILL.md"), "# Skill A\n");
    await writeFile(join(dirB, "SKILL.md"), "# Skill B\n");

    const binding = bindAcpAgentState({
      sessionId: "sess_copy",
      agent: { id: "claude-acp", command: "claude-agent-acp" },
      stateRoot: join(oma, "harness-state"),
      agentHomesRoot: join(oma, "agent-homes"),
    });

    const registered = await registerAcpHarnessSkills(hostExec(workspace), {
      binding,
      workspaceRoot: workspace,
      mode: "copy",
      skills: [
        { skillId: "skill_a", name: "shared", manifestPath: join(dirA, "SKILL.md") },
        { skillId: "skill_b", name: "shared", manifestPath: join(dirB, "SKILL.md") },
      ],
    });

    expect(registered.map((r) => [r.skillName, r.method])).toEqual([
      ["shared", "copy"],
      ["shared-skill_b", "copy"],
    ]);
    expect((await lstat(registered[0]!.targetPath)).isSymbolicLink()).toBe(false);
    expect(await readFile(join(registered[0]!.targetPath, "SKILL.md"), "utf8")).toBe("# Skill A\n");
    expect(await readFile(join(registered[1]!.targetPath, "SKILL.md"), "utf8")).toBe("# Skill B\n");

    // Refuses to register inside the task workspace root.
    await expect(registerAcpHarnessSkills(hostExec(workspace), {
      binding: {
        ...binding,
        agent: { ...binding.agent, env: { CLAUDE_CONFIG_DIR: join(workspace, ".claude") } },
      },
      workspaceRoot: workspace,
      skills: [{ skillId: "skill_a", manifestPath: join(dirA, "SKILL.md") }],
    })).rejects.toThrow("inside workspace root");

    // Refuses path traversal in manifestPath.
    await expect(registerAcpHarnessSkills(hostExec(workspace), {
      binding,
      skills: [{ skillId: "bad", manifestPath: "/oma/skills/../etc/SKILL.md" }],
    })).rejects.toThrow("Unsafe");
  });

  it("maps native skills directories for all supported ACP adapters and returns null for opaque", () => {
    for (const [id, suffix] of [
      ["claude-acp", "/native/skills"],
      ["codex-acp", "/native/home/.agents/skills"],
      ["gemini", "/native/.gemini/skills"],
      ["pi-acp", "/native/home/.pi/agent/skills"],
      ["opencode", "/native/xdg-config/opencode/skills"],
      ["goose", "/native/xdg-config/goose/skills"],
      ["github-copilot-cli", "/native/home/.copilot/skills"],
      ["qwen-code", "/native/home/.qwen/skills"],
      ["kimi", "/native/share/skills"],
      ["hermes", "/native/skills"],
    ] as const) {
      const binding = bindAcpAgentState({ sessionId: "s", agent: { id, command: id } });
      expect(nativeSkillsDirectoryForAdapter(binding)).toBe(
        `/oma/agent-homes/acp/s/${binding.adapterId}/v1${suffix}`,
      );
    }

    const opaque = bindAcpAgentState({ sessionId: "s", agent: { command: "unknown-acp" } });
    expect(nativeSkillsDirectoryForAdapter(opaque)).toBeNull();
  });
});

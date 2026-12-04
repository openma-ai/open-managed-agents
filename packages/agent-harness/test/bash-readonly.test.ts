import { describe, expect, it } from "vitest";
import {
  bashToolExecutionCapability,
  isReadOnlyBashCommand,
  mcpToolExecutionCapability,
} from "../src/tool-capabilities";

describe("CC-style read-only bash classifier", () => {
  it.each([
    "ls",
    "ls -la /workspace",
    "pwd",
    "cat /workspace/README.md",
    "cat /workspace/a.txt | wc -l",
    "rg 'TODO' src/ 2>/dev/null | head -n 20",
    "grep -rn \"pattern\" packages/ 2>&1 | sort -u | head -n 50",
    "git status",
    "git -C /workspace status --short",
    "git --no-pager log -n 10 --oneline",
    "git diff HEAD~1 -- packages/",
    "git branch -a",
    "git branch --show-current",
    "git branch --list 'feat/*'",
    "git tag -l 'v*'",
    "git remote -v",
    "git remote show origin",
    "find src -name '*.ts' -type f",
    "fd -e ts src/",
    "stat /workspace/package.json && sha256sum /workspace/package.json",
    "jq '.name' package.json",
    "tail -n 30 /tmp/log.txt",
    "date -u",
  ])("classifies strictly read-only command as parallel_safe: %s", (cmd) => {
    expect(isReadOnlyBashCommand(cmd)).toBe(true);
    expect(bashToolExecutionCapability({ command: cmd })).toEqual({
      concurrency: "parallel_safe",
      sideEffects: false,
      resourceKey: "dir:/",
    });
  });

  it.each([
    "",
    "   ",
    "rm -rf /tmp/x",
    "touch a.txt",
    "mkdir -p foo",
    "echo hi > out.txt",
    "cat a.txt >> b.txt",
    "ls 1>/tmp/out",
    "ls 2>/tmp/err",
    "ls &>/dev/null",
    "cat < input.txt",
    "ls; rm -rf /tmp/x",
    "ls &",
    "ls\nrm -rf /tmp/x",
    "echo $(rm -rf /tmp/x)",
    "echo \"$(whoami)\"",
    "echo `whoami`",
    "echo $HOME",
    "(ls)",
    "{ ls; }",
    "LD_PRELOAD=/tmp/evil.so ls",
    "./ls",
    "/bin/ls",
    "cat 'unclosed",
    "cat \"unclosed",
    "ls \\",
    "ls |",
    "| ls",
    "ls &&",
    "ls | tee out.txt",
    "sed -i 's/a/b/' file.txt",
    "awk '{print}' file.txt",
    "python3 -c 'print(1)'",
    "node -e 'console.log(1)'",
    "npm test",
    "sort -o sorted.txt in.txt",
    "sort -uo sorted.txt in.txt",
    "rg --pre=sh pattern",
    "find . -exec rm {} +",
    "find . -delete",
    "fd -x rm {}",
    "tail -f /tmp/log.txt",
    "date -s '2026-01-01'",
    "git commit -m 'msg'",
    "git checkout main",
    "git push origin main",
    "git -c core.fsmonitor=evil status",
    "git diff --output=patch.diff",
    "git diff --ext-diff",
    "git branch new-branch",
    "git branch -D old-branch",
    "git tag v1.0.0",
    "git tag -d v1.0.0",
    "git remote add evil https://example.com",
  ])("fails closed to exclusive for mutating, compound, or ambiguous command: %s", (cmd) => {
    expect(isReadOnlyBashCommand(cmd)).toBe(false);
    expect(bashToolExecutionCapability({ command: cmd })).toEqual({
      concurrency: "exclusive",
      sideEffects: true,
    });
  });

  it("fails closed on non-string or missing command arguments", () => {
    expect(isReadOnlyBashCommand(null)).toBe(false);
    expect(isReadOnlyBashCommand(42)).toBe(false);
    expect(bashToolExecutionCapability(null)).toEqual({ concurrency: "exclusive", sideEffects: true });
    expect(bashToolExecutionCapability({})).toEqual({ concurrency: "exclusive", sideEffects: true });
  });
});

describe("CC-style MCP annotation capability resolution", () => {
  it("enables parallel_safe only when readOnlyHint is true and destructiveHint is not true", () => {
    expect(mcpToolExecutionCapability({})).toEqual({ concurrency: "exclusive", sideEffects: true });
    expect(mcpToolExecutionCapability({ annotations: {} })).toEqual({ concurrency: "exclusive", sideEffects: true });
    expect(mcpToolExecutionCapability({ annotations: { readOnlyHint: false } })).toEqual({ concurrency: "exclusive", sideEffects: true });
    expect(mcpToolExecutionCapability({ annotations: { readOnlyHint: true, destructiveHint: true } })).toEqual({ concurrency: "exclusive", sideEffects: true });
    expect(mcpToolExecutionCapability({ annotations: { readOnlyHint: true } })).toEqual({ concurrency: "parallel_safe", sideEffects: false });
    expect(mcpToolExecutionCapability({ annotations: { readOnlyHint: true, destructiveHint: false } })).toEqual({ concurrency: "parallel_safe", sideEffects: false });
  });
});

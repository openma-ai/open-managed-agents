import { spawnSync } from "node:child_process";

const checks = [
  ["whitespace", ["git", "diff", "--check"]],
  ["lint", ["pnpm", "run", "lint"]],
  ["typecheck", ["pnpm", "exec", "tsc", "--noEmit"]],
  ["test wiring", ["node", "scripts/check-test-wiring.mjs"]],
  ["architecture", ["pnpm", "run", "test:architecture"]],
  ["fvdd", ["pnpm", "run", "test:fvdd"]],
];

// Strip GIT_* hook environment variables (e.g. GIT_DIR, GIT_INDEX_FILE,
// GIT_WORK_TREE) inherited from `.githooks/pre-push` so subprocess tests that
// run `git init` in temporary repositories cannot mutate the active worktree.
const cleanEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) {
  if (key.startsWith("GIT_")) delete cleanEnv[key];
}

for (const [name, command] of checks) {
  console.log(`[pre-push] ${name}`);
  const result = spawnSync(command[0], command.slice(1), { stdio: "inherit", env: cleanEnv });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`[pre-push] ${name} failed`);
    process.exit(result.status ?? 1);
  }
}

console.log("[pre-push] all checks passed");

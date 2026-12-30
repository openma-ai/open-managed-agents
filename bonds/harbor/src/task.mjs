/**
 * Open Managed Agents v2 — Harbor Task Loader, Content Digest & Reward Parser (`bonds/harbor/src/task.mjs`).
 *
 * Implements the standard Harbor task directory specification (zero external dependencies):
 *   <task-dir>/
 *     task.toml              (metadata, [verifier], [agent], [environment])
 *     instruction.md         (prompt sent to agent as first user.message)
 *     environment/           (Dockerfile and/or seed workspace files)
 *     solution/solve.sh      (oracle reference solution)
 *     tests/test.sh          (verifier script writing /logs/verifier/reward.json or reward.txt)
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

/**
 * Minimal deterministic TOML subset parser for Harbor `task.toml`
 * (supports `[section]` headers, single/multi-line arrays, string/number/boolean values, and `#` comments).
 */
export function parseHarborTaskToml(raw) {
  const out = {};
  let section = out;
  const rawLines = String(raw || "").split(/\r?\n/);

  const stripTomlComment = (line) => {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === "\\" && inDouble) {
        i += 1;
        continue;
      }
      if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === "#" && !inSingle && !inDouble) return line.slice(0, i);
    }
    return line;
  };

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = stripTomlComment(rawLines[idx]).trim();
    if (!line) continue;
    const arrSecMatch = line.match(/^\[\[([A-Za-z0-9_.-]+)\]\]$/);
    if (arrSecMatch) {
      const parts = arrSecMatch[1].split(".");
      let cur = out;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const p = parts[i];
        if (!cur[p] || typeof cur[p] !== "object") cur[p] = {};
        cur = cur[p];
      }
      const last = parts[parts.length - 1];
      if (!Array.isArray(cur[last])) cur[last] = [];
      const item = {};
      cur[last].push(item);
      section = item;
      continue;
    }
    const secMatch = line.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (secMatch) {
      const parts = secMatch[1].split(".");
      let cur = out;
      for (const p of parts) {
        if (!cur[p] || typeof cur[p] !== "object") cur[p] = {};
        cur = cur[p];
      }
      section = cur;
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1];
    let valRaw = kv[2].trim();
    if (valRaw.startsWith("[") && !valRaw.endsWith("]")) {
      const parts = [valRaw];
      while (idx + 1 < rawLines.length) {
        idx += 1;
        const nextLine = stripTomlComment(rawLines[idx]).trim();
        if (!nextLine) continue;
        parts.push(nextLine);
        if (nextLine.endsWith("]")) break;
      }
      valRaw = parts.join(" ");
    }
    if (valRaw === "true") section[key] = true;
    else if (valRaw === "false") section[key] = false;
    else if (/^-?\d+(\.\d+)?$/.test(valRaw)) section[key] = Number(valRaw);
    else if (valRaw.startsWith("[") && valRaw.endsWith("]")) {
      const cleanedJson = valRaw.replace(/,\s*\]/g, "]");
      try {
        section[key] = JSON.parse(cleanedJson);
      } catch {
        section[key] = cleanedJson
          .slice(1, -1)
          .split(",")
          .map((s) => s.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean);
      }
    } else if (
      (valRaw.startsWith('"') && valRaw.endsWith('"')) ||
      (valRaw.startsWith("'") && valRaw.endsWith("'"))
    ) {
      section[key] = valRaw.slice(1, -1);
    } else {
      section[key] = valRaw;
    }
  }
  return out;
}

function walkTreeFiles(rootDir, currentDir = rootDir, acc = []) {
  if (!existsSync(currentDir)) return acc;
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const ent of entries) {
    const abs = join(currentDir, ent.name);
    if (ent.isDirectory()) {
      walkTreeFiles(rootDir, abs, acc);
    } else if (ent.isFile()) {
      const rel = relative(rootDir, abs).replaceAll("\\", "/");
      if (rel.startsWith("..") || rel.startsWith("/")) {
        throw new Error(`Unsafe task file path: ${rel}`);
      }
      const st = statSync(abs);
      const bytes = readFileSync(abs);
      const executable = (st.mode & 0o111) !== 0 || rel.endsWith(".sh");
      acc.push({ path: rel, bytes, executable });
    }
  }
  return acc;
}

/**
 * Parses minimal Dockerfile `FROM`, `WORKDIR`, and `ENV` instructions for runtime metadata.
 */
export function parseDockerfileHints(dockerfileText) {
  let baseImage = "alpine:3.20";
  let workdir = "/workspace";
  const env = {};
  for (const rawLine of String(dockerfileText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fromMatch = line.match(/^FROM\s+([^\s]+)/i);
    if (fromMatch) baseImage = fromMatch[1];
    const wdMatch = line.match(/^WORKDIR\s+(.+)$/i);
    if (wdMatch) workdir = wdMatch[1].trim();
    const envEq = line.match(/^ENV\s+([A-Za-z_][A-Za-z0-9_]*)=(.+)$/i);
    if (envEq) env[envEq[1]] = envEq[2].trim().replace(/^["']|["']$/g, "");
  }
  return { baseImage, workdir, env };
}

/**
 * Loads a Harbor task directory, validates required files, and computes a deterministic SHA-256 content digest.
 */
export function loadHarborTask(taskDir) {
  const absDir = resolve(taskDir);
  if (!existsSync(absDir)) {
    throw new Error(`Harbor task directory not found: ${absDir}`);
  }
  const taskTomlPath = join(absDir, "task.toml");
  const instructionPath = join(absDir, "instruction.md");
  if (!existsSync(taskTomlPath)) {
    throw new Error(`Missing required Harbor task.toml in ${absDir}`);
  }
  if (!existsSync(instructionPath)) {
    throw new Error(`Missing required Harbor instruction.md in ${absDir}`);
  }

  const rawToml = readFileSync(taskTomlPath, "utf8");
  const config = parseHarborTaskToml(rawToml);
  const instruction = readFileSync(instructionPath, "utf8");

  const envFiles = walkTreeFiles(join(absDir, "environment"));
  const solutionFiles = walkTreeFiles(join(absDir, "solution"));
  const testFiles = walkTreeFiles(join(absDir, "tests"));

  if (!testFiles.some((f) => f.path === "test.sh")) {
    throw new Error(`Missing required Harbor tests/test.sh in ${absDir}`);
  }

  const dockerfileEntry = envFiles.find((f) => f.path === "Dockerfile");
  const dockerfile = dockerfileEntry ? dockerfileEntry.bytes.toString("utf8") : null;
  const hints = parseDockerfileHints(dockerfile || "");
  const workspaceSeedFiles = envFiles.filter((f) => f.path !== "Dockerfile");

  const hasher = createHash("sha256");
  hasher.update("harbor-task/v1\n");
  hasher.update(rawToml);
  hasher.update("\0");
  hasher.update(instruction);
  for (const [group, list] of [
    ["environment", envFiles],
    ["solution", solutionFiles],
    ["tests", testFiles],
  ]) {
    for (const f of list) {
      hasher.update(`\0${group}/${f.path}\0`);
      hasher.update(f.bytes);
    }
  }
  const digest = `sha256:${hasher.digest("hex")}`;

  const id = String(config.task?.name || config.metadata?.name || config.name || basename(absDir));
  const agentTimeoutSec = Number(config.agent?.timeout_sec ?? 120);
  const verifierTimeoutSec = Number(config.verifier?.timeout_sec ?? 60);
  const verifierMode = String(config.verifier?.environment_mode || "same");
  const verifierDockerfileEntry = testFiles.find((f) => f.path === "Dockerfile");
  const verifierDockerfile = verifierDockerfileEntry
    ? verifierDockerfileEntry.bytes.toString("utf8")
    : null;
  const artifacts = Array.isArray(config.artifacts) ? config.artifacts.map(String) : [];
  const dockerImage = String(
    config.environment?.docker_image || config.environment?.image || hints.baseImage,
  );

  return {
    id,
    dir: absDir,
    digest,
    config,
    instruction,
    dockerfile,
    verifierDockerfile,
    verifierMode,
    artifacts,
    cpus: Number(config.environment?.cpus ?? 2),
    memoryMb: Number(config.environment?.memory_mb ?? 2048),
    storageMb: Number(config.environment?.storage_mb ?? 10240),
    allowInternet: config.environment?.allow_internet !== false,
    dockerImage,
    workdir: hints.workdir,
    env: hints.env,
    agentTimeoutMs: Math.max(1000, agentTimeoutSec * 1000),
    verifierTimeoutMs: Math.max(1000, verifierTimeoutSec * 1000),
    workspaceSeedFiles,
    solutionFiles,
    testFiles,
  };
}

/**
 * Harbor canonical reward parser:
 * - `reward.json`: JSON object of finite numeric scores (or scalar number -> `{ reward: n }`)
 * - `reward.txt`: single finite number -> `{ reward: n }`
 */
export function parseHarborRewards(kind, content) {
  const trimmed = String(content || "").trim();
  if (!trimmed) {
    throw new Error(`Harbor reward ${kind} file is empty`);
  }
  if (kind === "text") {
    const val = Number(trimmed);
    if (!Number.isFinite(val)) {
      throw new Error(`Non-finite Harbor text reward: ${JSON.stringify(trimmed)}`);
    }
    return { reward: val };
  }
  const parsed = JSON.parse(trimmed);
  const entries =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? Object.entries(parsed)
      : [["reward", parsed]];
  const rewards = {};
  for (const [k, v] of entries) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`Non-finite Harbor JSON reward for '${k}': ${JSON.stringify(v)}`);
    }
    rewards[k] = v;
  }
  return rewards;
}

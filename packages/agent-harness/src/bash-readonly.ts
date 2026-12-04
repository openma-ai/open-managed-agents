import type { ResolvedToolExecutionCapability } from "@open-managed-agents/session-runtime-contract/tool-dispatch";

const MAX_COMMAND_LENGTH = 4096;

/** Commands with no mutating or arbitrary-execution flags in standard POSIX/GNU/BSD forms. */
const PURE_READ_ONLY_COMMANDS = new Set([
  "ls",
  "pwd",
  "whoami",
  "id",
  "uname",
  "wc",
  "head",
  "cat",
  "nl",
  "tac",
  "rev",
  "cut",
  "tr",
  "uniq",
  "diff",
  "cmp",
  "comm",
  "file",
  "stat",
  "readlink",
  "realpath",
  "dirname",
  "basename",
  "du",
  "df",
  "printenv",
  "which",
  "true",
  "false",
  "echo",
  "printf",
  "md5sum",
  "sha256sum",
  "sha1sum",
  "shasum",
  "cksum",
  "od",
  "hexdump",
  "strings",
  "tree",
  "grep",
  "egrep",
  "fgrep",
  "ps",
  "uptime",
  "free",
  "nproc",
  "jq",
]);

const FIND_UNSAFE_FLAGS = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "grep",
  "blame",
  "describe",
  "shortlog",
  "rev-list",
  "merge-base",
  "cat-file",
  "for-each-ref",
  "name-rev",
  "show-ref",
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set(["-C", "--git-dir", "--work-tree"]);
const GIT_GLOBAL_BOOL_FLAGS = new Set(["--no-pager", "-P", "--bare"]);

const GIT_BRANCH_READ_ONLY_FLAGS = new Set([
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "-l",
  "--list",
  "--show-current",
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
  "--sort",
  "--format",
  "--abbrev",
  "--no-abbrev",
  "--color",
  "--no-color",
]);

const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--merged",
  "--no-merged",
  "--contains",
  "--no-contains",
  "--sort",
  "--format",
  "--abbrev",
  "--color",
]);

const GIT_TAG_READ_ONLY_FLAGS = new Set([
  "-l",
  "--list",
  "-n",
  "--sort",
  "--format",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--color",
  "--no-color",
]);

const GIT_TAG_VALUE_FLAGS = new Set([
  "--sort",
  "--format",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--color",
]);

function isWordBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === " " || ch === "\t" || ch === "|" || ch === "&";
}

/**
 * Tokenize a single-line bash command into pipeline / logical-chain segments.
 * Fails closed (`null`) on any multiline input, expansion (`$`, backtick),
 * subshell/grouping (`(`, `)`, `{`, `}`), `;`, background `&`, input/output
 * redirections (except exact `2>/dev/null` and `2>&1`), or unclosed quotes.
 */
function parseSimpleReadOnlySegments(command: string): string[][] | null {
  if (command.length === 0 || command.length > MAX_COMMAND_LENGTH) return null;
  if (/[\n\r\0]/.test(command)) return null;

  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let currentToken = "";
  let inToken = false;

  const flushToken = (): void => {
    if (inToken) {
      currentSegment.push(currentToken);
      currentToken = "";
      inToken = false;
    }
  };

  const flushSegment = (): boolean => {
    flushToken();
    if (currentSegment.length === 0) return false;
    segments.push(currentSegment);
    currentSegment = [];
    return true;
  };

  for (let i = 0; i < command.length; ) {
    const ch = command[i]!;

    if (ch === " " || ch === "\t") {
      flushToken();
      i += 1;
      continue;
    }

    // Pipeline `|` and logical `||`
    if (ch === "|") {
      if (!flushSegment()) return null;
      i += command[i + 1] === "|" ? 2 : 1;
      continue;
    }

    // Logical `&&` allowed; single `&` (background / `&>`) rejected.
    if (ch === "&") {
      if (command[i + 1] !== "&") return null;
      if (!flushSegment()) return null;
      i += 2;
      continue;
    }

    // Reject shell metacharacters that can hide arbitrary execution or writes.
    if (
      ch === ";" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}" ||
      ch === "`" ||
      ch === "$" ||
      ch === "<"
    ) {
      return null;
    }

    // Allow ONLY standalone stderr discard/merge `2>/dev/null` or `2>&1`.
    if (ch === ">") {
      if (inToken && currentToken === "2") {
        if (
          command.startsWith(">/dev/null", i) &&
          isWordBoundary(command[i + ">/dev/null".length])
        ) {
          currentToken = "";
          inToken = false;
          i += ">/dev/null".length;
          continue;
        }
        if (
          command.startsWith(">&1", i) &&
          isWordBoundary(command[i + ">&1".length])
        ) {
          currentToken = "";
          inToken = false;
          i += ">&1".length;
          continue;
        }
      }
      return null;
    }

    // Single-quoted literal string.
    if (ch === "'") {
      inToken = true;
      i += 1;
      let closed = false;
      while (i < command.length) {
        if (command[i] === "'") {
          closed = true;
          i += 1;
          break;
        }
        currentToken += command[i]!;
        i += 1;
      }
      if (!closed) return null;
      continue;
    }

    // Double-quoted string: reject `$` and backticks inside double quotes.
    if (ch === '"') {
      inToken = true;
      i += 1;
      let closed = false;
      while (i < command.length) {
        const inner = command[i]!;
        if (inner === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (inner === "$" || inner === "`") return null;
        if (inner === "\\") {
          if (i + 1 >= command.length) return null;
          currentToken += command[i + 1]!;
          i += 2;
          continue;
        }
        currentToken += inner;
        i += 1;
      }
      if (!closed) return null;
      continue;
    }

    // Backslash escape outside quotes.
    if (ch === "\\") {
      if (i + 1 >= command.length) return null;
      inToken = true;
      currentToken += command[i + 1]!;
      i += 2;
      continue;
    }

    inToken = true;
    currentToken += ch;
    i += 1;
  }

  if (!flushSegment()) return null;
  return segments;
}

function hasShortFlag(arg: string, letter: string): boolean {
  if (!arg.startsWith("-") || arg.startsWith("--") || arg.length < 2) return false;
  return arg.slice(1).includes(letter);
}

function isReadOnlyGitCommand(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) break;
    if (GIT_GLOBAL_BOOL_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      if (i + 1 >= args.length) return false;
      i += 2;
      continue;
    }
    if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=")) {
      i += 1;
      continue;
    }
    // Reject unknown/mutating global flags such as `-c`, `--config-env`, `--exec-path`.
    return false;
  }

  const subcommand = args[i];
  if (!subcommand) return false;
  const rest = args.slice(i + 1);

  if (GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) {
    return true;
  }

  if (subcommand === "diff") {
    for (const arg of rest) {
      if (
        arg === "--output" ||
        arg.startsWith("--output=") ||
        arg === "--ext-diff" ||
        arg === "--textconv"
      ) {
        return false;
      }
    }
    return true;
  }

  if (subcommand === "branch") {
    let explicitList = false;
    let positional = 0;
    for (let j = 0; j < rest.length; j += 1) {
      const arg = rest[j]!;
      if (arg === "--") return false;
      if (arg === "-l" || arg === "--list") {
        explicitList = true;
        continue;
      }
      const eq = arg.indexOf("=");
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      if (arg.startsWith("-")) {
        if (!GIT_BRANCH_READ_ONLY_FLAGS.has(flag)) return false;
        if (eq < 0 && GIT_BRANCH_VALUE_FLAGS.has(flag)) {
          if (j + 1 >= rest.length) return false;
          j += 1;
        }
        continue;
      }
      positional += 1;
    }
    // Without `--list`, positional arguments to `git branch` create a branch.
    return positional === 0 || explicitList;
  }

  if (subcommand === "tag") {
    let explicitList = false;
    let positional = 0;
    for (let j = 0; j < rest.length; j += 1) {
      const arg = rest[j]!;
      if (arg === "--") return false;
      if (arg === "-l" || arg === "--list") {
        explicitList = true;
        continue;
      }
      const eq = arg.indexOf("=");
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      if (arg.startsWith("-")) {
        if (!GIT_TAG_READ_ONLY_FLAGS.has(flag)) return false;
        if (eq < 0 && GIT_TAG_VALUE_FLAGS.has(flag)) {
          if (j + 1 >= rest.length) return false;
          j += 1;
        }
        continue;
      }
      positional += 1;
    }
    // Without `--list`, positional arguments to `git tag` create a tag.
    return positional === 0 || explicitList;
  }

  if (subcommand === "remote") {
    if (rest.length === 0) return true;
    if (rest.length === 1 && (rest[0] === "-v" || rest[0] === "--verbose")) return true;
    if (rest.length === 2 && (rest[0] === "show" || rest[0] === "get-url")) return true;
    return false;
  }

  return false;
}

function isReadOnlySegment(argv: readonly string[]): boolean {
  const cmd = argv[0];
  if (!cmd || cmd.includes("/") || cmd.includes("=") || cmd.startsWith("-")) {
    return false;
  }
  const args = argv.slice(1);

  if (PURE_READ_ONLY_COMMANDS.has(cmd)) {
    return true;
  }

  if (cmd === "date") {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg === "-s" || arg === "--set" || arg.startsWith("--set=") || hasShortFlag(arg, "s")) {
        return false;
      }
    }
    return true;
  }

  if (cmd === "tail") {
    for (const arg of args) {
      if (arg === "--") break;
      if (
        arg === "-f" ||
        arg === "-F" ||
        arg === "--follow" ||
        arg.startsWith("--follow=") ||
        hasShortFlag(arg, "f") ||
        hasShortFlag(arg, "F")
      ) {
        return false;
      }
    }
    return true;
  }

  if (cmd === "sort") {
    for (const arg of args) {
      if (arg === "--") break;
      if (
        arg === "-o" ||
        arg === "--output" ||
        arg.startsWith("--output=") ||
        hasShortFlag(arg, "o")
      ) {
        return false;
      }
    }
    return true;
  }

  if (cmd === "rg") {
    for (const arg of args) {
      if (arg === "--") break;
      if (
        arg === "--pre" ||
        arg.startsWith("--pre=") ||
        arg === "--pre-glob" ||
        arg.startsWith("--pre-glob=")
      ) {
        return false;
      }
    }
    return true;
  }

  if (cmd === "fd") {
    for (const arg of args) {
      if (arg === "--") break;
      if (
        arg === "-x" ||
        arg === "-X" ||
        arg === "--exec" ||
        arg.startsWith("--exec=") ||
        arg === "--exec-batch" ||
        arg.startsWith("--exec-batch=") ||
        hasShortFlag(arg, "x") ||
        hasShortFlag(arg, "X")
      ) {
        return false;
      }
    }
    return true;
  }

  if (cmd === "find") {
    for (const arg of args) {
      if (FIND_UNSAFE_FLAGS.has(arg)) return false;
    }
    return true;
  }

  if (cmd === "git") {
    return isReadOnlyGitCommand(args);
  }

  return false;
}

/**
 * CC-style fail-closed read-only bash classifier.
 * Returns `true` only when every command in the pipeline/chain parses cleanly
 * without expansions or unsafe redirections and belongs to the audited read-only set.
 */
export function isReadOnlyBashCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const segments = parseSimpleReadOnlySegments(command.trim());
  if (!segments || segments.length === 0) return false;
  return segments.every(isReadOnlySegment);
}

/**
 * Per-call execution capability resolver for `bash`:
 * - Strictly read-only commands resolve to `parallel_safe` with `resourceKey: "dir:/"`
 *   so they run concurrently with other read-only tools while still respecting
 *   admission barriers behind queued `write` / `edit` mutations.
 * - All mutating, compound, or unrecognized commands fail closed to `exclusive`.
 */
export function bashToolExecutionCapability(args: unknown): ResolvedToolExecutionCapability {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const command = (args as { command?: unknown }).command;
    if (isReadOnlyBashCommand(command)) {
      return {
        concurrency: "parallel_safe",
        sideEffects: false,
        resourceKey: "dir:/",
      };
    }
  }
  return {
    concurrency: "exclusive",
    sideEffects: true,
  };
}

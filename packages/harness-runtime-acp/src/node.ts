import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import {
  SESSION_PLATFORM_ROOT,
  SESSION_WORKSPACE_ROOT,
  type SessionSkillResourceFact,
} from "@open-managed-agents/runtime-resource-contract";

import type {
  AcpStatefulAgentSpec,
} from "@open-managed-agents/acp-runtime/native-state";
import { parsePiInstalledHarnessVersion } from "@open-managed-agents/acp-runtime/registry-pins";
import {
  captureAcpSandboxAgentState,
  hasRequiredAcpSandboxAgentState,
  materializeAcpSandboxAgentState,
  prepareAcpSandboxAgent,
  registerAcpHarnessSkills,
  releaseAcpSandboxAgentState,
  restoreAcpSandboxAgentState,
  type AcpSandboxAgentPreparation,
  type AcpSandboxAgentStatePort,
} from "@open-managed-agents/acp-runtime/sandbox-agent";
import {
  recoverAcpContext,
  type AcpCanonicalPosition,
  type AcpCompactionBoundaryPayload,
  type AcpCompactionPersistenceResult,
  type AcpRecoveryEvent,
  type AcpRecoverySummarizer,
  type RecoverAcpContextResult,
} from "@open-managed-agents/agent-harness";
import type { ManagedRecoveryEvent } from "./semantic-recovery.js";
import type { AcpSession, AcpRuntime, SessionOptions } from "@open-managed-agents/acp-runtime";
import type {
  SessionHostEvent,
  SessionStartCommand,
} from "@openma/common/session-kernel";

import type {
  ManagedHarnessRecoveryReason,
  ManagedHarnessSessionStartCommand,
  ManagedHarnessSessionStatePort,
  ManagedHarnessSessionStatePreparation,
} from "./index.js";

export interface NodeAcpHarnessStateIo extends AcpSandboxAgentStatePort {
  readFile(path: string): Promise<string>;
  writeFileBytes(path: string, content: Uint8Array): Promise<void>;
  /** Host directory backing `/oma` (`PLATFORM_ROOT`). When absent, protocol
   * `/oma` paths are handled natively by the backing sandbox/container. */
  readonly platformPath?: string;
}

export interface NodeAcpHarnessStateIoOptions {
  /** Actual path mounted at the protocol-level `/workspace`. */
  workspacePath?: string;
  /** Actual host path backing `/oma` (`SESSION_PLATFORM_ROOT`). Outside
   * containers (e.g. host tests on macOS or temp workspaces), defaults to a
   * sibling directory outside `workspacePath` so nothing is written into the
   * task workspace and `/oma` is never touched on read-only host filesystems. */
  platformPath?: string;
}

const OMA_ROOT_TOKEN = /(^|[\s'"=:(`])(\/oma)(?=$|[\/\s'"`;:)|&<>])/g;

function isWritablePlatformRoot(): boolean {
  try {
    accessSync(SESSION_PLATFORM_ROOT, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isUnderTmpdir(path: string): boolean {
  const normalized = resolve(path);
  const tmp = resolve(tmpdir());
  return normalized === tmp
    || normalized.startsWith(`${tmp}/`)
    || normalized.startsWith("/tmp/")
    || normalized.startsWith("/private/tmp/");
}

/**
 * Resolve the host directory that backs `/oma` (`SESSION_PLATFORM_ROOT`) for
 * an in-process Node supervisor or test fixture.
 *
 * Inside a real container where `/oma` is writable and `workspacePath` is not
 * an isolated host temp directory, this returns `/oma`. On host-backed tests
 * (e.g. macOS or temp workspaces), it returns a dedicated sibling directory
 * outside `workspacePath` so task directories stay completely clean and
 * concurrent tests never collide.
 */
export function resolveHostPlatformPath(
  workspacePath: string = SESSION_WORKSPACE_ROOT,
  explicitPlatformPath?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (explicitPlatformPath !== undefined && explicitPlatformPath.length > 0) {
    return explicitPlatformPath;
  }
  const envRoot = env.OPENMA_PLATFORM_ROOT?.trim();
  if (envRoot) return envRoot;
  if (isWritablePlatformRoot() && !isUnderTmpdir(workspacePath)) {
    return SESSION_PLATFORM_ROOT;
  }
  const localSandboxOma = join(workspacePath, ".mnt", "oma");
  if (workspacePath !== SESSION_WORKSPACE_ROOT && existsSync(localSandboxOma)) {
    return localSandboxOma;
  }
  if (workspacePath !== SESSION_WORKSPACE_ROOT && workspacePath !== "/") {
    return join(dirname(workspacePath), `.oma-platform-${basename(workspacePath)}`);
  }
  return join(tmpdir(), "openma-platform");
}

/** Node filesystem/process adapter used from inside Docker, MicroVMs and
 * other Node-capable sandbox images. It contains no durable-store logic. */
export function createNodeAcpHarnessStateIo(
  options: NodeAcpHarnessStateIoOptions = {},
): NodeAcpHarnessStateIo {
  const workspacePath = options.workspacePath ?? SESSION_WORKSPACE_ROOT;
  const platformPath = resolveHostPlatformPath(workspacePath, options.platformPath);
  const resolveProtocolPath = (path: string): string => {
    if (path === SESSION_PLATFORM_ROOT) return platformPath;
    if (path.startsWith(`${SESSION_PLATFORM_ROOT}/`)) {
      return join(platformPath, path.slice(SESSION_PLATFORM_ROOT.length + 1));
    }
    if (path === SESSION_WORKSPACE_ROOT) return workspacePath;
    if (path.startsWith(`${SESSION_WORKSPACE_ROOT}/`)) {
      return join(workspacePath, path.slice(SESSION_WORKSPACE_ROOT.length + 1));
    }
    return path;
  };
  const rewriteCommand = (command: string): string => (
    platformPath === SESSION_PLATFORM_ROOT
      ? command
      : command.replace(OMA_ROOT_TOKEN, (_match, lead: string) => `${lead}${platformPath}`)
  );
  return {
    platformPath,
    async readFile(path) {
      return readFile(resolveProtocolPath(path), "utf8");
    },
    async writeFile(path, content) {
      const resolved = resolveProtocolPath(path);
      await mkdir(dirname(resolved), { recursive: true });
      await writeFile(resolved, content);
    },
    async writeFileBytes(path, content) {
      const resolved = resolveProtocolPath(path);
      await mkdir(dirname(resolved), { recursive: true });
      await writeFile(resolved, content);
    },
    async exec(command) {
      const result = await promisify(execFile)("/bin/sh", ["-c", rewriteCommand(command)], {
        cwd: workspacePath,
        maxBuffer: 16 * 1024 * 1024,
      });
      return result.stdout;
    },
  };
}

export interface AcpHarnessResolvedSession {
  agent: AcpStatefulAgentSpec;
  restart?: SessionOptions["restart"];
  clientCallbacks?: SessionOptions["clientCallbacks"];
  idleTimeoutMs?: number;
  perTurnTimeoutMs?: number;
  mcpServers?: SessionOptions["mcpServers"];
  additionalDirectories?: string[];
  sessionRequestMeta?: Record<string, unknown>;
  /** Mounted Session skills under `/oma/skills/...` to register into the
   * harness's native skills discovery directory after native state setup. */
  skills?: readonly SessionSkillResourceFact[];
  /** Resolved session workspace root used to verify native skill links stay
   * outside the task workspace tree. */
  workspaceRoot?: string;
}

export interface AcpNativeSessionStateOptions {
  io: NodeAcpHarnessStateIo;
  /** Exact installed harness identity; changing it requires a new Session. */
  harness?: { id: string; version: string; digest?: string };
  resolveSession(
    command: SessionStartCommand,
  ): Promise<AcpHarnessResolvedSession>;
}

interface NativeStateRecord {
  preparation: AcpSandboxAgentPreparation;
  options: AcpHarnessResolvedSession;
  resumeAcpSessionId?: string;
  lastCompletedTurnId?: string;
}

interface NativeCheckpointV1 {
  version: 1;
  harness?: { id: string; version: string; digest?: string };
  adapter_id: string;
  acp_session_id: string;
  last_completed_turn_id?: string;
}

/**
 * OpenMA-owned native Session persistence for a whole-brain ACP runtime.
 *
 * Harbor informs only `prepareAcpSandboxAgent()`'s per-agent artifact list.
 * This object owns restore timing, checkpoint creation, stale-resume rejection
 * and deletion semantics and is intentionally independent of any provider SDK.
 */
export class AcpNativeSessionState implements ManagedHarnessSessionStatePort {
  readonly #records = new Map<string, NativeStateRecord>();

  constructor(private readonly options: AcpNativeSessionStateOptions) {}

  async beforeStart(
    command: ManagedHarnessSessionStartCommand,
  ): Promise<ManagedHarnessSessionStatePreparation> {
    const { canonicalCompletedTurnId, ...sessionCommand } = command;
    const resolved = await this.options.resolveSession(sessionCommand);
    const platformPath = this.options.io.platformPath;
    const agentHomesRoot = platformPath !== undefined && platformPath !== SESSION_PLATFORM_ROOT
      ? join(platformPath, "agent-homes")
      : `${SESSION_PLATFORM_ROOT}/agent-homes`;
    const preparation = prepareAcpSandboxAgent({
      sessionId: sessionCommand.sessionId,
      agent: resolved.agent,
      stateRoot: `${SESSION_PLATFORM_ROOT}/harness-state`,
      agentHomesRoot,
    });
    await materializeAcpSandboxAgentState(this.options.io, preparation);
    const checkpoint = await this.#readCheckpoint(preparation);
    let piVersionMismatch = false;
    if (checkpoint !== null && (
      checkpoint.harness?.id !== this.options.harness?.id
      || checkpoint.harness?.version !== this.options.harness?.version
      || checkpoint.harness?.digest !== this.options.harness?.digest
    )) {
      const samePiAdapterDifferentPi = checkpoint.harness?.id === "pi-acp"
        && this.options.harness?.id === "pi-acp"
        && checkpoint.harness?.digest === this.options.harness?.digest
        && checkpoint.harness?.version !== undefined
        && this.options.harness?.version !== undefined
        && (() => {
          const prev = parsePiInstalledHarnessVersion(checkpoint.harness!.version);
          const next = parsePiInstalledHarnessVersion(this.options.harness!.version);
          return prev !== null && next !== null && prev.adapterVersion === next.adapterVersion && prev.piVersion !== next.piVersion;
        })();
      if (samePiAdapterDifferentPi) {
        // Pi session files written by one Pi version may not load in another;
        // fall back safely to canonical history recovery instead of crashing resume.
        piVersionMismatch = true;
      } else {
        throw new Error("Native checkpoint harness version does not match the selected harness; create a new Session");
      }
    }
    const resumeAcpSessionId = checkpoint?.acp_session_id
      ?? sessionCommand.acpSessionId;
    let semanticRecoveryReason: ManagedHarnessSessionStatePreparation["semanticRecoveryReason"];
    let usableResumeId = resumeAcpSessionId;
    if (piVersionMismatch) {
      usableResumeId = undefined;
      semanticRecoveryReason = "native-state-stale";
    } else if (canonicalCompletedTurnId !== undefined
      && checkpoint?.last_completed_turn_id !== canonicalCompletedTurnId) {
      usableResumeId = undefined;
      semanticRecoveryReason = "native-state-stale";
    } else if (
      resumeAcpSessionId !== undefined
      && preparation.binding.resume === "native-and-acp"
    ) {
      if (await hasRequiredAcpSandboxAgentState(this.options.io, preparation)) {
        await restoreAcpSandboxAgentState(this.options.io, preparation);
      } else {
        usableResumeId = undefined;
        semanticRecoveryReason = "native-state-missing";
      }
    }
    if (resolved.skills && resolved.skills.length > 0) {
      await registerAcpHarnessSkills(this.options.io, {
        binding: preparation.binding,
        skills: resolved.skills,
        ...(resolved.workspaceRoot === undefined ? {} : { workspaceRoot: resolved.workspaceRoot }),
      });
    }
    this.#records.set(sessionCommand.sessionId, {
      preparation,
      options: resolved,
      ...(checkpoint?.last_completed_turn_id === undefined
        ? {}
        : { lastCompletedTurnId: checkpoint.last_completed_turn_id }),
      ...(usableResumeId === undefined
        ? {}
        : { resumeAcpSessionId: usableResumeId }),
    });
    const preparedCommand: SessionStartCommand = usableResumeId === undefined
      ? (resumeAcpSessionId === undefined
        ? sessionCommand
        : { ...sessionCommand, acpSessionId: undefined })
      : { ...sessionCommand, acpSessionId: usableResumeId };
    return {
      command: preparedCommand,
      ...(semanticRecoveryReason === undefined ? {} : { semanticRecoveryReason }),
    };
  }

  async prepare(command: SessionStartCommand): Promise<SessionOptions> {
    const record = this.#records.get(command.sessionId);
    if (record === undefined) {
      throw new Error(
        `ACP native state for ${command.sessionId} was not prepared before start`,
      );
    }
    const resolved = record.options;
    return {
      agent: record.preparation.launch,
      ...(resolved.clientCallbacks === undefined ? {} : { clientCallbacks: resolved.clientCallbacks }),
      ...(resolved.restart === undefined ? {} : { restart: resolved.restart }),
      ...(resolved.idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMs: resolved.idleTimeoutMs }),
      ...(resolved.perTurnTimeoutMs === undefined
        ? {}
        : { perTurnTimeoutMs: resolved.perTurnTimeoutMs }),
      ...(resolved.mcpServers === undefined ? {} : { mcpServers: resolved.mcpServers }),
      ...(resolved.additionalDirectories === undefined
        ? {}
        : { additionalDirectories: resolved.additionalDirectories }),
      ...(resolved.sessionRequestMeta === undefined
        ? {}
        : { sessionRequestMeta: resolved.sessionRequestMeta }),
      ...(command.acpSessionId === undefined
        ? {}
        : { resumeAcpSessionId: command.acpSessionId }),
    };
  }

  async hasRuntimeState(sessionId: string): Promise<boolean> {
    const record = this.#requireRecord(sessionId);
    if (record.preparation.binding.resume !== "native-and-acp") return true;
    return hasRequiredAcpSandboxAgentState(this.options.io, {
      ...record.preparation,
      binding: {
        ...record.preparation.binding,
        sessionArtifacts: record.preparation.binding.sessionArtifacts.map(artifact => ({
          ...artifact, path: artifact.runtimePath,
        })),
      },
    });
  }

  async onReady(
    event: Extract<SessionHostEvent, { type: "session.ready" }>,
  ): Promise<void> {
    const record = this.#requireRecord(event.sessionId);
    const checkpoint: NativeCheckpointV1 = {
      version: 1,
      ...(this.options.harness === undefined ? {} : { harness: this.options.harness }),
      adapter_id: record.preparation.binding.adapterId,
      acp_session_id: event.acpSessionId,
      ...(record.lastCompletedTurnId === undefined
        ? {}
        : { last_completed_turn_id: record.lastCompletedTurnId }),
    };
    await this.options.io.writeFile(
      record.preparation.binding.checkpointPath,
      `${JSON.stringify(checkpoint)}\n`,
    );
    record.resumeAcpSessionId = event.acpSessionId;
  }

  async checkpoint(input: { sessionId: string; turnId?: string }): Promise<void> {
    const record = this.#requireRecord(input.sessionId);
    if (record.resumeAcpSessionId === undefined) {
      throw new Error(`ACP native state for ${input.sessionId} is not ready`);
    }
    if (input.turnId !== undefined) record.lastCompletedTurnId = input.turnId;
    const checkpoint: NativeCheckpointV1 = {
      version: 1,
      ...(this.options.harness === undefined ? {} : { harness: this.options.harness }),
      adapter_id: record.preparation.binding.adapterId,
      acp_session_id: record.resumeAcpSessionId,
      ...(record.lastCompletedTurnId === undefined
        ? {}
        : { last_completed_turn_id: record.lastCompletedTurnId }),
    };
    // The marker is advanced before copying artifacts. If capture crashes,
    // canonical history still has the older watermark and recovery rejects
    // this candidate. Publication happens only after capture succeeds.
    await this.options.io.writeFile(
      record.preparation.binding.checkpointPath,
      `${JSON.stringify(checkpoint)}\n`,
    );
    await captureAcpSandboxAgentState(this.options.io, record.preparation);
  }

  async release(input: {
    sessionId: string;
    reason: "shutdown" | "destroy";
  }): Promise<void> {
    const record = this.#requireRecord(input.sessionId);
    await releaseAcpSandboxAgentState(
      this.options.io,
      record.preparation,
      input.reason === "destroy" ? "destroy" : "shutdown",
    );
    this.#records.delete(input.sessionId);
  }

  async #readCheckpoint(
    preparation: AcpSandboxAgentPreparation,
  ): Promise<NativeCheckpointV1 | null> {
    try {
      const value = JSON.parse(
        await this.options.io.readFile(preparation.binding.checkpointPath),
      ) as Partial<NativeCheckpointV1>;
      if (
        value.version !== 1
        || value.adapter_id !== preparation.binding.adapterId
        || typeof value.acp_session_id !== "string"
        || value.acp_session_id.length === 0
        || (value.last_completed_turn_id !== undefined
          && (typeof value.last_completed_turn_id !== "string"
            || value.last_completed_turn_id.length === 0))
      ) return null;
      return value as NativeCheckpointV1;
    } catch {
      return null;
    }
  }

  #requireRecord(sessionId: string): NativeStateRecord {
    const record = this.#records.get(sessionId);
    if (record === undefined) {
      throw new Error(`ACP native state for ${sessionId} is not active`);
    }
    return record;
  }
}

export function createAcpNativeSessionState(
  options: AcpNativeSessionStateOptions,
): AcpNativeSessionState {
  return new AcpNativeSessionState(options);
}

export type RecoverableNativeHistoryResult =
  | readonly ManagedRecoveryEvent[]
  | {
      events: readonly ManagedRecoveryEvent[];
      snapshotPosition?: AcpCanonicalPosition | null;
    };

export interface RecoverableNativeSessionOptions {
  session: AcpSession;
  sessionOptions: SessionOptions;
  runtime: AcpRuntime;
  state: AcpNativeSessionState;
  sessionId(): string;
  nativeReady(session: AcpSession): void;
  instructions(): string;
  history(): Promise<RecoverableNativeHistoryResult>;
  /** Initial recovery reason when startup native state was missing or stale. */
  initialRecoveryReason?: ManagedHarnessRecoveryReason;
  /** Active thread lane for canonical compaction window selection. */
  threadId?(): string;
  /** Canonical IDs of the current prompt (and batch siblings) to exclude by identity. */
  currentInputIds?(): ReadonlySet<string>;
  /** Resolved model context budget (tokens) and optional character ceiling. */
  budget?(): { budgetTokens: number; maxCharacters?: number };
  /** Optional character trigger ceiling (compacts instead of truncating). */
  maxCharacters?: number;
  /** Portable compaction summarizer seam. */
  summarize?: AcpRecoverySummarizer;
  /** Host-owned fenced persistence seam for newly produced compaction boundaries. */
  persistCompaction?: (
    boundary: AcpCompactionBoundaryPayload,
  ) => Promise<AcpCompactionPersistenceResult>;
  /** Observer/publisher notified after recovery completes (before model dispatch). */
  onRecovered?(report: {
    reason: ManagedHarnessRecoveryReason;
    result: RecoverAcpContextResult;
  }): Promise<void> | void;
}

const DEFAULT_RECOVERY_BUDGET_TOKENS = 8_000;

/** Resident consumers check the native allowlist between canonical roots, not
 * between continuation/revision prompts. A missing allowlist closes the actual
 * old process and starts a fresh session before permission verification/consume.
 * The stable proxy lets the common host keep its dispatch identity; it does not
 * invent a native session or replay any input. */
export function createRecoverableNativeSession(
  options: RecoverableNativeSessionOptions,
): { session: AcpSession; beforeRootPrompt(): Promise<void> } {
  let session = options.session;
  let firstPrompt = true;
  let completedPrompt = false;
  let recoverReason: ManagedHarnessRecoveryReason | undefined = options.initialRecoveryReason;
  const wrapped = new Proxy(session, {
    get(_target, property) {
      if (property === "prompt") {
        return async function*(...args: Parameters<AcpSession["prompt"]>) {
          let text = args[0];
          const instructions = firstPrompt ? options.instructions() : "";
          if (recoverReason !== undefined) {
            if (typeof text !== "string") {
              throw new Error("Native recovery requires canonical text input");
            }
            const reason = recoverReason;
            const rawHistory = await options.history();
            const isSnapshot = !Array.isArray(rawHistory);
            const events = isSnapshot ? (rawHistory as { events: readonly ManagedRecoveryEvent[] }).events : rawHistory;
            const snapshotPosition = isSnapshot
              ? ((rawHistory as { snapshotPosition?: AcpCanonicalPosition | null }).snapshotPosition ?? null)
              : null;
            const resolvedBudget = options.budget?.() ?? {
              budgetTokens: options.maxCharacters === undefined
                ? DEFAULT_RECOVERY_BUDGET_TOKENS
                : Math.max(1, Math.floor(options.maxCharacters / 4)),
              ...(options.maxCharacters === undefined ? {} : { maxCharacters: options.maxCharacters }),
            };
            const result = await recoverAcpContext({
              events: events as readonly AcpRecoveryEvent[],
              currentRequest: text,
              reason,
              threadId: options.threadId?.(),
              excludeEventIds: options.currentInputIds?.(),
              platformInstructions: instructions,
              snapshotPosition,
              budgetTokens: resolvedBudget.budgetTokens,
              maxCharacters: resolvedBudget.maxCharacters,
              summarize: options.summarize,
              persistCompaction: options.persistCompaction,
              abortSignal: args[1]?.abortSignal,
            });
            await options.onRecovered?.({ reason, result });
            text = result.prompt;
            recoverReason = undefined;
            firstPrompt = false;
          } else if (instructions && typeof text === "string") {
            text = `<openma-platform>\n${instructions}\n</openma-platform>\n\n${text}`;
            firstPrompt = false;
          } else {
            firstPrompt = false;
          }
          for await (const event of session.prompt(text, args[1])) yield event;
          completedPrompt = true;
        };
      }
      const value = Reflect.get(session, property, session);
      return typeof value === "function" ? value.bind(session) : value;
    },
  });
  return {
    session: wrapped,
    async beforeRootPrompt() {
      if (!completedPrompt || await options.state.hasRuntimeState(options.sessionId())) return;
      await session.dispose();
      session = await options.runtime.start({ ...options.sessionOptions, resumeAcpSessionId: undefined });
      options.nativeReady(wrapped);
      await options.state.onReady({
        type: "session.ready",
        sessionId: options.sessionId(),
        acpSessionId: session.acpSessionId,
      });
      recoverReason = "native-state-missing";
      firstPrompt = true;
    },
  };
}

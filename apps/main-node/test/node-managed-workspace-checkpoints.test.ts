import { afterEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { InMemoryBlobStore } from "@open-managed-agents/blob-store";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client";
import { ensureSessionExecutionCoordinatorSchema, SqlSessionExecutionCoordinator } from "@open-managed-agents/session-runtime-sql";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import {
  NodeManagedWorkspaceCheckpoints,
  validateWorkspaceArchive,
} from "../../../packages/control-plane-node/src/lib/node-managed-workspace-checkpoints.js";
import { DefaultNodeManagedSessionRunner } from "../../../packages/control-plane-node/src/lib/node-managed-session-runner.js";
import { toolRequestSandboxTokenRef } from "../../../packages/sandbox-gateway-sql/src/index";
import { managedToolRequestSchema, SqlToolRequestStore } from "../../../packages/managed-agents-adapters-sql/src/tool-dispatch-sql";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function sandbox(workspaceRoot?: "/app"): Promise<SandboxExecutor> {
  const root = await mkdtemp(join(tmpdir(), "oma-checkpoint-sandbox-"));
  roots.push(root);
  await mkdir(join(root, "workspace"));
  await mkdir(join(root, "tmp"));
  await mkdir(join(root, "var-tmp"));
  await mkdir(join(root, "app"));
  await mkdir(join(root, "oma"));
  // One pass: on Linux tmpdir() is /tmp, so chained replaces would rewrite
  // the already-rewritten root a second time.
  const dirs: Record<string, string> = { "/workspace": "workspace", "/var/tmp": "var-tmp", "/tmp": "tmp", "/app": "app", "/oma": "oma" };
  const rewrite = (text: string, anchored: boolean) => text.replace(
    anchored ? /^(\/workspace|\/var\/tmp|\/tmp|\/app|\/oma)\b/ : /(\/workspace|\/var\/tmp|\/tmp|\/app|\/oma)\b/g,
    (dir) => join(root, dirs[dir]!));
  const path = (name: string) => rewrite(name, true);
  return {
    async exec(command) {
      const cmd = rewrite(command, false);
      const result = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8" });
      return result.status === 0 ? result.stdout : `${result.stderr}[exit ${result.status}]`;
    },
    readFile: (name) => readFile(path(name), "utf8"),
    readFileBytes: async (name) => new Uint8Array(await readFile(path(name))),
    writeFile: async (name, content) => { await writeFile(path(name), content); return name; },
    writeFileBytes: async (name, content) => { await writeFile(path(name), content); return name; },
    destroy: async () => rm(root, { force: true, recursive: true }),
    ...(workspaceRoot === undefined ? {} : { resolveWorkspaceRoot: async () => workspaceRoot }),
  } as SandboxExecutor;
}

/** Minimal ustar writer so tests can craft archives `tar -c` never produces. */
function craftTar(
  entries: Array<{ name: string; type: string; link?: string; body?: string; size?: number }>,
): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const entry of entries) {
    const body = new TextEncoder().encode(entry.body ?? "");
    const size = entry.size ?? body.byteLength;
    const header = new Uint8Array(512);
    const put = (offset: number, length: number, value: string) => header.set(new TextEncoder().encode(value).subarray(0, length), offset);
    put(0, 100, entry.name);
    put(100, 8, "0000755\0"); put(108, 8, "0000000\0"); put(116, 8, "0000000\0");
    put(124, 12, `${size.toString(8).padStart(11, "0")}\0`);
    put(136, 12, "00000000000\0");
    put(148, 8, "        ");
    put(156, 1, entry.type);
    put(157, 100, entry.link ?? "");
    put(257, 6, "ustar\0"); put(263, 2, "00");
    const sum = header.reduce((total, byte) => total + byte, 0);
    put(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
    blocks.push(header, body, new Uint8Array((512 - (body.byteLength % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((total, block) => total + block.byteLength, 0));
  let offset = 0;
  for (const block of blocks) { out.set(block, offset); offset += block.byteLength; }
  return out;
}

function paxRecord(key: string, value: string): string {
  const suffix = ` ${key}=${value}\n`;
  const suffixBytes = new TextEncoder().encode(suffix).byteLength;
  let digits = String(suffixBytes).length;
  if (suffixBytes + digits >= 10 ** digits) digits += 1;
  return `${suffixBytes + digits}${suffix}`;
}

const scope = { workspaceId: "workspace_1", environmentId: "env_1", sessionId: "session_1", workId: "exec_1" };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "oma-checkpoint-sql-"));
  roots.push(root);
  const sql = await createBetterSqlite3SqlClient(join(root, "checkpoint.db"));
  await ensureSessionExecutionCoordinatorSchema(sql);
  const coordinator = new SqlSessionExecutionCoordinator(sql);
  const now = Date.now();
  await coordinator.admit({ execution: {
    id: "exec_1", workspaceId: scope.workspaceId, sessionId: scope.sessionId,
    admittedAt: new Date(now - 100).toISOString(),
    events: [{ id: "event_1", type: "user.message", content: [{ type: "text", text: "hello" }] }] as never,
  } });
  const claim = await coordinator.claim({
    workspaceId: scope.workspaceId, sessionId: scope.sessionId,
    ownerId: "replica_a", attemptId: "attempt_1", claimedAt: new Date(now).toISOString(), leaseTtlMs: 120_000,
  });
  if (claim.type !== "claimed") throw new Error("Expected claimed execution");
  const blobs = new InMemoryBlobStore();
  const checkpoints = new NodeManagedWorkspaceCheckpoints({ sql, blobs, intervalMs: 30_000 });
  await checkpoints.ensureSchema();
  return { checkpoints, blobs, sql, coordinator, fence: claim.fence };
}

async function createCandidate(
  checkpoints: NodeManagedWorkspaceCheckpoints,
  executor: SandboxExecutor,
  fence: SessionExecutionFence,
) {
  const port = checkpoints.port(executor);
  const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
  const binding = await port.materialize({
    scope, fence: runtimeFence, strategy: "checkpoint_restore", activeCheckpoint: null,
    idempotencyKey: "prepare", signal: new AbortController().signal,
  });
  return port.checkpoint({
    scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
    sandbox: { provider: "node", runtimeId: "sandbox_1" },
    idempotencyKey: "candidate_1", signal: new AbortController().signal,
  });
}

async function restoreInto(
  checkpoints: NodeManagedWorkspaceCheckpoints,
  executor: SandboxExecutor,
  fence: SessionExecutionFence,
  candidate: Awaited<ReturnType<typeof createCandidate>>,
) {
  const port = checkpoints.port(executor);
  const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
  const binding = await port.materialize({
    scope, fence: runtimeFence, strategy: "checkpoint_restore", activeCheckpoint: candidate,
    idempotencyKey: "restore", signal: new AbortController().signal,
  });
  await port.attach({
    scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
    sandbox: { provider: "node", runtimeId: "sandbox_2" }, signal: new AbortController().signal,
  });
}

describe("workspace root follows the image WORKDIR (ADR 0016)", () => {
  it("checkpoints the image WORKDIR, platform harness state, and /oma/packages, not /workspace", async () => {
    const { checkpoints, fence } = await fixture();
    const source = await sandbox("/app");
    await source.writeFile("/app/report.txt", "in workdir");
    expect(await source.exec("mkdir -p /app/.oma-egress")).toBe("");
    await source.writeFile("/app/.oma-egress/ca.crt", "ephemeral-ca-cert");
    await source.writeFile("/app/.oma-egress/ready.json", "{\"pid\":1}");
    await source.writeFile("/workspace/stray.txt", "outside the root");
    expect(await source.exec("mkdir -p /oma/harness-state/acp/s && echo native > /oma/harness-state/acp/s/state")).toBe("");
    expect(await source.exec("mkdir -p /oma/packages/.venv/bin && ln -s /usr/bin/python3 /oma/packages/.venv/bin/python3 && echo 5cb03e2c > /oma/packages/.oma-setup-restored")).toBe("");
    const candidate = await createCandidate(checkpoints, source, fence);
    expect(candidate.metadata?.["openma.workspace.root.v1"]).toBe("/app");
    expect(candidate.metadata?.["openma.workspace.packages-key.v1"]).toMatch(/\.packages\.tar$/);
    expect(candidate.metadata?.["openma.workspace.packages-hash.v1"]).toMatch(/^sha256:[a-f0-9]{64}$/);
    const fresh = await sandbox("/app");
    await restoreInto(checkpoints, fresh, fence, candidate);
    expect(await fresh.readFile("/app/report.txt")).toBe("in workdir");
    expect(await fresh.readFile("/oma/harness-state/acp/s/state")).toBe("native\n");
    expect(await fresh.readFile("/oma/packages/.oma-setup-restored")).toBe("5cb03e2c\n");
    expect((await fresh.exec("readlink /oma/packages/.venv/bin/python3")).trim()).toBe("/usr/bin/python3");
    await expect(fresh.readFile("/app/.oma-egress/ca.crt")).rejects.toThrow(/ENOENT/);
    await expect(fresh.readFile("/app/.oma-egress/ready.json")).rejects.toThrow(/ENOENT/);
    await expect(fresh.readFile("/workspace/stray.txt")).rejects.toThrow(/ENOENT/);
  });

  it("rejects tampered environment packages archive metadata on materialize", async () => {
    const { checkpoints, fence } = await fixture();
    const source = await sandbox("/app");
    await source.writeFile("/app/report.txt", "in workdir");
    expect(await source.exec("mkdir -p /oma/packages && echo ok > /oma/packages/.oma-setup-restored")).toBe("");
    const candidate = await createCandidate(checkpoints, source, fence);
    const fresh = await sandbox("/app");
    await expect(restoreInto(checkpoints, fresh, fence, {
      ...candidate,
      metadata: {
        ...candidate.metadata,
        "openma.workspace.packages-key.v1": "managed-session-workspace-checkpoints/other/evil.packages.tar",
      },
    })).rejects.toThrow("Workspace checkpoint has an invalid environment packages archive");
  });

  it("refuses to restore a checkpoint into a sandbox with a different workspace root", async () => {
    const { checkpoints, fence } = await fixture();
    const legacy = await sandbox();
    await legacy.writeFile("/workspace/report.txt", "legacy");
    const candidate = await createCandidate(checkpoints, legacy, fence);
    const { ["openma.workspace.root.v1"]: _root, ...withoutRoot } = candidate.metadata ?? {};
    const fresh = await sandbox("/app");
    await expect(restoreInto(checkpoints, fresh, fence, { ...candidate, metadata: withoutRoot }))
      .rejects.toThrow("Workspace checkpoint was taken at /workspace but this sandbox's workspace root is /app");
    await expect(fresh.readFile("/app/report.txt")).rejects.toThrow(/ENOENT/);
  });
});

describe("official Node Managed Session workspace checkpoints", () => {
  it("publishes a portable immutable checkpoint and restores it in a fresh sandbox / process", async () => {
    const { checkpoints, blobs, sql, fence } = await fixture();
    const oldSandbox = await sandbox();
    await oldSandbox.writeFile("/workspace/report.txt", "before crash");
    const candidate = await createCandidate(checkpoints, oldSandbox, fence);
    expect(candidate.contentHash).toMatch(/^sha256:/);
    expect(await checkpoints.publish({ fence, candidate, expectedId: null })).toBe(true);
    await oldSandbox.destroy?.();

    const otherProcess = new NodeManagedWorkspaceCheckpoints({ sql, blobs, intervalMs: 30_000 });
    const active = await otherProcess.active(scope);
    expect(active?.candidate.id).toBe(candidate.id);
    const freshSandbox = await sandbox();
    const port = otherProcess.port(freshSandbox);
    const runtimeFence = otherProcess.runtimeFence(fence, scope.environmentId);
    const binding = await port.materialize({
      scope, fence: runtimeFence, strategy: "checkpoint_restore", activeCheckpoint: active!.candidate,
      idempotencyKey: "cold-restore", signal: new AbortController().signal,
    });
    await port.attach({ scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
      sandbox: { provider: "node", runtimeId: "sandbox_2" }, signal: new AbortController().signal });
    await expect(freshSandbox.readFile("/workspace/report.txt")).resolves.toBe("before crash");
  });

  it("fails closed when canonical bytes disappear or are corrupt", async () => {
    const { checkpoints, blobs, fence } = await fixture();
    const first = await sandbox();
    await first.writeFile("/workspace/report.txt", "original");
    const candidate = await createCandidate(checkpoints, first, fence);
    await checkpoints.publish({ fence, candidate, expectedId: null });
    const key = candidate.metadata?.["openma.workspace.blob-key.v1"];
    expect(typeof key).toBe("string");
    await blobs.delete(key as string);
    const fresh = await sandbox();
    const port = checkpoints.port(fresh);
    const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
    const binding = await port.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: candidate, idempotencyKey: "restore", signal: new AbortController().signal });
    await expect(port.attach({ scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
      sandbox: { provider: "node", runtimeId: "sandbox_2" }, signal: new AbortController().signal }))
      .rejects.toThrow(/missing|restore/i);
    expect(await checkpoints.active(scope)).toMatchObject({ candidate: { id: candidate.id } });
  });

  it("rejects a stale fence and a stale active pointer without advancing the canonical checkpoint", async () => {
    const { checkpoints, sql, fence } = await fixture();
    const first = await sandbox();
    await first.writeFile("/workspace/report.txt", "first");
    const a = await createCandidate(checkpoints, first, fence);
    expect(await checkpoints.publish({ fence, candidate: a, expectedId: null })).toBe(true);
    await first.writeFile("/workspace/report.txt", "second");
    const b = await createCandidate(checkpoints, first, fence);
    expect(await checkpoints.publish({ fence, candidate: b, expectedId: null })).toBe(false);
    expect((await checkpoints.active(scope))?.candidate.id).toBe(a.id);
    await sql.prepare("UPDATE managed_session_executions SET attempt_id = 'attempt_2', generation = generation + 1 WHERE workspace_id = ? AND id = ?")
      .bind(scope.workspaceId, scope.workId).run();
    expect(await checkpoints.publish({ fence, candidate: b, expectedId: a.id })).toBe(false);
    expect((await checkpoints.active(scope))?.candidate.id).toBe(a.id);
  });

  it("restores before Session input staging and publishes at a fenced safe turn barrier", async () => {
    const { checkpoints, blobs, sql, fence } = await fixture();
    const oldSandbox = await sandbox();
    await oldSandbox.writeFile("/workspace/report.txt", "canonical");
    const previous = await createCandidate(checkpoints, oldSandbox, fence);
    await checkpoints.publish({ fence, candidate: previous, expectedId: null });
    await oldSandbox.destroy?.();
    const fresh = await sandbox();
    const order: string[] = [];
    const checkpointService = new NodeManagedWorkspaceCheckpoints({ sql, blobs, intervalMs: 1, nowMs: () => Date.now() + 2_000 });
    const session = { id: scope.sessionId, agent: { skills: [] }, resources: [] } as never;
    const environment = { id: scope.environmentId, config: {} } as never;
    const runner = new DefaultNodeManagedSessionRunner({
      workspaceCheckpoints: checkpointService,
      buildSandbox: async () => fresh,
      prepareSandbox: async () => {
        order.push("prepare");
        expect(await fresh.readFile("/workspace/report.txt")).toBe("canonical");
      },
      synchronizeSandbox: async () => { order.push("memory-outputs"); },
      outcomes: { evaluate: async () => { throw new Error("unexpected"); } },
      confirmedTools: { execute: async () => { throw new Error("unexpected"); } },
      buildModel: async () => ({} as never), buildTools: async () => ({}),
      buildHarness: () => ({ run: async () => {
        order.push("run");
        await fresh.writeFile("/workspace/report.txt", "next version");
      } }),
      buildHarnessContext: async (input) => input as never,
      clock: { now: () => new Date() }, ids: { nextEventId: () => `evt_${Math.random()}` },
    });
    await runner.start({ workspaceId: scope.workspaceId, sessionId: scope.sessionId,
      session, environment, initialEvents: [], executionFence: fence });
    const event = { id: "event_1", type: "user.message", content: [{ type: "text", text: "run" }], processedAt: new Date().toISOString() } as never;
    await runner.accept({ workspaceId: scope.workspaceId, sessionId: scope.sessionId,
      session, environment, initialEvents: [], events: [event], historyEvents: [event],
      executionFence: fence, output: async () => undefined });
    expect(order).toEqual(["prepare", "run", "memory-outputs"]);
    const active = await checkpoints.active(scope);
    expect(active?.candidate.id).not.toBe(previous.id);
    const third = await sandbox();
    const port = checkpoints.port(third);
    const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
    const binding = await port.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: active!.candidate, idempotencyKey: "restore", signal: new AbortController().signal });
    await port.attach({ scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
      sandbox: { provider: "node", runtimeId: "sandbox_3" }, signal: new AbortController().signal });
    expect(await third.readFile("/workspace/report.txt")).toBe("next version");
  });

  it("never stages inputs or exposes a new sandbox when the canonical restore fails", async () => {
    const { checkpoints, blobs, fence } = await fixture();
    const old = await sandbox();
    await old.writeFile("/workspace/report.txt", "canonical");
    const candidate = await createCandidate(checkpoints, old, fence);
    await checkpoints.publish({ fence, candidate, expectedId: null });
    await blobs.delete(candidate.metadata!["openma.workspace.blob-key.v1"] as string);
    const fresh = await sandbox();
    let destroyed = false;
    const originalDestroy = fresh.destroy?.bind(fresh);
    fresh.destroy = async () => { destroyed = true; await originalDestroy?.(); };
    let inputsPrepared = false;
    const runner = new DefaultNodeManagedSessionRunner({
      workspaceCheckpoints: checkpoints,
      buildSandbox: async () => fresh,
      prepareSandbox: async () => { inputsPrepared = true; },
      outcomes: { evaluate: async () => { throw new Error("unexpected"); } },
      confirmedTools: { execute: async () => { throw new Error("unexpected"); } },
      buildModel: async () => ({} as never), buildTools: async () => ({}),
      buildHarness: () => ({ run: async () => undefined }),
      buildHarnessContext: async (input) => input as never,
      clock: { now: () => new Date() }, ids: { nextEventId: () => "evt_1" },
    });
    await expect(runner.start({ workspaceId: scope.workspaceId, sessionId: scope.sessionId,
      session: { id: scope.sessionId, resources: [], agent: { skills: [] } } as never,
      environment: { id: scope.environmentId, config: {} } as never,
      initialEvents: [], executionFence: fence })).rejects.toThrow(/missing/i);
    expect(inputsPrepared).toBe(false);
    expect(destroyed).toBe(true);
    expect(runner.connectedSandbox(scope)).toBeNull();
  });

  it("discards uncommitted workspace writes after a failed attempt instead of reusing that sandbox", async () => {
    const { checkpoints, fence } = await fixture();
    const first = await sandbox();
    const second = await sandbox();
    let allocations = 0;
    let destroyed = false;
    const firstDestroy = first.destroy?.bind(first);
    first.destroy = async () => { destroyed = true; await firstDestroy?.(); };
    const session = { id: scope.sessionId, resources: [], agent: { skills: [] } } as never;
    const environment = { id: scope.environmentId, config: {} } as never;
    const runner = new DefaultNodeManagedSessionRunner({
      workspaceCheckpoints: checkpoints,
      buildSandbox: async () => ++allocations === 1 ? first : second,
      outcomes: { evaluate: async () => { throw new Error("unexpected"); } },
      confirmedTools: { execute: async () => { throw new Error("unexpected"); } },
      buildModel: async () => ({} as never), buildTools: async () => ({}),
      buildHarness: () => ({ run: async () => {
        await first.writeFile("/workspace/uncommitted.txt", "never published");
        throw new Error("harness failed");
      } }),
      buildHarnessContext: async (input) => input as never,
      clock: { now: () => new Date() }, ids: { nextEventId: () => "evt_1" },
    });
    const start = { workspaceId: scope.workspaceId, sessionId: scope.sessionId,
      session, environment, initialEvents: [], executionFence: fence };
    await runner.start(start);
    const event = { id: "event_1", type: "user.message", content: [{ type: "text", text: "run" }] } as never;
    await expect(runner.accept({ ...start, events: [event], historyEvents: [event],
      output: async () => undefined })).rejects.toThrow("harness failed");
    const reclaimed = { ...fence, attemptId: "attempt_2", generation: fence.generation + 1 };
    await runner.start({ ...start, executionFence: reclaimed });
    expect(allocations).toBe(2);
    expect(destroyed).toBe(true);
    expect(runner.connectedSandbox(scope)).toBe(second);
    await expect(second.readFile("/workspace/uncommitted.txt")).rejects.toThrow(/ENOENT/);
  });

  it("rebuilds a warm sandbox when a runtime-state hook reports it is no longer current", async () => {
    const first = await sandbox();
    const second = await sandbox();
    let allocations = 0;
    let current = true;
    const generations: string[] = [];
    const runner = new DefaultNodeManagedSessionRunner({
      buildSandbox: async () => ++allocations === 1 ? first : second,
      prepareSandbox: async ({ runtimeGeneration }) => { generations.push(runtimeGeneration); },
      isSandboxCurrent: async ({ runtimeGeneration }) => current && runtimeGeneration === generations[0],
      outcomes: { evaluate: async () => { throw new Error("unexpected"); } },
      confirmedTools: { execute: async () => { throw new Error("unexpected"); } },
      buildModel: async () => ({} as never), buildTools: async () => ({}),
      buildHarness: () => ({ run: async () => undefined }),
      buildHarnessContext: async (input) => input as never,
      clock: { now: () => new Date() }, ids: { nextEventId: () => "evt_1" },
    });
    const start = { workspaceId: scope.workspaceId, sessionId: scope.sessionId,
      session: { id: scope.sessionId, resources: [], agent: { skills: [] } } as never,
      environment: { id: scope.environmentId, config: {} } as never, initialEvents: [] };
    await runner.start(start);
    await runner.start(start);
    expect(allocations).toBe(1);
    current = false;
    await runner.start(start);
    expect(allocations).toBe(2);
    expect(runner.connectedSandbox(scope)).toBe(second);
  });

  it("fails closed on the real local-subprocess exit suffix during archive and restore", async () => {
    const { checkpoints, fence } = await fixture();
    const source = await sandbox();
    await source.writeFile("/workspace/report.txt", "canonical");
    const good = await createCandidate(checkpoints, source, fence);
    expect(await checkpoints.publish({ fence, candidate: good, expectedId: null })).toBe(true);
    const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
    const brokenArchive = checkpoints.port({ ...source, exec: async () => "[exit exit=2]" });
    const newBinding = await brokenArchive.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: null, idempotencyKey: "archive-fail", signal: new AbortController().signal });
    await expect(brokenArchive.checkpoint({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      binding: newBinding, sandbox: { provider: "node", runtimeId: "sandbox_1" },
      idempotencyKey: "archive-fail", signal: new AbortController().signal })).rejects.toThrow(/archive failed/i);
    const fresh = await sandbox();
    const brokenRestore = checkpoints.port({ ...fresh,
      exec: async (command, timeout) => command.includes("tar -xf") ? "[exit exit=2]" : fresh.exec(command, timeout),
    });
    const oldBinding = await brokenRestore.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: good, idempotencyKey: "restore-fail", signal: new AbortController().signal });
    await expect(brokenRestore.attach({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      binding: oldBinding, sandbox: { provider: "node", runtimeId: "sandbox_2" },
      signal: new AbortController().signal })).rejects.toThrow(/restore failed/i);
  });

  it("uses provider-copyable /var/tmp rather than container-only /tmp for archive transfer", async () => {
    const { checkpoints, fence } = await fixture();
    const source = await sandbox();
    await source.writeFile("/workspace/report.txt", "canonical");
    const copyable: SandboxExecutor = { ...source,
      readFileBytes: async (name) => {
        expect(name).toMatch(/^\/var\/tmp\/openma-workspace-/);
        return source.readFileBytes!(name);
      },
    };
    const candidate = await createCandidate(checkpoints, copyable, fence);
    expect(candidate.contentHash).toMatch(/^sha256:/);
  });

  it("checkpoints ordinary absolute symlinks such as a Python venv interpreter link", async () => {
    const { checkpoints, fence } = await fixture();
    const source = await sandbox();
    expect(await source.exec("mkdir -p /oma/packages/.venv/bin && ln -s /usr/bin/python3 /oma/packages/.venv/bin/python3")).toBe("");
    const candidate = await createCandidate(checkpoints, source, fence);
    expect(await checkpoints.publish({ fence, candidate, expectedId: null })).toBe(true);
  });

  for (const [label, entries] of [
    ["writes through an absolute symlink", [
      { name: "escape", type: "2" as const, link: "/etc" },
      { name: "escape/evil", type: "0" as const, body: "owned" }]],
    ["chains relative symlinks to escape", [
      { name: "y", type: "2" as const, link: "." },
      { name: "x", type: "2" as const, link: "y/.." },
      { name: "x/evil", type: "0" as const, body: "owned" }]],
    ["hardlinks outside the archive", [
      { name: "leak", type: "1" as const, link: "/etc/passwd" }]],
    ["uses a parent path segment", [
      { name: "../evil", type: "0" as const, body: "owned" }]],
  ] as const) {
    it(`refuses a canonical archive that ${label} before writing into the replacement sandbox`, async () => {
      const { checkpoints, blobs, fence } = await fixture();
      const bytes = craftTar([...entries]);
      const id = `wsc_${randomUUID()}`;
      const key = `managed-session-workspace-checkpoints/${scope.workspaceId}/${scope.sessionId}/${id}.tar`;
      await blobs.put(key, bytes);
      const candidate = { id, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        revision: fence.generation, metadata: { "openma.workspace.blob-key.v1": key } };
      expect(await checkpoints.publish({ fence, candidate, expectedId: null })).toBe(true);
      const fresh = await sandbox();
      const write = vi.spyOn(fresh, "writeFileBytes");
      const port = checkpoints.port(fresh);
      const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
      const binding = await port.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
        activeCheckpoint: candidate, idempotencyKey: "unsafe", signal: new AbortController().signal });
      await expect(port.attach({ scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
        sandbox: { provider: "node", runtimeId: "sandbox_2" }, signal: new AbortController().signal }))
        .rejects.toThrow(/unsafe workspace archive/i);
      expect(write).not.toHaveBeenCalled();
    });
  }

  it("accepts a crafted archive whose symlinks are only leaves", async () => {
    const { checkpoints, blobs, fence } = await fixture();
    const bytes = craftTar([
      { name: "bin/", type: "5" },
      { name: "bin/python3", type: "2", link: "/usr/bin/python3" },
      { name: "report.txt", type: "0", body: "ok" },
      { name: "copy.txt", type: "1", link: "report.txt" },
    ]);
    const id = `wsc_${randomUUID()}`;
    const key = `managed-session-workspace-checkpoints/${scope.workspaceId}/${scope.sessionId}/${id}.tar`;
    await blobs.put(key, bytes);
    const candidate = { id, contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      revision: fence.generation, metadata: { "openma.workspace.blob-key.v1": key } };
    const fresh = await sandbox();
    const port = checkpoints.port(fresh);
    const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
    const binding = await port.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: candidate, idempotencyKey: "leaf", signal: new AbortController().signal });
    await port.attach({ scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
      sandbox: { provider: "node", runtimeId: "sandbox_2" }, signal: new AbortController().signal });
    expect(await fresh.readFile("/workspace/copy.txt")).toBe("ok");
  });

  it("accepts relative symlinks contained entirely within /workspace", async () => {
    const { checkpoints, fence } = await fixture();
    const source = await sandbox();
    await source.writeFile("/workspace/report.txt", "linked");
    expect(await source.exec("ln -s report.txt /workspace/link.txt")).toBe("");
    const candidate = await createCandidate(checkpoints, source, fence);
    expect(await checkpoints.publish({ fence, candidate, expectedId: null })).toBe(true);
    const fresh = await sandbox();
    const port = checkpoints.port(fresh);
    const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
    const binding = await port.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: candidate, idempotencyKey: "relative-link", signal: new AbortController().signal });
    await port.attach({ scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
      sandbox: { provider: "node", runtimeId: "sandbox_2" }, signal: new AbortController().signal });
    expect(await fresh.readFile("/workspace/link.txt")).toBe("linked");
  });

  it("verifies archive size despite provider diagnostic stderr in successful exec output", async () => {
    const { checkpoints, fence } = await fixture();
    const source = await sandbox();
    await source.writeFile("/workspace/report.txt", "canonical");
    const noisy: SandboxExecutor = { ...source,
      exec: async (command, timeout) => command.includes("wc -c")
        ? `${await source.exec(command, timeout)}\nseccomp not available`
        : source.exec(command, timeout),
    };
    const candidate = await createCandidate(checkpoints, noisy, fence);
    expect(candidate.contentHash).toMatch(/^sha256:/);
  });

  it("rejects oversized archives before loading sandbox or S3 bytes", async () => {
    const { checkpoints, fence, blobs, sql } = await fixture();
    const first = await sandbox();
    await first.writeFile("/workspace/report.txt", "canonical");
    const candidate = await createCandidate(checkpoints, first, fence);
    expect(await checkpoints.publish({ fence, candidate, expectedId: null })).toBe(true);
    const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
    let sandboxRead = false;
    const huge = checkpoints.port({ ...first,
      exec: async (command, timeout) => command.includes("wc -c")
        ? `__OPENMA_WS_SIZE_BEGIN__${256 * 1024 * 1024 + 1}__OPENMA_WS_SIZE_END__`
        : first.exec(command, timeout),
      readFileBytes: async () => { sandboxRead = true; throw new Error("should not read huge tar"); },
    });
    const newBinding = await huge.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: null, idempotencyKey: "size", signal: new AbortController().signal });
    await expect(huge.checkpoint({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      binding: newBinding, sandbox: { provider: "node", runtimeId: "sandbox_1" },
      idempotencyKey: "size", signal: new AbortController().signal })).rejects.toThrow(/maximum size/);
    expect(sandboxRead).toBe(false);
    let remoteRead = false;
    const oversized = new NodeManagedWorkspaceCheckpoints({ sql, intervalMs: 30_000,
      blobs: {
        head: async () => ({ size: 256 * 1024 * 1024 + 1, etag: "too-big" }),
        get: async () => { remoteRead = true; throw new Error("should not GET huge blob"); },
        put: (...args) => blobs.put(...args), delete: (key) => blobs.delete(key),
      },
    });
    const port = oversized.port(await sandbox());
    const binding = await port.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: candidate, idempotencyKey: "restore-huge", signal: new AbortController().signal });
    await expect(port.attach({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      binding, sandbox: { provider: "node", runtimeId: "sandbox_2" }, signal: new AbortController().signal }))
      .rejects.toThrow(/maximum size/);
    expect(remoteRead).toBe(false);
    const streaming = new NodeManagedWorkspaceCheckpoints({ sql, intervalMs: 30_000,
      blobs: {
        head: (key) => blobs.head(key),
        get: async (key) => {
          const blob = await blobs.get(key);
          return blob === null ? null : {
            ...blob,
            bytes: async () => { throw new Error("unbounded archive read"); },
          };
        },
        put: (...args) => blobs.put(...args), delete: (key) => blobs.delete(key),
      },
    });
    const restored = await sandbox();
    const streamPort = streaming.port(restored);
    const streamBinding = await streamPort.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: candidate, idempotencyKey: "restore-stream", signal: new AbortController().signal });
    await expect(streamPort.attach({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      binding: streamBinding, sandbox: { provider: "node", runtimeId: "sandbox_3" },
      signal: new AbortController().signal })).resolves.toBeUndefined();
    expect(await restored.readFile("/workspace/report.txt")).toBe("canonical");
  });

  it("does not publish when uploading a candidate fails and never snapshots a durable mount", async () => {
    const { checkpoints, fence } = await fixture();
    const failing = await sandbox();
    const port = checkpoints.port({ ...failing, readFileBytes: async () => { throw new Error("upload failed"); } });
    const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
    const binding = await port.materialize({ scope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: null, idempotencyKey: "prepare", signal: new AbortController().signal });
    await expect(port.checkpoint({ scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
      sandbox: { provider: "node", runtimeId: "sandbox_1" }, idempotencyKey: "fail", signal: new AbortController().signal }))
      .rejects.toThrow("upload failed");
    expect(await checkpoints.active(scope)).toBeNull();
    expect((await port.capabilities(scope)).strategies).toEqual(["checkpoint_restore"]);
    await expect(port.materialize({ scope, fence: runtimeFence, strategy: "durable_mount",
      activeCheckpoint: null, idempotencyKey: "wrong", signal: new AbortController().signal }))
      .rejects.toThrow(/does not support/);
  });

  it("publishes checkpoints under a live durable tool-request fence and rejects once completed", async () => {
    const { sql, checkpoints } = await fixture();
    await sql.exec(managedToolRequestSchema);
    const toolStore = new SqlToolRequestStore(sql, { dialect: "sqlite" });
    const nowIso = new Date().toISOString();
    await toolStore.enqueue({
      id: "treq_ckpt_1",
      idempotencyKey: "idem_ckpt_1",
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      toolUseId: "tu_ckpt_1",
      toolName: "write",
      args: { file_path: "/workspace/tool.txt", content: "from-worker" },
      concurrency: "resource_serial",
      resourceKey: "file:/workspace/tool.txt",
      createdAt: nowIso,
    });
    const polled = await toolStore.poll({
      workerId: "worker-ckpt",
      now: nowIso,
      leaseTtlMs: 60_000,
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
    });
    expect(polled.type).toBe("claimed");
    if (polled.type !== "claimed") return;
    const toolFence = {
      ...toolRequestSandboxTokenRef(polled.leases[0]!.fence),
      expiresAt: polled.leases[0]!.fence.expiresAt,
    };

    const sb = await sandbox();
    await sb.writeFile("/workspace/tool.txt", "from-worker");
    const port = checkpoints.port(sb);
    const toolScope = { ...scope, workId: toolFence.executionId };
    const runtimeFence = checkpoints.runtimeFence(toolFence, scope.environmentId);
    const binding = await port.materialize({
      scope: toolScope, fence: runtimeFence, strategy: "checkpoint_restore",
      activeCheckpoint: null, idempotencyKey: "tool-prepare", signal: new AbortController().signal,
    });
    const candidate = await port.checkpoint({
      scope: toolScope, fence: runtimeFence, strategy: "checkpoint_restore",
      binding, sandbox: { provider: "node", runtimeId: "sandbox_tool" },
      idempotencyKey: "tool-ckpt", signal: new AbortController().signal,
    });
    expect(await checkpoints.publish({ fence: toolFence, candidate, expectedId: null })).toBe(true);

    await toolStore.complete({
      fence: polled.leases[0]!.fence,
      result: { status: "succeeded", isError: false, content: "ok", completedAt: new Date(Date.now() + 100).toISOString() },
    });
    expect(await checkpoints.publish({ fence: toolFence, candidate, expectedId: candidate.id })).toBe(false);
  });
});

describe("validateWorkspaceArchive", () => {
  it("accepts a valid archive containing all allowed entry types", async () => {
    const bytes = craftTar([
      { name: "./", type: "5" },
      { name: "./dir/", type: "5" },
      { name: "./dir/file.txt", type: "0", body: "hello" },
      { name: "./dir/old.txt", type: "", body: "legacy" },
      { name: "./dir/contig.txt", type: "7", body: "contiguous" },
      { name: "./dir/hard.txt", type: "1", link: "./dir/file.txt" },
      { name: "./dir/python3", type: "2", link: "/usr/bin/python3" },
      { name: "./dir/pipe", type: "6" },
    ]);
    await expect(validateWorkspaceArchive(bytes)).resolves.toBeUndefined();
  });

  it("resolves valid PAX extended headers, global PAX headers, and GNU long paths/linkpaths", async () => {
    const longDir = `${"segment/".repeat(16)}`;
    const paxLongPath = `${longDir}pax-entry.txt`;
    const gnuLongPath = `${longDir}gnu-entry.txt`;
    const gnuLongTarget = `${longDir}gnu-target.txt`;
    const bytes = craftTar([
      { name: "pax_global_header", type: "g", body: paxRecord("comment", "checkpoint") },
      { name: "PaxHeader/pax-entry.txt", type: "x", body: paxRecord("path", paxLongPath) },
      { name: "truncated-pax.txt", type: "0", body: "via-pax" },
      { name: "././@LongLink", type: "L", body: `${gnuLongPath}\0` },
      { name: "truncated-gnu.txt", type: "0", body: "via-gnu" },
      { name: "././@LongLink", type: "K", body: `${gnuLongTarget}\0` },
      { name: "hardlink.txt", type: "1", link: "truncated-link" },
    ]);
    await expect(validateWorkspaceArchive(bytes)).resolves.toBeUndefined();
  });

  it("rejects traversal and hardlink escapes hidden in PAX and GNU long headers", async () => {
    const paxPathTraversal = craftTar([
      { name: "PaxHeader/safe.txt", type: "x", body: paxRecord("path", "../escape.txt") },
      { name: "safe.txt", type: "0", body: "owned" },
    ]);
    await expect(validateWorkspaceArchive(paxPathTraversal)).rejects.toThrow("Unsafe workspace archive: invalid path");

    const paxHardlinkEscape = craftTar([
      { name: "PaxHeader/link", type: "x", body: paxRecord("linkpath", "/etc/passwd") },
      { name: "link", type: "1", link: "safe.txt" },
    ]);
    await expect(validateWorkspaceArchive(paxHardlinkEscape)).rejects.toThrow("Unsafe workspace archive: hardlink escapes the archive root");

    const gnuPathTraversal = craftTar([
      { name: "././@LongLink", type: "L", body: "a/../../escape.txt\0" },
      { name: "safe.txt", type: "0", body: "owned" },
    ]);
    await expect(validateWorkspaceArchive(gnuPathTraversal)).rejects.toThrow("Unsafe workspace archive: invalid path");

    const gnuHardlinkEscape = craftTar([
      { name: "././@LongLink", type: "K", body: "../secret.txt\0" },
      { name: "link", type: "1", link: "safe.txt" },
    ]);
    await expect(validateWorkspaceArchive(gnuHardlinkEscape)).rejects.toThrow("Unsafe workspace archive: hardlink escapes the archive root");
  });

  it("rejects gzip-compressed and zstd-compressed archives without decompressing", async () => {
    const valid = craftTar([{ name: "report.txt", type: "0", body: "ok" }]);
    const gzipped = new Uint8Array(gzipSync(valid));
    await expect(validateWorkspaceArchive(gzipped)).rejects.toThrow("Unsafe workspace archive: compressed input");

    const zstdMagic = new Uint8Array(1024);
    zstdMagic.set([0x28, 0xb5, 0x2f, 0xfd]);
    await expect(validateWorkspaceArchive(zstdMagic)).rejects.toThrow(/TAR_ENTRY_INVALID|TAR_BAD_ARCHIVE/);
  });

  it("rejects empty archives", async () => {
    await expect(validateWorkspaceArchive(new Uint8Array(0))).rejects.toThrow("Unsafe workspace archive: empty archive");
    await expect(validateWorkspaceArchive(new Uint8Array(1024))).rejects.toThrow(/TAR_BAD_ARCHIVE|empty archive/);
    const paxOnly = craftTar([{ name: "pax_global_header", type: "g", body: paxRecord("comment", "empty") }]);
    await expect(validateWorkspaceArchive(paxOnly)).rejects.toThrow("Unsafe workspace archive: empty archive");
  });

  it("rejects invalid paths, symlink root replacement, symlink re-declaration, and hardlinks through symlinks", async () => {
    await expect(validateWorkspaceArchive(craftTar([{ name: "/etc/passwd", type: "0", body: "x" }])))
      .rejects.toThrow("Unsafe workspace archive: invalid path");
    await expect(validateWorkspaceArchive(craftTar([{ name: "a//b.txt", type: "0", body: "x" }])))
      .rejects.toThrow("Unsafe workspace archive: invalid path");
    await expect(validateWorkspaceArchive(craftTar([{ name: ".", type: "2", link: "/etc" }])))
      .rejects.toThrow("Unsafe workspace archive: symlink replaces the workspace root");
    await expect(validateWorkspaceArchive(craftTar([
      { name: "link", type: "2", link: "/tmp" },
      { name: "link", type: "0", body: "overwrite" },
    ]))).rejects.toThrow("Unsafe workspace archive: entry passes through a symlink");
    await expect(validateWorkspaceArchive(craftTar([
      { name: "sym", type: "2", link: "/etc" },
      { name: "leak", type: "1", link: "sym/passwd" },
    ]))).rejects.toThrow("Unsafe workspace archive: hardlink escapes the archive root");
    await expect(validateWorkspaceArchive(craftTar([{ name: "rootlink", type: "1", link: "." }])))
      .rejects.toThrow("Unsafe workspace archive: hardlink escapes the archive root");
    await expect(validateWorkspaceArchive(craftTar([{ name: "empty-sym", type: "2", link: "" }])))
      .rejects.toThrow(/linkpath required|invalid symlink/i);
  });

  for (const [label, type] of [
    ["CharacterDevice", "3"],
    ["BlockDevice", "4"],
    ["GNUDumpDir", "D"],
    ["SparseFile", "S"],
    ["TapeVolumeHeader", "V"],
    ["unknown typeflag", "9"],
  ] as const) {
    it(`rejects unsupported entry type (${label})`, async () => {
      const bytes = craftTar([{ name: "special", type }]);
      await expect(validateWorkspaceArchive(bytes)).rejects.toThrow("Unsafe workspace archive: unsupported entry type");
    });
  }

  it("rejects malformed, truncated, and oversized-meta tar archives", async () => {
    await expect(validateWorkspaceArchive(new TextEncoder().encode("not a tar archive")))
      .rejects.toThrow(/TAR_BAD_ARCHIVE/);

    const badChecksum = craftTar([{ name: "report.txt", type: "0", body: "ok" }]);
    badChecksum[0] ^= 0xff;
    await expect(validateWorkspaceArchive(badChecksum)).rejects.toThrow(/TAR_ENTRY_INVALID|checksum/i);

    const valid = craftTar([{ name: "report.txt", type: "0", body: "hello world" }]);
    const truncatedBody = valid.subarray(0, 520);
    await expect(validateWorkspaceArchive(truncatedBody)).rejects.toThrow(/TAR_BAD_ARCHIVE|Truncated/i);

    const badPax = craftTar([
      { name: "PaxHeader/a.txt", type: "x", body: "not-a-valid-pax-record" },
      { name: "a.txt", type: "0", body: "ok" },
    ]);
    await expect(validateWorkspaceArchive(badPax)).rejects.toThrow(/TAR_BAD_ARCHIVE|PAX/i);

    const oversizedMeta = craftTar([
      { name: "PaxHeader/huge", type: "x", size: 1024 * 1024 + 1 },
    ]);
    await expect(validateWorkspaceArchive(oversizedMeta)).rejects.toThrow(/maxMetaEntrySize|TAR_BAD_ARCHIVE/);
  });

  it("rejects archives exceeding 100,000 entries", async () => {
    const singleHeader = craftTar([{ name: "f.txt", type: "0" }]).subarray(0, 512);
    const count = 100_001;
    const huge = new Uint8Array(count * 512 + 1024);
    for (let i = 0; i < count; i++) huge.set(singleHeader, i * 512);
    await expect(validateWorkspaceArchive(huge)).rejects.toThrow("Unsafe workspace archive: too many entries");
  });
});

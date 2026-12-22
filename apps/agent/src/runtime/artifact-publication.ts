import { workspaceRootOf } from "@open-managed-agents/sandbox";
import type { Env } from "@open-managed-agents/shared";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import { sandboxStdout, readSandboxFileBytes } from "./sandbox-output";

/** After terminal persistence, publish with the current execution fence.
 * The owner reports copy failures independently of the completed model turn. */
export async function publishAgentsApiArtifacts(
  binding: Env["MAIN_MCP"],
  state: { tenant_id?: string | null; session_id?: string | null },
  executionFence: SessionExecutionFence,
  sandbox: () => Promise<Parameters<typeof sandboxStdout>[0] & { resolveWorkspaceRoot?(): Promise<string> }>,
): Promise<void> {
  const tenantId = state.tenant_id, sessionId = state.session_id;
  if (!binding?.publishManagedSessionArtifacts || !tenantId || !sessionId) return;
  await binding.publishManagedSessionArtifacts({
    tenantId, sessionId, executionFence,
    outputManifest: async () => {
      const sb = await sandbox();
      const root = await workspaceRootOf(sb);
      const cdTarget = /^[A-Za-z0-9_./-]+$/u.test(root) ? root : `'${root.replaceAll("'", `'\\''`)}'`;
      return sandboxStdout(sb, `cd ${cdTarget} && if test -d ./outputs; then find ./outputs -type f -print0 | base64 -w0; fi`, 30_000);
    },
    readOutput: async path => readSandboxFileBytes(await sandbox(), path, 60_000),
  });
}

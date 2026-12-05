import { createNodeManagedAcpWorkItemRunner, type NodeManagedAcpWorkItemRunnerOptions } from "./node-work-item.js";
import { runNodeToolWorker } from "./node-tool-worker.js";

/** Same entry used by the executable and integration tests. Dependencies are
 * trusted host composition, never loaded from agent-controlled workspace. */
export async function runNodeWorkItemCli(options: NodeManagedAcpWorkItemRunnerOptions = {}): Promise<void> {
  const environment = options.environment ?? process.env;
  if (environment.OPENMA_WORK_MODE === "tool-worker") {
    await runNodeToolWorker({
      environment,
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    return;
  }
  await createNodeManagedAcpWorkItemRunner(options).run();
}

if (import.meta.main) await runNodeWorkItemCli();

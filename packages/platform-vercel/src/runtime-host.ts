/**
 * Vercel Serverless Runtime Host & Projection Drainer (ADR 0018 / ADR 0019).
 *
 * Thin Vercel alias over the shared platform-neutral `createServerlessRuntimeHost`
 * and `createServerlessProjectionDrainer` in
 * `@open-managed-agents/session-runtime-contract/serverless-runtime-host`.
 */

import type { EventProjectionStorePort } from "@open-managed-agents/session-runtime-contract/projection";

export type VercelProjectionStore = EventProjectionStorePort;

export {
  createServerlessProjectionDrainer as createVercelProjectionDrainer,
  createServerlessRuntimeHost as createVercelRuntimeHost,
  type CompleteHeldToolInput,
  type CompleteHeldToolInput as VercelCompleteHeldToolInput,
  type CompleteHeldToolResult,
  type CompleteHeldToolResult as VercelCompleteHeldToolResult,
  type CreateServerlessProjectionDrainerOptions as CreateVercelProjectionDrainerOptions,
  type CreateServerlessRuntimeHostOptions as CreateVercelRuntimeHostOptions,
  type ServerlessProjectionDrainer as VercelProjectionDrainer,
  type ServerlessRuntimeHost as VercelRuntimeHost,
  type ServerlessStepContext as VercelStepContext,
} from "@open-managed-agents/session-runtime-contract/serverless-runtime-host";

/**
 * Vercel Ephemeral Delta Fanout Port (`EphemeralFanoutPort`).
 *
 * Thin Vercel alias over the shared code-owned `createBufferedEphemeralFanout`
 * in `@open-managed-agents/session-runtime-contract/ephemeral-delta`.
 */

export {
  createBufferedEphemeralFanout as createVercelEphemeralFanout,
  createStoreBackedEphemeralFanout,
  type BufferedEphemeralFanout as VercelEphemeralFanout,
  type CreateBufferedEphemeralFanoutOptions as CreateVercelEphemeralFanoutOptions,
  type DeliverDeltaBatchInput as DeliverVercelDeltaBatchInput,
} from "@open-managed-agents/session-runtime-contract/ephemeral-delta";

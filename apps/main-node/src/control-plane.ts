// Compatibility path: the control plane lives in
// @open-managed-agents/control-plane-node. Kept so existing imports of
// @open-managed-agents/main-node/control-plane keep working.
export {
  createNodeControlPlane,
  IncrementalWireProjection,
  NodeProjectionSlotRunner,
  type IncrementalOpenBatchCalls,
  type NodeControlPlane,
  type NodeControlPlaneApp,
  type NodeEnvironment,
  type NodeProjectionSlotRunnerOptions,
} from "@open-managed-agents/control-plane-node";

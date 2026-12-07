import type { EnvironmentWorkItemRecord } from "./state";

export type EnvironmentWorkPoolEffect =
  | { readonly type: "inserted"; readonly item: EnvironmentWorkItemRecord }
  | { readonly type: "reused_session_work"; readonly item: EnvironmentWorkItemRecord }
  | {
      readonly type: "claimed";
      readonly item: EnvironmentWorkItemRecord;
      readonly reclaimed: boolean;
      readonly previousGeneration: number;
    }
  | { readonly type: "acknowledged"; readonly item: EnvironmentWorkItemRecord }
  | {
      readonly type: "heartbeat_recorded";
      readonly item: EnvironmentWorkItemRecord;
      readonly leaseExtended: boolean;
    }
  | { readonly type: "stop_requested"; readonly item: EnvironmentWorkItemRecord }
  | { readonly type: "stopped"; readonly item: EnvironmentWorkItemRecord };

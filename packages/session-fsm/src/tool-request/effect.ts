import type { ToolRequestFenceRecord, ToolRequestRecord } from "./state";

export type ToolRequestPoolEffect =
  | { readonly type: "enqueued"; readonly request: ToolRequestRecord }
  | { readonly type: "enqueue_replayed"; readonly request: ToolRequestRecord }
  | { readonly type: "reclaimed_requeued"; readonly request: ToolRequestRecord }
  | { readonly type: "reclaimed_unknown_outcome"; readonly request: ToolRequestRecord }
  | { readonly type: "reclaimed_exhausted"; readonly request: ToolRequestRecord }
  | { readonly type: "claimed"; readonly request: ToolRequestRecord; readonly fence: ToolRequestFenceRecord }
  | { readonly type: "renewed"; readonly fence: ToolRequestFenceRecord; readonly request: ToolRequestRecord }
  | { readonly type: "completed"; readonly request: ToolRequestRecord }
  | { readonly type: "complete_replayed"; readonly request: ToolRequestRecord }
  | { readonly type: "cancelled"; readonly request: ToolRequestRecord }
  | { readonly type: "already_settled"; readonly request: ToolRequestRecord }
  | { readonly type: "published"; readonly request: ToolRequestRecord }
  | { readonly type: "already_published"; readonly request: ToolRequestRecord };

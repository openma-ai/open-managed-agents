import type { decodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import type { WorkFinalizationRejection, WorkTerminalReceipt } from "./ports";

export interface CanonicalWorkTurnRow {
  document: string;
  sequence?: number;
  decoded: ReturnType<typeof decodeSessionEventDocument>;
}

/** A successor is separate from whether the requested turn has completed.
 * This is scheduling evidence, never authorization to stop the resident Work. */
export interface CanonicalWorkSuccessor {
  inputId: string;
  dispatchId: string;
  consumption: "pending" | "other-turn";
  consumingTurnId?: string;
}

export type CanonicalWorkTurnInspection =
  | WorkFinalizationRejection
  | {
      type: "turn";
      source: CanonicalWorkTurnRow;
      rows: CanonicalWorkTurnRow[];
      pendingRequestIds: string[];
      consumed: boolean;
      terminal: WorkTerminalReceipt | null;
      successors: CanonicalWorkSuccessor[];
    };

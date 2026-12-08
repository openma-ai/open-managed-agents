/** Private Work input protocol, not the public Session event pagination API. */
export interface WorkInputClaim {
  workspaceId: string;
  sessionId: string;
  environmentId: string;
  workId: string;
  generation: number;
  holder: string;
}

export interface WorkInputPosition {
  revision: number;
  index: number;
}

export interface WorkInputRow {
  event: object;
  position: WorkInputPosition;
  /** Exact canonical input bytes for CAS, private protocol only. */
  document: string;
}

export type WorkInputBoundary =
  | "before_dispatch"
  | "after_acceptance"
  | "acceptance_unknown";

export interface ConsumeWorkInput {
  claim: WorkInputClaim;
  inputId: string;
  /** Stable turn identity, never Work generation or worker attempt identity. */
  turnId: string;
  expectedDocument: string;
  /** Actual consumer; defaults to the admission/dispatch turnId. */
  consumingTurnId?: string;
  /** Exact already-consumed root evidence, required for a different consumer. */
  rootInputId?: string;
  expectedRootDocument?: string;
  boundary: WorkInputBoundary;
}

export type WorkInputGap = { type: "gap"; reason: string };

export type WorkInputConsumption =
  | WorkInputGap
  | { type: "rejected" }
  | {
      type: "consumed";
      inputId: string;
      turnId: string;
      consumingTurnId?: string;
      boundary: "before_dispatch";
    };

export interface WorkInputsPort {
  /** Must use an indexed source-position seek, exclusive after, at most limit
   * rows plus one lookahead. All canonical sources must be covered or return a
   * gap; legacy/unpositioned rows may not silently disappear. */
  read(input: {
    claim: WorkInputClaim;
    after: WorkInputPosition | null;
    limit: number;
  }): Promise<
    | WorkInputGap
    | { type: "rejected" }
    | { type: "page"; rows: WorkInputRow[]; hasMore: boolean }
  >;
  /** Fence + raw input CAS MUST be in one transaction. A check-then-mark adapter
   * does not satisfy this port. No accepted/unknown success without a durable
   * receipt that identifies input, turn and acceptance boundary. */
  consume(input: ConsumeWorkInput): Promise<WorkInputConsumption>;
}

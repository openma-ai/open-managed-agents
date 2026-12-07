/**
 * Ring-1 shared primitives for pure deterministic state machines.
 * Zero I/O, zero clocks, zero RNG, zero ambient global runtime types.
 */

export type ToolExecutionConcurrency =
  | "parallel_safe"
  | "resource_serial"
  | "exclusive";

export type InvariantId =
  | "INV-S1"
  | "INV-S2"
  | "INV-S3"
  | "INV-S4"
  | "INV-S5"
  | "INV-S6"
  | "INV-S7"
  | "INV-S8"
  | "INV-S9"
  | "INV-S10"
  | "INV-S11"
  | "INV-L1"
  | "INV-L2"
  | "INV-L3"
  | "INV-L4"
  | "INV-L5"
  | "INV-L6"
  | "INV-L7"
  | "INV-L8"
  | "INV-SEC1"
  | "INV-SEC2"
  | "INV-SEC3"
  | "INV-SEC4";

export interface InvariantViolation {
  readonly id: InvariantId;
  readonly message: string;
}

export type StepResult<
  State,
  Effect,
  Reason extends string = string,
> =
  | { readonly ok: true; readonly state: State; readonly effects: readonly Effect[] }
  | { readonly ok: false; readonly reason: Reason; readonly state: State };

export class FsmInvariantError extends Error {
  readonly violations: readonly InvariantViolation[];

  constructor(violations: readonly InvariantViolation[], context?: string) {
    const details = violations.map((v) => `[${v.id}] ${v.message}`).join("; ");
    super(context ? `${context}: ${details}` : details);
    this.name = "FsmInvariantError";
    this.violations = violations;
  }
}

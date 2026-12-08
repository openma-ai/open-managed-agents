/** Core identity for an MCP custom invocation. Transport request IDs and tool
 * arguments are deliberately absent from the identity. A transport retry that
 * has lost its receipt is a new *unbound* record, never an actionable call. */
export interface CustomInvocationScope {
  workspaceId: string;
  environmentId: string;
  sessionId: string;
  workId: string;
  generation: number;
  holder: string;
  /** Canonical input/turn identity, retained across Work owner changes. */
  turnId: string;
  /** Production composition pins the canonical turn inspection to this CAS revision. */
  canonicalRevision?: number;
}

export interface CustomInvocation {
  receipt: string;
  name: string;
  arguments: Record<string, unknown>;
  nativeCallId: string | null;
  state: "unbound" | "pending" | "resolved" | "cancelled";
  result: { content: unknown[]; isError: boolean } | null;
  revision: number;
}

export interface CustomInvocationPersistence {
  create(scope: CustomInvocationScope, invocation: CustomInvocation): Promise<boolean>;
  read(scope: CustomInvocationScope, receipt: string): Promise<CustomInvocation | null>;
  /** Atomic revision CAS AND current Work authority check at commit. The
   * nativeCallId has a unique constraint within the canonical Session turn. */
  replace(
    scope: CustomInvocationScope,
    before: CustomInvocation,
    after: CustomInvocation,
  ): Promise<boolean>;
}

export class CustomInvocationConflict extends Error {
  constructor() {
    super(
      "Custom invocation is unavailable, fenced, or conflicts with a committed transition",
    );
  }
}

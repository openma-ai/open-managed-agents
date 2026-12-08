/** Server-owned consequence of a durable interrupt. No worker-supplied result,
 * root, generation or span id is accepted at this boundary. */
export interface WorkOutcomeInterruptPort {
  settle(input: {
    workspaceId: string;
    sessionId: string;
    interruptId: string;
  }): Promise<void>;
}

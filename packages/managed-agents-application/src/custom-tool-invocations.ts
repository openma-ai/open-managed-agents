import {
  CustomInvocationConflict,
  type CustomInvocation,
  type CustomInvocationPersistence,
  type CustomInvocationScope,
} from "@open-managed-agents/managed-agents-ports/custom-tool-invocations";

export {
  CustomInvocationConflict,
  type CustomInvocation,
  type CustomInvocationPersistence,
  type CustomInvocationScope,
} from "@open-managed-agents/managed-agents-ports/custom-tool-invocations";

/** No timers, open transport requests, or process-local pending maps own state.
 * External visibility begins only AFTER a receipt is bound to a native call.
 * This service does not execute external effects or manage sandbox lifecycle. */
export class CustomToolInvocations {
  constructor(private readonly persistence: CustomInvocationPersistence) {}

  async begin(scope: CustomInvocationScope, definition: { name: string }, args: Record<string, unknown>) {
    const invocation: CustomInvocation = {
      receipt: crypto.randomUUID(), name: definition.name, arguments: args,
      nativeCallId: null, state: 'unbound', result: null, revision: 1,
    };
    if (!await this.persistence.create(scope, invocation)) throw new CustomInvocationConflict();
    return invocation;
  }

  async read(scope: CustomInvocationScope, receipt: string) {
    const invocation = await this.persistence.read(scope, receipt);
    if (!invocation) throw new CustomInvocationConflict();
    return invocation;
  }

  async bind(scope: CustomInvocationScope, receipt: string, nativeCallId: string) {
    if (!nativeCallId || nativeCallId.length > 1024) throw new CustomInvocationConflict();
    return this.transition(scope, receipt, current => {
      if (current.nativeCallId === nativeCallId && current.state !== 'cancelled') return current;
      if (current.state !== 'unbound' || current.nativeCallId !== null) throw new CustomInvocationConflict();
      return { ...current, nativeCallId, state: 'pending' };
    });
  }

  /** Called only after canonical external-input admission. A disconnect of an
   * MCP request must NOT call this method or cancel the durable invocation. */
  async resolve(scope: CustomInvocationScope, receipt: string, nativeCallId: string, result: NonNullable<CustomInvocation['result']>) {
    return this.transition(scope, receipt, current => {
      if (current.nativeCallId !== nativeCallId) throw new CustomInvocationConflict();
      if (current.state === 'resolved' && JSON.stringify(current.result) === JSON.stringify(result)) return current;
      if (current.state !== 'pending') throw new CustomInvocationConflict();
      return { ...current, state: 'resolved', result };
    });
  }

  /** Cancellation is a canonical Core decision, not socket liveness. */
  async cancel(scope: CustomInvocationScope, receipt: string) {
    return this.transition(scope, receipt, current => {
      if (current.state === 'cancelled') return current;
      if (current.state === 'resolved') throw new CustomInvocationConflict();
      return { ...current, state: 'cancelled' };
    });
  }

  private async transition(scope: CustomInvocationScope, receipt: string, reduce: (value: CustomInvocation) => CustomInvocation) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const before = await this.read(scope, receipt);
      const next = reduce(before);
      if (next === before) return before;
      const after = { ...next, revision: before.revision + 1 };
      if (await this.persistence.replace(scope, before, after)) return after;
    }
    throw new CustomInvocationConflict();
  }
}

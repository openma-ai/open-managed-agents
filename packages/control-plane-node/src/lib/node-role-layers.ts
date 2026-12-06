/**
 * Effect.js Role Layers for Node Control Plane / Brain / Tool Decoupling (ADR 0019).
 *
 * Allows a single Node codebase to run either as:
 * - `all` (default): single-process self-hosted deployment (HTTP + Brain + Tool + Scheduler)
 * - `control-plane`: API/SSE HTTP gateway + Scheduler only (0 LLM/tool execution)
 * - `brain`: stateless Session Execution & Environment Work Brain poller only
 * - `tool`: stateless Durable Tool Worker only
 *
 * Each enabled plane is acquired as a scoped Effect Layer (`Effect.acquireRelease`)
 * so startup is deterministic and `stop()` tears down every plane in reverse order.
 */

import { Context, Effect, Exit, Layer, Scope } from "effect";

export type NodeRole = "all" | "control-plane" | "brain" | "tool";

export const NODE_ROLES: readonly NodeRole[] = [
  "all",
  "control-plane",
  "brain",
  "tool",
] as const;

export interface NodeRoleCapabilities {
  readonly role: NodeRole;
  readonly http: boolean;
  readonly brain: boolean;
  readonly tool: boolean;
  readonly scheduler: boolean;
}

export function parseNodeRole(raw: string | undefined): NodeRole {
  if (raw === undefined || raw.trim() === "") return "all";
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "all" ||
    normalized === "control-plane" ||
    normalized === "brain" ||
    normalized === "tool"
  ) {
    return normalized;
  }
  throw new TypeError(
    `OMA_ROLE must be one of ${NODE_ROLES.join(", ")}; received ${JSON.stringify(raw)}`,
  );
}

export function resolveNodeRoleCapabilities(role: NodeRole = "all"): NodeRoleCapabilities {
  switch (role) {
    case "all":
      return { role, http: true, brain: true, tool: true, scheduler: true };
    case "control-plane":
      return { role, http: true, brain: false, tool: false, scheduler: true };
    case "brain":
      return { role, http: false, brain: true, tool: false, scheduler: false };
    case "tool":
      return { role, http: false, brain: false, tool: true, scheduler: false };
  }
}

export interface PlaneLifecycleHandle {
  readonly name: string;
  readonly start: () => void | Promise<void>;
  readonly stop: () => void | Promise<void>;
}

export class NodeToolPlaneTag extends Context.Tag("@oma/NodeToolPlane")<
  NodeToolPlaneTag,
  { readonly started: true }
>() {}

export class NodeBrainPlaneTag extends Context.Tag("@oma/NodeBrainPlane")<
  NodeBrainPlaneTag,
  { readonly started: true }
>() {}

export class NodeSchedulerPlaneTag extends Context.Tag("@oma/NodeSchedulerPlane")<
  NodeSchedulerPlaneTag,
  { readonly started: true }
>() {}

export interface NodeRolePlaneHandles {
  readonly tool: PlaneLifecycleHandle;
  readonly brain: readonly PlaneLifecycleHandle[];
  readonly scheduler: PlaneLifecycleHandle;
  readonly onStopError?: (name: string, error: unknown) => void;
}

function acquirePlane(
  handle: PlaneLifecycleHandle,
  onStopError?: (name: string, error: unknown) => void,
): Effect.Effect<void, unknown, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        await handle.start();
      },
      catch: (error) => error,
    }),
    () =>
      Effect.tryPromise({
        try: async () => {
          await handle.stop();
        },
        catch: (error) => error,
      }).pipe(
        Effect.catchAll((error) =>
          Effect.sync(() => {
            onStopError?.(handle.name, error);
          }),
        ),
      ),
  );
}

/**
 * Compose an Effect `Layer` that starts and stops only the planes active for `role`.
 */
export function buildNodeRoleLayer(
  role: NodeRole,
  handles: NodeRolePlaneHandles,
): Layer.Layer<never, unknown> {
  const caps = resolveNodeRoleCapabilities(role);
  const layers: Layer.Layer<never, unknown>[] = [];

  if (caps.tool) {
    layers.push(
      Layer.scopedDiscard(acquirePlane(handles.tool, handles.onStopError)),
    );
  }
  if (caps.brain) {
    for (const handle of handles.brain) {
      layers.push(
        Layer.scopedDiscard(acquirePlane(handle, handles.onStopError)),
      );
    }
  }
  if (caps.scheduler) {
    layers.push(
      Layer.scopedDiscard(acquirePlane(handles.scheduler, handles.onStopError)),
    );
  }

  if (layers.length === 0) return Layer.empty;
  return layers.reduce((acc, next) => Layer.provideMerge(next, acc));
}

export interface NodeRoleSupervisor {
  readonly role: NodeRole;
  readonly capabilities: NodeRoleCapabilities;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Runtime supervisor that builds `buildNodeRoleLayer(role, handles)` inside a
 * dedicated Effect `Scope` on `start()` and closes the `Scope` on `stop()`.
 */
export function createNodeRoleSupervisor(
  role: NodeRole,
  handles: NodeRolePlaneHandles,
): NodeRoleSupervisor {
  const capabilities = resolveNodeRoleCapabilities(role);
  const layer = buildNodeRoleLayer(role, handles);
  let activeScope: Scope.CloseableScope | null = null;

  return {
    role,
    capabilities,
    async start(): Promise<void> {
      if (activeScope !== null) return;
      const scope = await Effect.runPromise(Scope.make());
      try {
        await Effect.runPromise(Layer.buildWithScope(layer, scope));
        activeScope = scope;
      } catch (error) {
        await Effect.runPromise(Scope.close(scope, Exit.fail(error))).catch(() => undefined);
        throw error;
      }
    },
    async stop(): Promise<void> {
      const scope = activeScope;
      if (scope === null) return;
      activeScope = null;
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}

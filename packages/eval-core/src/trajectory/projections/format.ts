// Shared trajectory format parsing and dispatch for HTTP endpoints.

import type { Trajectory } from "../types.js";
import { toAnthropicMessages, type AnthropicMessage } from "./anthropic-messages.js";
import { projectToAtif, type AtifProjectionOptions, type AtifTrajectory } from "./atif.js";

export const TRAJECTORY_FORMATS = ["oma", "atif", "anthropic_messages"] as const;

export type TrajectoryFormat = (typeof TRAJECTORY_FORMATS)[number];

export type TrajectoryProjectionOutput =
  | Trajectory
  | AtifTrajectory
  | AnthropicMessage[];

/**
 * Parse a `?format=` query parameter. Absent returns `"oma"`.
 * Unknown values (including empty string `""`) return `null`.
 */
export function parseTrajectoryFormat(raw: string | undefined): TrajectoryFormat | null {
  if (raw === undefined) return "oma";
  if (raw === "oma" || raw === "atif" || raw === "anthropic_messages") return raw;
  return null;
}

/** Project a canonical OMA Trajectory v1 envelope into the requested wire format. */
export function formatTrajectory(
  trajectory: Trajectory,
  format: TrajectoryFormat,
  atifOptions?: AtifProjectionOptions,
): TrajectoryProjectionOutput {
  switch (format) {
    case "oma":
      return trajectory;
    case "atif":
      return projectToAtif(trajectory, atifOptions);
    case "anthropic_messages":
      return toAnthropicMessages(trajectory);
  }
}

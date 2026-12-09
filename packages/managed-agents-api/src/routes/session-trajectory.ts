import { Hono, type Context } from "hono";
import {
  resolveApplicationPort,
  type ApplicationPortSource,
} from "../application-port-source";
import { apiError, invalidRequest, notFound } from "../errors";
import type { SessionsApplicationPort } from "../ports/sessions";

export type ManagedSessionTrajectoryFormat =
  | "oma"
  | "atif"
  | "anthropic_messages";

export interface ManagedSessionTrajectoryExtension {
  workspaceId(context: Context): string;
  load(
    workspaceId: string,
    sessionId: string,
    format: ManagedSessionTrajectoryFormat,
  ): Promise<unknown | null>;
}

function parseFormat(raw: string | undefined): ManagedSessionTrajectoryFormat | null {
  if (raw === undefined) return "oma";
  if (raw === "oma" || raw === "atif" || raw === "anthropic_messages") return raw;
  return null;
}

/**
 * OpenMA extension over the official Managed Sessions surface.
 * Serves `GET /:sessionId/trajectory?format=oma|atif|anthropic_messages`
 * scoped through the authenticated workspace and an existing Managed Session.
 */
export function buildManagedSessionTrajectoryRoutes(
  sessions: ApplicationPortSource<SessionsApplicationPort>,
  extension: ManagedSessionTrajectoryExtension,
): Hono {
  const app = new Hono();

  app.get("/:sessionId/trajectory", async (c) => {
    const rawFormat = c.req.query("format");
    const format = parseFormat(rawFormat);
    if (format === null) {
      return c.json(
        invalidRequest(
          `Invalid format '${rawFormat}'; expected one of oma|atif|anthropic_messages.`,
        ),
        400,
      );
    }

    const sessionId = c.req.param("sessionId");
    const found = await resolveApplicationPort(sessions, c).retrieveSession({
      sessionId,
    });
    if (found.type === "not_found") {
      return c.json(notFound(`Session ${sessionId} was not found`), 404);
    }

    try {
      const payload = await extension.load(
        extension.workspaceId(c),
        sessionId,
        format,
      );
      if (payload === null) {
        return c.json(notFound(`Session ${sessionId} was not found`), 404);
      }
      return c.json(payload, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json(apiError(msg), 500);
    }
  });

  return app;
}

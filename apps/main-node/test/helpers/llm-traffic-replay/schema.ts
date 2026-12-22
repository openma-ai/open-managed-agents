import { z } from "zod";

export const CASSETTE_SCHEMA_VERSION = "1.0" as const;

export const cassetteProtocolSchema = z.enum(["anthropic", "openai"]);
export type CassetteProtocol = z.infer<typeof cassetteProtocolSchema>;

export const cassetteCategorySchema = z.enum([
  "agents-run",
  "deployments-run-now",
  "sessions-sandbox-tools",
  "custom-tool-pause-resume",
  "auth-tenant-isolation",
  "error-retry-recovery",
  "multiturn-streaming",
  "openai-agents-compat",
]);
export type CassetteCategory = z.infer<typeof cassetteCategorySchema>;

export const cassetteMetadataSchema = z
  .object({
    recordedModel: z.string().min(1),
    recordedAt: z.string().datetime({ offset: true }),
    source: z.string().min(1),
    redacted: z.literal(true),
    tags: z.array(z.string().min(1)).default([]),
    notes: z.string().optional(),
  })
  .strict();
export type CassetteMetadata = z.infer<typeof cassetteMetadataSchema>;

export const cassetteRequestMatcherSchema = z
  .object({
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("POST"),
    /** Pathname without query string, e.g. "/v1/messages" or "/v1/responses". */
    path: z.string().startsWith("/"),
    /** Exact model identifier expected in the request JSON body (when applicable). */
    model: z.string().min(1).optional(),
    /** Expected value of `body.stream` when specified. */
    stream: z.boolean().optional(),
    /** Header names (case-insensitive) that must be present and non-empty. */
    requiredHeaders: z.array(z.string().min(1)).optional(),
    /** Exact header key-value pairs (case-insensitive header name) expected. */
    expectHeaders: z.record(z.string(), z.string()).optional(),
    /** Minimum number of messages (Anthropic `messages` or OpenAI `input` items). */
    minMessages: z.number().int().min(1).optional(),
    /** Substrings that must appear somewhere in the serialized request JSON body. */
    expectBodyContains: z.array(z.string().min(1)).optional(),
    /** Substrings that must appear inside tool_result / function_call_output blocks. */
    expectToolResultContains: z.array(z.string().min(1)).optional(),
    /** Tool names that must be declared in `body.tools`. */
    expectToolNames: z.array(z.string().min(1)).optional(),
    /** Substrings that must NOT appear in the serialized request JSON body. */
    forbidBodyContains: z.array(z.string().min(1)).optional(),
    /** Optional redacted snapshot of the recorded request headers for auditability. */
    recordedHeaders: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type CassetteRequestMatcher = z.infer<typeof cassetteRequestMatcherSchema>;

export const cassetteSseEventSchema = z
  .object({
    event: z.string().min(1).optional(),
    data: z.unknown(),
    id: z.string().min(1).optional(),
    retry: z.number().int().min(0).optional(),
    /** Relative delay in ms before emitting this SSE frame (preserves streaming cadence). */
    delayMs: z.number().int().min(0).max(60_000).optional(),
  })
  .strict();
export type CassetteSseEvent = z.infer<typeof cassetteSseEventSchema>;

const responseBaseSchema = {
  status: z.number().int().min(100).max(599),
  headers: z.record(z.string(), z.string()).default({}),
  /** Delay before response headers are sent (ms). */
  initialDelayMs: z.number().int().min(0).max(60_000).optional(),
};

export const cassetteSseResponseSchema = z
  .object({
    ...responseBaseSchema,
    bodyType: z.literal("sse"),
    events: z.array(cassetteSseEventSchema).min(1),
    /** Optional raw trailing bytes written after events (e.g. truncated/corrupt SSE frame). */
    rawSuffix: z.string().optional(),
    /** If true, abruptly destroy the underlying socket after flushing events/rawSuffix. */
    destroySocketAfterBody: z.boolean().optional(),
  })
  .strict();

export const cassetteJsonResponseSchema = z
  .object({
    ...responseBaseSchema,
    bodyType: z.literal("json"),
    body: z.unknown(),
  })
  .strict();

export const cassetteTextResponseSchema = z
  .object({
    ...responseBaseSchema,
    bodyType: z.literal("text"),
    body: z.string(),
  })
  .strict();

export const cassetteHangResponseSchema = z
  .object({
    ...responseBaseSchema,
    bodyType: z.literal("hang"),
    /** How long to hold the connection open (ms) before closing with a timeout/504. */
    hangMs: z.number().int().min(10).max(60_000),
    /** Optional fallback status after hangMs if the client did not abort first. */
    afterHangStatus: z.number().int().min(400).max(599).default(504),
  })
  .strict();

export const cassetteResponseSchema = z.discriminatedUnion("bodyType", [
  cassetteSseResponseSchema,
  cassetteJsonResponseSchema,
  cassetteTextResponseSchema,
  cassetteHangResponseSchema,
]);
export type CassetteResponse = z.infer<typeof cassetteResponseSchema>;

export const cassetteTurnSchema = z
  .object({
    turn: z.number().int().min(1),
    description: z.string().min(1),
    request: cassetteRequestMatcherSchema,
    response: cassetteResponseSchema,
  })
  .strict();
export type CassetteTurn = z.infer<typeof cassetteTurnSchema>;

export const cassetteSchema = z
  .object({
    schemaVersion: z.literal(CASSETTE_SCHEMA_VERSION),
    caseId: z
      .string()
      .min(1)
      .regex(/^[a-z0-9][a-z0-9._-]*$/u, "caseId must be lowercase alphanumeric with ._-"),
    category: cassetteCategorySchema,
    description: z.string().min(1),
    protocol: cassetteProtocolSchema,
    metadata: cassetteMetadataSchema,
    turns: z.array(cassetteTurnSchema).min(1),
  })
  .strict()
  .superRefine((cassette, ctx) => {
    for (let index = 0; index < cassette.turns.length; index += 1) {
      const expectedTurn = index + 1;
      const actualTurn = cassette.turns[index]!.turn;
      if (actualTurn !== expectedTurn) {
        ctx.addIssue({
          code: "custom",
          path: ["turns", index, "turn"],
          message: `Turns must be strictly contiguous starting at 1 (expected ${expectedTurn}, got ${actualTurn})`,
        });
      }
    }
  });
export type LlmTrafficCassette = z.infer<typeof cassetteSchema>;

export class CassetteValidationError extends Error {
  constructor(
    message: string,
    readonly sourceLabel: string,
    readonly issues: readonly string[] = [],
  ) {
    super(message);
    this.name = "CassetteValidationError";
  }
}

/**
 * Strictly validate an unknown JSON value against the versioned cassette schema.
 * Fails loudly with structured path diagnostics; never coerces invalid shapes.
 */
export function parseCassette(
  raw: unknown,
  sourceLabel = "<cassette>",
): LlmTrafficCassette {
  const parsed = cassetteSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    });
    throw new CassetteValidationError(
      `Invalid LLM traffic cassette (${sourceLabel}):\n  - ${issues.join("\n  - ")}`,
      sourceLabel,
      issues,
    );
  }
  return parsed.data;
}

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { assertNoLeakedSecrets, redactHeaders, redactValue } from "./redactor";
import {
  CassetteValidationError,
  parseCassette,
  type LlmTrafficCassette,
} from "./schema";

export const CASSETTE_FILE_SUFFIX = ".cassette.json" as const;

export const DEFAULT_CASSETTE_DIR = resolve(
  import.meta.dirname,
  "../../traffic-replay/cassettes",
);

export function cassettePathForCase(
  caseId: string,
  directory = DEFAULT_CASSETTE_DIR,
): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/u.test(caseId)) {
    throw new CassetteValidationError(
      `Invalid cassette caseId "${caseId}": must be lowercase alphanumeric with ._-`,
      caseId,
    );
  }
  return join(directory, `${caseId}${CASSETTE_FILE_SUFFIX}`);
}

/**
 * Load and strictly validate a cassette JSON file by path.
 * Refuses malformed JSON, schema violations, filename/caseId mismatches,
 * and unredacted secrets.
 */
export function loadCassetteFromFile(filePath: string): LlmTrafficCassette {
  if (!existsSync(filePath)) {
    throw new CassetteValidationError(
      `Cassette file does not exist: ${filePath}`,
      filePath,
    );
  }
  const rawText = readFileSync(filePath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new CassetteValidationError(
      `Cassette file is not valid JSON (${filePath}): ${error instanceof Error ? error.message : String(error)}`,
      filePath,
    );
  }
  const cassette = parseCassette(parsedJson, filePath);
  const expectedFileName = `${cassette.caseId}${CASSETTE_FILE_SUFFIX}`;
  if (basename(filePath) !== expectedFileName) {
    throw new CassetteValidationError(
      `Cassette filename mismatch (${filePath}): expected "${expectedFileName}" for caseId "${cassette.caseId}"`,
      filePath,
    );
  }
  assertNoLeakedSecrets(cassette, filePath);
  return cassette;
}

export function loadCassette(
  caseId: string,
  directory = DEFAULT_CASSETTE_DIR,
): LlmTrafficCassette {
  return loadCassetteFromFile(cassettePathForCase(caseId, directory));
}

export function listCassetteCaseIds(directory = DEFAULT_CASSETTE_DIR): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((entry) => entry.endsWith(CASSETTE_FILE_SUFFIX))
    .map((entry) => entry.slice(0, -CASSETTE_FILE_SUFFIX.length))
    .sort();
}

export function loadAllCassettes(
  directory = DEFAULT_CASSETTE_DIR,
): LlmTrafficCassette[] {
  return listCassetteCaseIds(directory).map((caseId) =>
    loadCassette(caseId, directory),
  );
}

/**
 * Redact, strictly validate, and persist a cassette to `<directory>/<caseId>.cassette.json`.
 */
export function saveCassette(
  cassette: LlmTrafficCassette,
  options: { directory?: string; extraSecrets?: readonly string[] } = {},
): string {
  const directory = options.directory ?? DEFAULT_CASSETTE_DIR;
  const extraSecrets = options.extraSecrets ?? [];

  const scrubbed: LlmTrafficCassette = {
    ...cassette,
    metadata: {
      ...cassette.metadata,
      redacted: true,
    },
    turns: cassette.turns.map((turn) => {
      const scrubbedHeaders = redactHeaders(turn.response.headers, { extraSecrets });
      const scrubbedResponse = (() => {
        switch (turn.response.bodyType) {
          case "sse":
            return {
              ...turn.response,
              headers: scrubbedHeaders,
              events: turn.response.events.map((ev) => ({
                ...ev,
                data: redactValue(ev.data, extraSecrets),
              })),
            };
          case "json":
            return {
              ...turn.response,
              headers: scrubbedHeaders,
              body: redactValue(turn.response.body, extraSecrets),
            };
          case "text":
            return {
              ...turn.response,
              headers: scrubbedHeaders,
              body: redactValue(turn.response.body, extraSecrets),
            };
          case "hang":
            return {
              ...turn.response,
              headers: scrubbedHeaders,
            };
        }
      })();
      return {
        ...turn,
        request: {
          ...turn.request,
          ...(turn.request.recordedHeaders
            ? {
                recordedHeaders: redactHeaders(turn.request.recordedHeaders, {
                  extraSecrets,
                }),
              }
            : {}),
          ...(turn.request.expectHeaders
            ? {
                expectHeaders: redactHeaders(turn.request.expectHeaders, {
                  extraSecrets,
                }),
              }
            : {}),
        },
        response: scrubbedResponse,
      };
    }),
  };

  const validated = parseCassette(scrubbed, scrubbed.caseId);
  assertNoLeakedSecrets(validated, validated.caseId);

  mkdirSync(directory, { recursive: true });
  const targetPath = cassettePathForCase(validated.caseId, directory);
  writeFileSync(targetPath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
  return targetPath;
}

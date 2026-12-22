import { describe, expect, it } from "vitest";
import {
  ENV_VAR_NAME_PATTERN,
  RESERVED_ENV_VAR_NAMES,
  RESERVED_ENV_VAR_PREFIXES,
  findEnvironmentVaultEnvConflicts,
  isReservedEnvVarName,
  isValidEnvVarName,
  sanitizePlainEnvironmentVars,
  validateEnvVarName,
  validateEnvironmentVaultEnvConflicts,
  validatePlainEnvironmentVars,
  validateVaultSecretName,
} from "../src/env-vars";

describe("shared environment variable validation", () => {
  it("validates POSIX-style variable names", () => {
    expect(ENV_VAR_NAME_PATTERN.test("APP_ENV")).toBe(true);
    expect(isValidEnvVarName("_PRIVATE_1")).toBe(true);
    expect(isValidEnvVarName("a")).toBe(true);
    expect(isValidEnvVarName("")).toBe(false);
    expect(isValidEnvVarName("1INVALID")).toBe(false);
    expect(isValidEnvVarName("BAD-NAME")).toBe(false);
    expect(isValidEnvVarName("HAS SPACE")).toBe(false);
    expect(isValidEnvVarName("DOT.NAME")).toBe(false);
  });

  it("rejects all OpenAI + OpenMA sandbox-reserved variable names and prefixes", () => {
    const reservedSamples = [
      "PATH",
      "CODEX_HOME",
      "CODEX_API_KEY",
      "OPENAI_API_KEY",
      "OMA_TOKEN",
      "OMA_SECRET",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "SSL_CERT_FILE",
      "NODE_EXTRA_CA_CERTS",
      "REQUESTS_CA_BUNDLE",
      "CURL_CA_BUNDLE",
    ];
    for (const name of reservedSamples) {
      expect(isReservedEnvVarName(name), `${name} should be reserved`).toBe(true);
      expect(validateEnvVarName(name, "_oma.env")).toContain("reserved");
      expect(validateVaultSecretName(name)).toContain("reserved");
    }
    expect(RESERVED_ENV_VAR_NAMES.has("PATH")).toBe(true);
    expect(RESERVED_ENV_VAR_PREFIXES).toEqual(["CODEX_", "OMA_"]);

    // Non-reserved names remain allowed.
    for (const allowed of ["NODE_ENV", "API_BASE_URL", "GITHUB_TOKEN", "FEATURE_FLAG_X", "my_var_2"]) {
      expect(isReservedEnvVarName(allowed)).toBe(false);
      expect(validateEnvVarName(allowed, "_oma.env")).toBeNull();
      expect(validateVaultSecretName(allowed)).toBeNull();
    }
  });

  it("validates plain env maps and rejects invalid or reserved keys", () => {
    expect(validatePlainEnvironmentVars({ NODE_ENV: "production", LOG_LEVEL: "debug" }, "_oma.env")).toBeNull();
    expect(validatePlainEnvironmentVars({ "BAD-NAME": "1" }, "_oma.env")).toBe(
      "_oma.env has an invalid variable name: BAD-NAME",
    );
    expect(validatePlainEnvironmentVars({ HTTPS_PROXY: "http://evil.test" }, "_oma.env")).toBe(
      "_oma.env cannot use reserved variable name: HTTPS_PROXY",
    );
    expect(validatePlainEnvironmentVars({ OMA_GATEWAY: "x" }, "environment.env")).toBe(
      "environment.env cannot use reserved variable name: OMA_GATEWAY",
    );
    expect(validatePlainEnvironmentVars({ CODEX_ENV: "x" }, "environment.env")).toBe(
      "environment.env cannot use reserved variable name: CODEX_ENV",
    );
  });

  it("defensively strips invalid and reserved keys when sanitizing for sandbox injection", () => {
    expect(
      sanitizePlainEnvironmentVars({
        NODE_ENV: "staging",
        LOG_LEVEL: "info",
        PATH: "/evil",
        OMA_SECRET: "nope",
        CODEX_MODE: "nope",
        HTTPS_PROXY: "http://evil",
        SSL_CERT_FILE: "/tmp/ca.pem",
        "1BAD": "nope",
      }),
    ).toEqual({
      NODE_ENV: "staging",
      LOG_LEVEL: "info",
    });
    expect(sanitizePlainEnvironmentVars(undefined)).toEqual({});
  });

  it("detects and formats collisions between plain env and Vault env names", () => {
    expect(
      findEnvironmentVaultEnvConflicts(
        { NODE_ENV: "prod", GITHUB_TOKEN: "plain", API_KEY: "plain" },
        ["API_KEY", "GITHUB_TOKEN", "STRIPE_KEY"],
      ),
    ).toEqual(["API_KEY", "GITHUB_TOKEN"]);

    expect(
      validateEnvironmentVaultEnvConflicts(
        { NODE_ENV: "prod", API_KEY: "plain" },
        ["API_KEY"],
      ),
    ).toContain("API_KEY");

    expect(
      validateEnvironmentVaultEnvConflicts(
        { NODE_ENV: "prod" },
        ["API_KEY"],
      ),
    ).toBeNull();
    expect(validateEnvironmentVaultEnvConflicts(undefined, ["API_KEY"])).toBeNull();
    expect(validateEnvironmentVaultEnvConflicts({ NODE_ENV: "prod" }, [])).toBeNull();
  });
});

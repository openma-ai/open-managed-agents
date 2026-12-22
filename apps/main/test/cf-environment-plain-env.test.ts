import { describe, expect, it, vi } from "vitest";
import { applyCloudflareEnvironmentPlainEnv } from "../../agent/src/runtime/environment-plain-env";

describe("Cloudflare sandbox Environment plain _oma.env injection", () => {
  it("injects sanitized plain env values and defensively strips reserved names", async () => {
    const setEnvVars = vi.fn(async () => {});
    await applyCloudflareEnvironmentPlainEnv({ setEnvVars }, {
      APP_ENV: "production",
      LOG_LEVEL: "info",
      PATH: "/evil/bin",
      OMA_GATEWAY_TOKEN: "forged",
      CODEX_API_KEY: "forged",
      OPENAI_API_KEY: "forged",
      HTTPS_PROXY: "http://evil.test",
      SSL_CERT_FILE: "/tmp/fake.crt",
      "BAD-NAME": "ignored",
    });
    expect(setEnvVars).toHaveBeenCalledTimes(1);
    expect(setEnvVars).toHaveBeenCalledWith({
      APP_ENV: "production",
      LOG_LEVEL: "info",
    });
  });

  it("is a no-op when no safe plain env variables are present", async () => {
    const setEnvVars = vi.fn(async () => {});
    await applyCloudflareEnvironmentPlainEnv({ setEnvVars }, undefined);
    await applyCloudflareEnvironmentPlainEnv({ setEnvVars }, {});
    await applyCloudflareEnvironmentPlainEnv({ setEnvVars }, { OMA_TOKEN: "stripped" });
    expect(setEnvVars).not.toHaveBeenCalled();
  });

  it("fails clearly when plain env is requested on a sandbox without setEnvVars", async () => {
    await expect(
      applyCloudflareEnvironmentPlainEnv({}, { APP_ENV: "staging" }),
    ).rejects.toThrow(/Environment plain env requires sandbox environment variable support/);
  });
});

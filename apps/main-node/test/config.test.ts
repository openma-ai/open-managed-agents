// loadNodeConfig is the only place the Node control plane reads environment
// variables. It turns the flat string bag into typed data once, applies the
// documented defaults, and reports every problem in one error.

import { describe, expect, it } from "vitest";

import { loadNodeConfig, redactNodeConfig, type NodeConfig } from "../src/config";

const minimal = { NODE_ENV: "test", MEMORY_BLOB_DIR: "./data/memory-blobs" };

describe("loadNodeConfig", () => {
  it("reads AUTH_DISABLE_SIGN_UP and refuses to boot on a value it does not know", () => {
    expect(loadNodeConfig({ ...minimal, AUTH_DISABLE_SIGN_UP: "1" }).auth.disableSignUp).toBe(true);
    expect(loadNodeConfig({ ...minimal, AUTH_DISABLE_SIGN_UP: "0" }).auth.disableSignUp).toBe(false);
    expect(loadNodeConfig({ ...minimal, AUTH_DISABLE_SIGN_UP: "" }).auth.disableSignUp).toBe(false);
    expect(() => loadNodeConfig({ ...minimal, AUTH_DISABLE_SIGN_UP: "true" })).toThrow("AUTH_DISABLE_SIGN_UP must be 0 or 1");
  });
  it("configures the shared execution lease TTL with a 90 second default", () => {
    expect(loadNodeConfig(minimal).execution.leaseTtlMs).toBe(90_000);
    expect(loadNodeConfig(minimal).execution.progressTimeoutMs).toBe(90_000);
    expect(loadNodeConfig({ ...minimal, OMA_SESSION_EXECUTION_LEASE_TTL_MS: "12000" }).execution.leaseTtlMs).toBe(12000);
    expect(loadNodeConfig({ ...minimal, OMA_SESSION_EXECUTION_PROGRESS_TIMEOUT_MS: "18000" }).execution.progressTimeoutMs).toBe(18000);
    expect(() => loadNodeConfig({ ...minimal, OMA_SESSION_EXECUTION_LEASE_TTL_MS: "0" })).toThrow();
    expect(() => loadNodeConfig({ ...minimal, OMA_SESSION_EXECUTION_PROGRESS_TIMEOUT_MS: "0" })).toThrow();
  });
  it("applies self-host defaults with explicit Memory storage", () => {
    const config = loadNodeConfig(minimal);

    expect(config.processMode).toBe("standalone");
    expect(config.database).toEqual({ kind: "sqlite", path: "./data/oma.db" });
    expect(config.auth).toMatchObject({ disabled: false, databasePath: "./data/auth.db", requireEmailVerify: false, disableSignUp: false });
    expect(config.auth.secret).toBeUndefined();
    expect(config.blobs.memory).toEqual({ kind: "localfs", dir: "./data/memory-blobs" });
    expect(config.blobs.files).toEqual({ kind: "localfs", dir: "./data/files-blobs" });
    expect(config.memoryQueue).toBe("auto");
    expect(config.sessionWakeupQueue).toEqual({
      mode: "auto",
      reconcileIntervalMs: 15_000,
      reconcileBatchSize: 50,
      sqlPollIntervalMs: 250,
      visibilityTimeoutMs: 60_000,
      maxRetries: 5,
    });
    expect(config.realtime).toEqual({ mode: "memory", pollIntervalMs: 300 });
    expect(config.execution.concurrency).toBe(8);
    expect(config.workspace).toEqual({ strategy: "ephemeral", checkpointIntervalMs: 60_000, sandboxLeaseTtlMs: 1_800_000 });
    expect(config.execution.ownerId).toMatch(/^node:\d+:/);
    expect(config.paths).toEqual({ sandboxWorkdir: "./data/sandboxes", sessionOutputs: "./data/session-outputs" });
    expect(config.http).toEqual({ kimiKhaCompat: false, host: "0.0.0.0", port: 8787, gatewayOrigin: "http://localhost:8787", publicBaseUrl: undefined, consoleDir: undefined, consoleOrigins: [], brandingDir: undefined, matter: undefined, metricsToken: undefined, apiKey: undefined });
    expect(loadNodeConfig({ ...minimal, HOST: "127.0.0.1", PORT: "18787" }).http).toMatchObject({ host: "127.0.0.1", port: 18787 });
    expect(loadNodeConfig({ ...minimal, PORT: "0" }).http.port).toBe(0);
    expect(() => loadNodeConfig({ ...minimal, PORT: "70000" })).toThrow(/PORT must be an integer between 0 and 65535/);
    expect(loadNodeConfig({ ...minimal, OMA_KIMI_KHA_COMPAT: "1" }).http.kimiKhaCompat).toBe(true);
    expect(loadNodeConfig({ ...minimal, OMA_KIMI_KHA_COMPAT: "true" }).http.kimiKhaCompat).toBe(false);
    expect(config.tunnels.domainSuffix).toBe("tunnels.localhost");
    expect(config.email).toBeNull();
    expect(config.feishuWsRunner).toBe(false);
    expect(config.dreamCurator).toBe("model");
    // There is no platform model key: model credentials live only on
    // workspace model cards, never in the runtime config.
    expect(config).not.toHaveProperty("model");
    expect(loadNodeConfig({ ...minimal, ANTHROPIC_API_KEY: "sk-ant-platform" })).not.toHaveProperty("model");
    expect(config.cron).toEqual({
      evalTick: "* * * * *",
      memoryRetention: "* * * * *",
      webhookEventsRetention: "* * * * *",
      linearDispatch: "* * * * *",
    });
    expect(config.sandbox.environment).toBe(minimal);
  });

  it("selects the database and realtime fanout from DATABASE_URL", () => {
    const pg = loadNodeConfig({ ...minimal, DATABASE_URL: "postgres://u:p@h:5432/db" });
    expect(pg.database).toEqual({ kind: "postgres", url: "postgres://u:p@h:5432/db" });
    expect(pg.realtime.mode).toBe("pg-notify");

    const mysql = loadNodeConfig({ ...minimal, DATABASE_URL: "mysql://u:p@h:3306/db", OMA_REALTIME_POLL_INTERVAL_MS: "500" });
    expect(mysql.database).toEqual({ kind: "mysql", url: "mysql://u:p@h:3306/db" });
    expect(mysql.realtime).toEqual({ mode: "sql-poll", pollIntervalMs: 500 });
  });

  it("reads S3 blob backends only when all four required values are present", () => {
    expect(() => loadNodeConfig({ NODE_ENV: "test" })).toThrow(/Memory storage requires/);
    expect(() => loadNodeConfig({ ...minimal, MEMORY_S3_REGION: "auto" })).toThrow(/Incomplete MEMORY_S3/);
    expect(() => loadNodeConfig({ ...minimal, MEMORY_S3_ENDPOINT: "http://s3", MEMORY_S3_BUCKET: "b" })).toThrow(/Incomplete MEMORY_S3/);

    const full = loadNodeConfig({
      ...minimal,
      MEMORY_S3_ENDPOINT: "http://s3", MEMORY_S3_BUCKET: "mem", MEMORY_S3_ACCESS_KEY: "ak", MEMORY_S3_SECRET_KEY: "sk",
      MEMORY_S3_POLL_INTERVAL_SEC: "3",
      FILES_S3_ENDPOINT: "http://s3", FILES_S3_BUCKET: "files", FILES_S3_ACCESS_KEY: "ak2", FILES_S3_SECRET_KEY: "sk2", FILES_S3_REGION: "eu-west-1",
    });
    expect(full.blobs.memory).toEqual({
      kind: "s3", endpoint: "http://s3", bucket: "mem", accessKey: "ak", secretKey: "sk", region: "us-east-1",
      // MEMORY_S3_POLL_INTERVAL_SEC below 5s is clamped, as before.
      pollIntervalMs: 5_000,
    });
    expect(full.blobs.files).toEqual({ kind: "s3", endpoint: "http://s3", bucket: "files", accessKey: "ak2", secretKey: "sk2", region: "eu-west-1" });
  });

  it("scopes S3 blob stores with a key prefix and virtual-host/checksum options", () => {
    const config = loadNodeConfig({
      ...minimal,
      MEMORY_S3_ENDPOINT: "https://s3.example", MEMORY_S3_BUCKET: "shared", MEMORY_S3_ACCESS_KEY: "a", MEMORY_S3_SECRET_KEY: "s",
      MEMORY_S3_PREFIX: "prod/openma/memory/", MEMORY_S3_FORCE_PATH_STYLE: "0", MEMORY_S3_REQUEST_CHECKSUM_CALCULATION: "WHEN_REQUIRED",
      FILES_S3_ENDPOINT: "https://s3.example", FILES_S3_BUCKET: "shared", FILES_S3_ACCESS_KEY: "a", FILES_S3_SECRET_KEY: "s",
      FILES_S3_PREFIX: "prod/openma/files/", FILES_S3_FORCE_PATH_STYLE: "0", FILES_S3_REQUEST_CHECKSUM_CALCULATION: "WHEN_REQUIRED",
    });
    expect(config.blobs.memory).toMatchObject({ kind: "s3", prefix: "prod/openma/memory/", forcePathStyle: false, requestChecksumCalculation: "WHEN_REQUIRED" });
    expect(config.blobs.files).toMatchObject({ kind: "s3", prefix: "prod/openma/files/", forcePathStyle: false, requestChecksumCalculation: "WHEN_REQUIRED" });
    expect(() => loadNodeConfig({ ...minimal, MEMORY_S3_ENDPOINT: "https://s3.example", MEMORY_S3_BUCKET: "shared", MEMORY_S3_ACCESS_KEY: "a", MEMORY_S3_SECRET_KEY: "s", MEMORY_S3_PREFIX: "/absolute" })).toThrow(/MEMORY_S3_PREFIX/);
  });

  it("selects Aliyun OSS create-only semantics for S3 blob stores", () => {
    const s3 = (prefix: string) => ({ [`${prefix}_ENDPOINT`]: "https://oss.example", [`${prefix}_BUCKET`]: "b",
      [`${prefix}_ACCESS_KEY`]: "a", [`${prefix}_SECRET_KEY`]: "s", [`${prefix}_CONDITIONAL_CREATE`]: "oss-forbid-overwrite" });
    const config = loadNodeConfig({ ...minimal, ...s3("MEMORY_S3"), ...s3("FILES_S3") });
    expect(config.blobs.files).toMatchObject({ conditionalCreate: "oss-forbid-overwrite" });
    expect(config.blobs.memory).toMatchObject({ conditionalCreate: "oss-forbid-overwrite" });
    expect(loadNodeConfig({ ...minimal, ...s3("FILES_S3"), FILES_S3_CONDITIONAL_CREATE: undefined as unknown as string }).blobs.files)
      .not.toHaveProperty("conditionalCreate");
    expect(() => loadNodeConfig({ ...minimal, ...s3("FILES_S3"), FILES_S3_CONDITIONAL_CREATE: "sometimes" }))
      .toThrow(/FILES_S3_CONDITIONAL_CREATE/);
  });

  it("requires shared S3 blobs when checkpoint_restore is selected and parses its safe-point interval", () => {
    const workspace = { OMA_WORKSPACE_STRATEGY: "checkpoint_restore" };
    expect(() => loadNodeConfig({ ...minimal, ...workspace })).toThrow(/FILES_S3.*checkpoint_restore/i);
    expect(() => loadNodeConfig({ ...minimal, ...workspace, OMA_WORKSPACE_CHECKPOINT_INTERVAL_SEC: "0" }))
      .toThrow(/OMA_WORKSPACE_CHECKPOINT_INTERVAL_SEC/);
    expect(() => loadNodeConfig({ ...minimal, OMA_WORKSPACE_STRATEGY: "durable_mount" })).toThrow(/OMA_WORKSPACE_STRATEGY/);
    const configured = loadNodeConfig({ ...minimal, ...workspace, OMA_WORKSPACE_CHECKPOINT_INTERVAL_SEC: "45",
      FILES_S3_ENDPOINT: "https://oss.example", FILES_S3_BUCKET: "files",
      FILES_S3_ACCESS_KEY: "test-key", FILES_S3_SECRET_KEY: "test-secret" });
    expect(configured.workspace).toEqual({ strategy: "checkpoint_restore", checkpointIntervalMs: 45_000, sandboxLeaseTtlMs: 1_800_000 });
    expect(loadNodeConfig({ ...minimal, OMA_SANDBOX_LEASE_TTL_SEC: "600" }).workspace.sandboxLeaseTtlMs).toBe(600_000);
    expect(() => loadNodeConfig({ ...minimal, OMA_SANDBOX_LEASE_TTL_SEC: "30" })).toThrow(/OMA_SANDBOX_LEASE_TTL_SEC/);
  });

  it("parses the string-encoded flags and numbers exactly as the assembly did", () => {
    const config = loadNodeConfig({
      ...minimal,
      AUTH_DISABLED: "1", AUTH_REQUIRE_EMAIL_VERIFY: "1", FEISHU_WS_RUNNER: "1", MEMORY_QUEUE: "disabled",
      DREAM_CURATOR_MODE: "dedup", OMA_SESSION_EXECUTION_CONCURRENCY: "3", OMA_SESSION_EXECUTION_OWNER_ID: "replica-a",
      SMTP_HOST: "smtp", SMTP_PORT: "465", SMTP_USER: "u", SMTP_PASS: "p", SMTP_FROM: "noreply@x",
      GATEWAY_ORIGIN: "https://gw", PUBLIC_BASE_URL: "https://pub",
    });
    expect(config.auth.disabled).toBe(true);
    expect(config.auth.requireEmailVerify).toBe(true);
    expect(config.feishuWsRunner).toBe(true);
    expect(config.memoryQueue).toBe("disabled");
    expect(config.dreamCurator).toBe("dedup");
    expect(config.execution).toEqual({ concurrency: 3, ownerId: "replica-a", leaseTtlMs: 90_000, progressTimeoutMs: 90_000 });
    expect(loadNodeConfig({ ...minimal, OMA_SESSION_EXECUTION_RECONCILE_INTERVAL_MS: "30000" }).execution.reconcileIntervalMs).toBe(30_000);
    expect(() => loadNodeConfig({ ...minimal, OMA_SESSION_EXECUTION_RECONCILE_INTERVAL_MS: "500" }))
      .toThrow(/OMA_SESSION_EXECUTION_RECONCILE_INTERVAL_MS/);
    expect(config.email).toEqual({ host: "smtp", port: 465, secure: true, user: "u", pass: "p", fromAddress: "noreply@x" });
    expect(config.http.gatewayOrigin).toBe("https://gw");
    expect(config.http.publicBaseUrl).toBe("https://pub");
    // GATEWAY_ORIGIN falls back to PUBLIC_BASE_URL.
    expect(loadNodeConfig({ ...minimal, PUBLIC_BASE_URL: "https://pub" }).http.gatewayOrigin).toBe("https://pub");
  });

  it("reports every configuration problem at once", () => {
    let error: Error | undefined;
    try {
      loadNodeConfig({
        ...minimal,
        OPENMA_PROCESS_MODE: "cluster",
        OMA_REALTIME_FANOUT: "redis",
        OMA_SESSION_EXECUTION_CONCURRENCY: "many",
        MEMORY_S3_ENDPOINT: "http://s3", MEMORY_S3_BUCKET: "b", MEMORY_S3_ACCESS_KEY: "a", MEMORY_S3_SECRET_KEY: "s",
        MEMORY_S3_POLL_INTERVAL_SEC: "soon",
        SMTP_HOST: "smtp", SMTP_PORT: "abc",
      });
    } catch (caught) {
      error = caught as Error;
    }
    expect(error?.name).toBe("NodeConfigError");
    expect(error?.message).toContain("5 problems");
    for (const key of ["OPENMA_PROCESS_MODE", "OMA_REALTIME_FANOUT", "OMA_SESSION_EXECUTION_CONCURRENCY", "MEMORY_S3_POLL_INTERVAL_SEC", "SMTP_PORT"]) {
      expect(error?.message.split(key).length - 1).toBe(1);
    }
  });

  it("parses the SANDBOX_IMAGES catalog and fails startup on a malformed one", () => {
    expect(loadNodeConfig(minimal).sandbox.images?.list()).toEqual([]);
    const config = loadNodeConfig({
      ...minimal,
      SANDBOX_IMAGES: JSON.stringify({ analytics: { reference: "registry.example/analytics:1", label: "Analytics" } }),
    });
    expect(config.sandbox.images?.get("analytics")?.reference).toBe("registry.example/analytics:1");
    expect(config.sandbox.images?.list()).toEqual([{ alias: "analytics", label: "Analytics", description: null }]);
    expect(() => loadNodeConfig({ ...minimal, SANDBOX_IMAGES: "{not json" }))
      .toThrow(/SANDBOX_IMAGES must be valid JSON/);
    expect(() => loadNodeConfig({ ...minimal, SANDBOX_IMAGES: '{"analytics":{}}' }))
      .toThrow(/SANDBOX_IMAGES\["analytics"\]\.reference must be a non-empty string/);
  });

  it("keeps the serverless-mode requirements", () => {
    expect(() => loadNodeConfig({ ...minimal, OPENMA_PROCESS_MODE: "serverless", DATABASE_URL: "mysql://u:p@h/db" }))
      .toThrow(/DATABASE_URL must be PostgreSQL in serverless mode/);
  });

  it("parses and validates SESSION_WAKEUP_QUEUE settings", () => {
    const custom = loadNodeConfig({
      ...minimal,
      SESSION_WAKEUP_QUEUE: "sql",
      SESSION_WAKEUP_RECONCILE_INTERVAL_MS: "5000",
      SESSION_WAKEUP_RECONCILE_BATCH_SIZE: "25",
      SESSION_WAKEUP_SQL_POLL_INTERVAL_MS: "100",
      SESSION_WAKEUP_VISIBILITY_TIMEOUT_MS: "30000",
      SESSION_WAKEUP_MAX_RETRIES: "3",
    });
    expect(custom.sessionWakeupQueue).toEqual({
      mode: "sql",
      reconcileIntervalMs: 5_000,
      reconcileBatchSize: 25,
      sqlPollIntervalMs: 100,
      visibilityTimeoutMs: 30_000,
      maxRetries: 3,
    });
    expect(loadNodeConfig({ ...minimal, SESSION_WAKEUP_QUEUE: "external" }).sessionWakeupQueue?.mode).toBe("external");
    expect(loadNodeConfig({ ...minimal, SESSION_WAKEUP_QUEUE: "poll" }).sessionWakeupQueue?.mode).toBe("poll");
    expect(() => loadNodeConfig({ ...minimal, SESSION_WAKEUP_QUEUE: "kafka" }))
      .toThrow(/SESSION_WAKEUP_QUEUE must be/);
    expect(() => loadNodeConfig({ ...minimal, SESSION_WAKEUP_RECONCILE_INTERVAL_MS: "50" }))
      .toThrow(/SESSION_WAKEUP_RECONCILE_INTERVAL_MS/);
    expect(() => loadNodeConfig({ ...minimal, SESSION_WAKEUP_RECONCILE_BATCH_SIZE: "0" }))
      .toThrow(/SESSION_WAKEUP_RECONCILE_BATCH_SIZE/);
  });

  it("parses OMA_VIRTUAL_UNIT_PRICES, OMA_WORKSPACE_QUOTA, and OMA_WORKSPACE_QUOTA_ON_ERROR with strict validation", () => {
    expect(loadNodeConfig(minimal).usage).toBeUndefined();

    const config = loadNodeConfig({
      ...minimal,
      OMA_VIRTUAL_UNIT_PRICES: JSON.stringify({
        version: 1,
        currency: "USD",
        units: {
          sandbox_active_seconds: { usd_per_units: "0.003", unit_quantity: 60 },
        },
      }),
      OMA_WORKSPACE_QUOTA: JSON.stringify({
        window: { type: "calendar_month_utc" },
        default_limits: {
          max_total_spend_usd: "10.00",
          max_virtual_units: { sandbox_active_seconds: 3600 },
        },
        deny_response: {
          status: 429,
          error_type: "workspace_quota_exceeded",
          code: "monthly_cap",
          message: "Monthly workspace quota exceeded",
        },
      }),
      OMA_WORKSPACE_QUOTA_ON_ERROR: "fail_closed",
    });

    expect(config.usage?.virtualUnitPricing?.units.sandbox_active_seconds).toEqual({
      usd_per_units: "0.003",
      unit_quantity: 60,
    });
    expect(config.usage?.workspaceQuota?.defaultLimits?.maxTotalSpendUsd).toBe("10.00");
    expect(config.usage?.workspaceQuota?.defaultLimits?.maxVirtualUnits).toEqual({
      sandbox_active_seconds: 3600n,
    });
    expect(config.usage?.quotaOnError).toBe("fail_closed");

    // Redaction serializes BigInt limits cleanly without throwing.
    const redactedJson = JSON.stringify(redactNodeConfig(config));
    expect(redactedJson).toContain("\"sandbox_active_seconds\":\"3600\"");

    expect(() => loadNodeConfig({ ...minimal, OMA_VIRTUAL_UNIT_PRICES: "{bad" }))
      .toThrow(/OMA_VIRTUAL_UNIT_PRICES must be valid JSON/);
    expect(() => loadNodeConfig({ ...minimal, OMA_WORKSPACE_QUOTA: JSON.stringify({ deny_response: { status: 200 } }) }))
      .toThrow(/between 400 and 599/);
    expect(() => loadNodeConfig({ ...minimal, OMA_WORKSPACE_QUOTA_ON_ERROR: "ignore" }))
      .toThrow(/OMA_WORKSPACE_QUOTA_ON_ERROR must be "fail_open" or "fail_closed"/);
  });
});

describe("redactNodeConfig", () => {
  it("hides secrets and credentials but keeps everything needed to recognise a deployment", () => {
    const config: NodeConfig = loadNodeConfig({
      ...minimal,
      DATABASE_URL: "mysql://qa:supersecret@db.internal:3306/openma",
      BETTER_AUTH_SECRET: "auth-secret", PLATFORM_ROOT_SECRET: "root-secret", API_KEY: "static-key",
      GOOGLE_CLIENT_ID: "gid", GOOGLE_CLIENT_SECRET: "gsecret",
      MEMORY_S3_ENDPOINT: "http://s3", MEMORY_S3_BUCKET: "mem", MEMORY_S3_ACCESS_KEY: "ak", MEMORY_S3_SECRET_KEY: "sk",
      SMTP_HOST: "smtp", SMTP_PASS: "smtp-pass",
      METRICS_BIND_TOKEN: "mt", INTEGRATIONS_INTERNAL_TOKEN: "it", OMA_MANAGED_AGENTS_WEBHOOK_SIGNING_KEY: "wk",
      E2B_API_KEY: "e2b-secret",
      MATTER_URL: "http://matter:4720", MATTER_PROXY_SECRET: "matter-proxy-secret",
    });

    const redacted = JSON.stringify(redactNodeConfig(config));

    for (const secret of ["supersecret", "auth-secret", "root-secret", "static-key", "gsecret", "\"sk\"", "smtp-pass", "\"mt\"", "\"it\"", "\"wk\"", "e2b-secret", "matter-proxy-secret"]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain("mysql://qa:***@db.internal:3306/openma");
    expect(redacted).toContain("http://matter:4720");
    expect(redacted).toContain("\"bucket\":\"mem\"");
    expect(redacted).toContain("\"gid\"");
    expect(redacted).toContain("\"kind\":\"mysql\"");
    // The provider's own namespace is opaque to the control plane and is not echoed.
    expect(redacted).not.toContain("environment");
  });
});

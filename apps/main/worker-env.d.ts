declare namespace Cloudflare {
  interface Env {
    CONFIG_KV: KVNamespace;
    SESSION_DO?: DurableObjectNamespace;
    TENANT_SHARD_DO?: DurableObjectNamespace;
    SANDBOX?: DurableObjectNamespace;
    WORKSPACE_BUCKET?: R2Bucket;
    FILES_BUCKET?: R2Bucket;
    ASSETS?: { fetch: (req: Request) => Promise<Response> };
    /** Analytics Engine binding for structured error/event metrics.
     *  See packages/shared/src/metrics.ts for the schema convention. */
    ANALYTICS?: AnalyticsEngineDataset;
    API_KEY: string;
    /** Default model_id handle for agents that omit `model`. It names a
     *  workspace model card; there is no platform model key. */
    ANTHROPIC_MODEL?: string;
    TAVILY_API_KEY?: string;
    CLOUDFLARE_API_TOKEN?: string;
    CLOUDFLARE_ACCOUNT_ID?: string;
    GITHUB_TOKEN?: string;
    GITHUB_REPO?: string;
    RATE_LIMIT_WRITE?: number;
    RATE_LIMIT_READ?: number;
  }

  interface GlobalProps {
    mainModule: typeof import("./src/index");
  }
}

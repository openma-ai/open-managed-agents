import {
  CodeModeBondPluginDescriptor,
  EnvironmentBondPluginDescriptor,
  McpBondPluginDescriptor,
  OpenMatterBondPluginDescriptor,
  ServerToolBondPluginDescriptor,
  makeApiKeyAuthPluginLayer,
  makeOidcCookieAuthPluginLayer,
} from "@openma/console-engine";
import { Badge, StatusPill } from "../components/Badge.tsx";
import type { AuthPluginUi, BondPluginUi } from "./types.ts";

function mapAuthTone(status: string): "completed" | "running" | "errored" | "idle" {
  if (status === "Authenticated") return "completed";
  if (status === "Authenticating") return "running";
  if (status === "Expired") return "errored";
  return "idle";
}

function BondPageShell({
  title,
  subtitle,
  badge,
  properties,
}: {
  readonly title: string;
  readonly subtitle: string;
  readonly badge: string;
  readonly properties: ReadonlyArray<readonly [string, string]>;
}) {
  return (
    <div className="console-detail-layout">
      <div className="console-detail-stack max-w-4xl">
        <div className="console-detail-title-block">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1>{title}</h1>
            <StatusPill status="completed" label={badge} />
          </div>
          <p>{subtitle}</p>
        </div>

        <section className="console-property-group">
          <h2 className="console-property-group-title">Bond Isolation Contract</h2>
          <dl className="console-property-list">
            {properties.map(([k, v]) => (
              <div key={k} className="console-property-row">
                <dt>{k}</dt>
                <dd className="font-mono text-xs">{v}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </div>
  );
}

function BondSessionCard({
  title,
  status,
  statusLabel,
  summary,
  meta,
}: {
  readonly title: string;
  readonly status: "completed" | "idle" | "awaiting" | "neutral";
  readonly statusLabel: string;
  readonly summary: string;
  readonly meta: string;
}) {
  return (
    <section className="console-property-group space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display text-sm font-semibold text-fg">{title}</h3>
        <StatusPill status={status} label={statusLabel} />
      </div>
      <p className="text-xs leading-relaxed text-fg-muted">{summary}</p>
      <div>
        <Badge label={meta} />
      </div>
    </section>
  );
}

export const createApiKeyAuthPluginUi = (apiKey = "oma_dev_local"): AuthPluginUi => ({
  id: "builtin-api-key",
  label: "API Key Auth",
  layer: makeApiKeyAuthPluginLayer({ apiKey, workspaceId: "default" }),
  renderBadge: (onAuthenticate, status) => (
    <div className="flex items-center gap-2">
      <StatusPill status={mapAuthTone(status)} label={`Auth · ${status}`} />
      {status !== "Authenticated" && (
        <button
          type="button"
          onClick={onAuthenticate}
          className="console-pill-btn console-pill-btn--brand"
        >
          Authenticate (API Key)
        </button>
      )}
    </div>
  ),
});

export const createOidcCookieAuthPluginUi = (
  issuerUrl = "https://auth.example.com",
  clientId = "openma-console",
): AuthPluginUi => ({
  id: "plugin-oidc-cookie",
  label: "OIDC / Cookie Auth",
  layer: makeOidcCookieAuthPluginLayer({
    issuerUrl,
    clientId,
    initialToken: "oidc_demo_token",
    workspaceId: "default",
  }),
  renderBadge: (onAuthenticate, status) => (
    <div className="flex items-center gap-2">
      <StatusPill status={mapAuthTone(status)} label={`OIDC · ${status}`} />
      {status !== "Authenticated" && (
        <button
          type="button"
          onClick={onAuthenticate}
          className="console-pill-btn console-pill-btn--brand"
        >
          Sign in (OIDC)
        </button>
      )}
    </div>
  ),
});

export const OpenMatterBondPluginUi: BondPluginUi = {
  descriptor: OpenMatterBondPluginDescriptor,
  renderPage: () => (
    <BondPageShell
      title="OpenMatter Channel Bond"
      badge="1-Table Private Store"
      subtitle="Pluggable channel bridge (Feishu / Slack / GitHub / GitLab) communicating with the core POMDP loop strictly via CMA Session Events and RequiresAction cold hibernation."
      properties={[
        ["Private Table", "matter_bindings (outside 16+2 Pure Kernel)"],
        ["Inbound API", "POST /v1/bonds/matter/inbound"],
        ["Deduplication", "dedupe_key idempotent append on (workspace_id, session_id, thread_id)"],
        ["Coupling", "Zero lateral Bond imports (AX-5 proved)"],
      ]}
    />
  ),
  renderSessionPanel: (sessionId) => (
    <BondSessionCard
      title="Channel Thread Binding"
      status="idle"
      statusLabel="Unbound"
      summary={`Session ${sessionId} is ready to bind external Feishu, Slack, or GitHub threads through OpenMatter.`}
      meta="bond:channel"
    />
  ),
};

export const EnvironmentBondPluginUi: BondPluginUi = {
  descriptor: EnvironmentBondPluginDescriptor,
  renderPage: () => (
    <BondPageShell
      title="Environment Bond"
      badge="CRI / CSI Bridge"
      subtitle="Language-agnostic sandbox & worker execution plane (Cloud ≡ Self-Hosted). Rust native local runner and TS cloud sandbox adapters share the identical EnvironmentBondPort wire contract."
      properties={[
        ["Private Tables", "env_templates / env_instances / env_leases"],
        ["Bridge Protocol", "POST /v1/env/exec · GET /v1/env/healthz (--env-bond-url)"],
        ["Cold Hibernation", "Unified RequiresAction lease release on long-running commands"],
        ["Memory Mounts", "Versioned FUSE workspace & memory store projections"],
      ]}
    />
  ),
  renderSessionPanel: (sessionId) => (
    <BondSessionCard
      title="Environment Lease & FUSE"
      status="completed"
      statusLabel="Isolated"
      summary={`Execution lease for ${sessionId} runs strictly outside Ring 1 Core with epoch-fenced ownership.`}
      meta="bond:environment"
    />
  ),
};

export const McpBondPluginUi: BondPluginUi = {
  descriptor: McpBondPluginDescriptor,
  renderPage: () => (
    <BondPageShell
      title="MCP Discovery & Execution Bond"
      badge="Prefix Frozen"
      subtitle="EventLog-decoupled async MCP worker with private 3-table schema store, 3-attempt transient tools/list warmup, Compaction Prompt Cache prefix freeze, and zero-cooldown 401/403 fast-fail."
      properties={[
        ["Private Tables", "thread_mcp_states / mcp_tool_schemas / mcp_leases"],
        ["Prompt Cache", "Monotonic frozen_schema_sha256 window + tool_search progressive disclosure"],
        ["Ambiguous Policy", "tools/call NEVER auto-replayed on Ambiguous (INV-S1)"],
        ["Auth Recovery", "401/403 bypasses 30s network cooldown for instant Vault rotation"],
      ]}
    />
  ),
  renderSessionPanel: (sessionId) => (
    <BondSessionCard
      title="MCP Discovery & Prefix Freeze"
      status="completed"
      statusLabel="Frozen Window"
      summary={`Frozen tools[] prefix active for ${sessionId}; deferred schemas unlock monotonically via tool_search.`}
      meta="bond:mcp"
    />
  ),
};

export const CodeModeBondPluginUi: BondPluginUi = {
  descriptor: CodeModeBondPluginDescriptor,
  renderPage: () => (
    <BondPageShell
      title="Durable Code Mode"
      badge="ILVM Proved"
      subtitle="Runtime-agnostic durable multi-step script execution surviving Cold Hibernation across openma-host, Cloudflare Workers (wasm32), and Vercel Functions via EventLog step memoization."
      properties={[
        ["Formal Spec", "code_mode_durable.ilvm (236 states · 6/6 mutants killed)"],
        ["Endpoint", "POST /v1/bonds/code-mode/runs"],
        ["Replay Cost", "0ms deterministic EventLog replay for already-committed steps"],
        ["Safety Guard", "At-most-once dispatch; Ambiguous halts fail-closed"],
      ]}
    />
  ),
  renderSessionPanel: (sessionId) => (
    <BondSessionCard
      title="Durable Code-Mode Replay"
      status="completed"
      statusLabel="Memoized"
      summary={`Completed code-mode steps in ${sessionId} replay deterministically from EventLog with zero re-execution.`}
      meta="bond:code_mode"
    />
  ),
};

export const ServerToolBondPluginUi: BondPluginUi = {
  descriptor: ServerToolBondPluginDescriptor,
  renderPage: () => (
    <BondPageShell
      title="Server Tool Bond"
      badge="SSRF Shielded"
      subtitle="First-class server-side web_fetch and web_search tools isolated outside Ring 1 Core and sandboxes, protected by DNS-rebinding SSRF shields, allowed_hosts allowlists, and pure HTML-to-Markdown extraction."
      properties={[
        ["Endpoint", "POST /v1/bonds/server-tools/invoke"],
        ["SSRF Defense", "Blocks RFC1918, loopback, link-local 169.254.169.254, IPv6 ULA & redirects"],
        ["Extraction", "Pure Rust HTML-to-Markdown converter (zero external Workers AI lock-in)"],
        ["Timeout Semantics", "Gateway timeout maps fail-closed to Ambiguous (504)"],
      ]}
    />
  ),
  renderSessionPanel: (sessionId) => (
    <BondSessionCard
      title="Server Tool SSRF & Allowlist"
      status="completed"
      statusLabel="Shield Active"
      summary={`Session ${sessionId} blocks private/metadata IPs and cross-host redirects fail-closed.`}
      meta="bond:server_tool"
    />
  ),
};

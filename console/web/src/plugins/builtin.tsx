import {
  type AuthPluginApi,
  CodeModeBondPluginDescriptor,
  EnvironmentBondPluginDescriptor,
  HarborEvalsBondPluginDescriptor,
  McpBondPluginDescriptor,
  OpenMatterBondPluginDescriptor,
  ServerToolBondPluginDescriptor,
  buildOidcAuthorizeUrl,
  generatePkcePair,
  makeApiKeyAuthPluginLayer,
  makeBffCookieAuthPluginLayer,
  makeOidcPkceAuthPluginLayer,
  materializeSharedAuthLayer,
} from "@openma/console-engine";
import { Effect } from "effect";
import { type FormEvent, useState, useSyncExternalStore } from "react";
import { Badge, StatusPill } from "../components/Badge.tsx";
import type { AuthPluginUi, BondPluginPageContext, BondPluginUi } from "./types.ts";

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

function ApiKeyAuthBadgeControl({
  api,
  initialKey,
  initialWorkspace,
  onAuthenticate,
  onSignOut,
  status,
}: {
  readonly api: AuthPluginApi;
  readonly initialKey: string;
  readonly initialWorkspace: string;
  readonly onAuthenticate: () => void;
  readonly onSignOut?: () => void;
  readonly status: string;
}) {
  const [open, setOpen] = useState(false);
  const [apiKey, setApiKey] = useState(initialKey);
  const [workspaceId, setWorkspaceId] = useState(initialWorkspace);

  const authSnap = useSyncExternalStore(
    api.subscribeAuth,
    api.getAuthSnapshot,
    api.getAuthSnapshot,
  );
  const activeSession = authSnap.session;
  const busy = authSnap.state.phase === "SigningIn" || authSnap.state.phase === "Refreshing";

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await Effect.runPromise(api.signIn({ apiKey, workspaceId }));
      setOpen(false);
      onAuthenticate();
    } catch {
      // Error state is published authoritatively by ILVM `console_auth_session_v1_effect`
    }
  };

  const handleLogout = async () => {
    await Effect.runPromise(api.signOut);
    setOpen(false);
    onSignOut?.();
  };

  return (
    <div className="relative flex items-center gap-1.5" data-testid="auth-plugin-apikey">
      {status === "Authenticated" ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="cursor-pointer bg-transparent p-0"
          title="Manage API Key session"
          data-testid="auth-badge-authenticated"
        >
          <StatusPill
            status="completed"
            label={`API Key · ${activeSession?.workspaceId ?? workspaceId}`}
          />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => {
            if (activeSession) {
              onAuthenticate();
            } else {
              setOpen(true);
            }
          }}
          className="console-pill-btn console-pill-btn--brand"
          data-testid="auth-btn-authenticate"
        >
          Authenticate (API Key)
        </button>
      )}

      {open && (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="absolute top-9 right-0 z-50 w-72 space-y-2.5 rounded-xl border border-border bg-bg-surface p-3 shadow-card-soft"
          data-testid="auth-popover-apikey"
        >
          <div className="flex items-center justify-between">
            <span className="font-display text-xs font-semibold text-fg">API Key Auth</span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="text-xs text-fg-subtle hover:text-fg"
            >
              Close
            </button>
          </div>
          <label className="block space-y-1 text-[11px] text-fg-muted">
            <span>API Key</span>
            <input
              type="password"
              required
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="oma_dev_local"
              className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
            />
          </label>
          <label className="block space-y-1 text-[11px] text-fg-muted">
            <span>Workspace</span>
            <input
              type="text"
              value={workspaceId}
              onChange={(e) => setWorkspaceId(e.target.value)}
              placeholder="default"
              className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
            />
          </label>
          {authSnap.lastError && <div className="text-[11px] text-danger">{authSnap.lastError}</div>}
          <div className="flex items-center justify-between gap-2 pt-1">
            {activeSession ? (
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="console-pill-btn text-xs"
                data-testid="auth-btn-signout"
              >
                Sign out
              </button>
            ) : (
              <span />
            )}
            <button
              type="submit"
              disabled={busy}
              className="console-pill-btn console-pill-btn--brand text-xs"
            >
              {busy ? "Applying…" : "Apply Key"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function OidcPkceAuthBadgeControl({
  api,
  issuerUrl,
  clientId,
  redirectUri,
  authorizationEndpoint,
  initialWorkspace,
  onAuthenticate,
  onSignOut,
  status,
}: {
  readonly api: AuthPluginApi;
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly authorizationEndpoint: string;
  readonly initialWorkspace: string;
  readonly onAuthenticate: () => void;
  readonly onSignOut?: () => void;
  readonly status: string;
}) {
  const [open, setOpen] = useState(false);
  const [accessToken, setAccessToken] = useState("");
  const [workspaceId, setWorkspaceId] = useState(initialWorkspace);

  const authSnap = useSyncExternalStore(
    api.subscribeAuth,
    api.getAuthSnapshot,
    api.getAuthSnapshot,
  );
  const activeSession = authSnap.session;
  const busy = authSnap.state.phase === "SigningIn" || authSnap.state.phase === "Refreshing";

  const handleLaunchPkce = async () => {
    const pkce = await generatePkcePair();
    const state = globalThis.crypto.randomUUID();
    if (typeof window !== "undefined" && window.sessionStorage) {
      window.sessionStorage.setItem("openma_oidc_pkce_verifier", pkce.verifier);
      window.sessionStorage.setItem("openma_oidc_pkce_state", state);
    }
    const authUrl = buildOidcAuthorizeUrl({
      authorizationEndpoint,
      clientId,
      redirectUri,
      state,
      codeChallenge: pkce.challenge,
    });
    if (typeof window !== "undefined") {
      window.location.assign(authUrl);
    }
  };

  const handleTokenSubmit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await Effect.runPromise(api.signIn({ accessToken, workspaceId }));
      setAccessToken("");
      setOpen(false);
      onAuthenticate();
    } catch {
      // Error state is published authoritatively by ILVM `console_auth_session_v1_effect`
    }
  };

  const handleLogout = async () => {
    await Effect.runPromise(api.signOut);
    setOpen(false);
    onSignOut?.();
  };

  return (
    <div className="relative flex items-center gap-1.5" data-testid="auth-plugin-oidc">
      {status === "Authenticated" ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="cursor-pointer bg-transparent p-0"
          title="Manage OIDC PKCE session"
          data-testid="auth-badge-authenticated"
        >
          <StatusPill
            status="completed"
            label={`OIDC · ${activeSession?.subjectId ?? clientId}`}
          />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => {
            if (activeSession) {
              onAuthenticate();
            } else {
              setOpen(true);
            }
          }}
          className="console-pill-btn console-pill-btn--brand"
          data-testid="auth-btn-authenticate"
        >
          Sign in (OIDC)
        </button>
      )}

      {open && (
        <div
          className="absolute top-9 right-0 z-50 w-80 space-y-2.5 rounded-xl border border-border bg-bg-surface p-3 shadow-card-soft"
          data-testid="auth-popover-oidc"
        >
          <div className="flex items-center justify-between">
            <span className="font-display text-xs font-semibold text-fg">
              OIDC PKCE ({clientId})
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="text-xs text-fg-subtle hover:text-fg"
            >
              Close
            </button>
          </div>
          <div className="truncate font-mono text-[10px] text-fg-subtle">{issuerUrl}</div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleLaunchPkce()}
            className="console-pill-btn console-pill-btn--brand w-full justify-center text-xs"
            data-testid="auth-btn-oidc-pkce"
          >
            {busy ? "Authenticating…" : "Continue with SSO (PKCE S256)"}
          </button>
          <form onSubmit={(e) => void handleTokenSubmit(e)} className="space-y-2 border-t border-border/60 pt-2">
            <label className="block space-y-1 text-[11px] text-fg-muted">
              <span>Or paste OIDC JWT / Bearer Token</span>
              <input
                type="password"
                required
                value={accessToken}
                onChange={(e) => setAccessToken(e.target.value)}
                placeholder="eyJhbGciOiJIUzI1NiIs..."
                className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
              />
            </label>
            <label className="block space-y-1 text-[11px] text-fg-muted">
              <span>Workspace</span>
              <input
                type="text"
                value={workspaceId}
                onChange={(e) => setWorkspaceId(e.target.value)}
                className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
              />
            </label>
            {authSnap.lastError && <div className="text-[11px] text-danger">{authSnap.lastError}</div>}
            <div className="flex items-center justify-between gap-2 pt-1">
              {activeSession ? (
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="console-pill-btn text-xs"
                  data-testid="auth-btn-signout"
                >
                  Sign out
                </button>
              ) : (
                <span />
              )}
              <button type="submit" disabled={busy} className="console-pill-btn text-xs">
                Use Token
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function BffCookieAuthBadgeControl({
  api,
  initialWorkspace,
  onAuthenticate,
  onSignOut,
  status,
}: {
  readonly api: AuthPluginApi;
  readonly initialWorkspace: string;
  readonly onAuthenticate: () => void;
  readonly onSignOut?: () => void;
  readonly status: string;
}) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [workspaceId, setWorkspaceId] = useState(initialWorkspace);

  const authSnap = useSyncExternalStore(
    api.subscribeAuth,
    api.getAuthSnapshot,
    api.getAuthSnapshot,
  );
  const activeSession = authSnap.session;
  const busy = authSnap.state.phase === "SigningIn" || authSnap.state.phase === "Refreshing";

  const handleProbeCookie = async () => {
    try {
      await Effect.runPromise(api.signIn({ workspaceId }));
      setOpen(false);
      onAuthenticate();
    } catch {
      // Error state is published authoritatively by ILVM `console_auth_session_v1_effect`
    }
  };

  const handleEmailSignIn = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await Effect.runPromise(api.signIn({ email, password, workspaceId }));
      setPassword("");
      setOpen(false);
      onAuthenticate();
    } catch {
      // Error state is published authoritatively by ILVM `console_auth_session_v1_effect`
    }
  };

  const handleLogout = async () => {
    await Effect.runPromise(api.signOut);
    setOpen(false);
    onSignOut?.();
  };

  return (
    <div className="relative flex items-center gap-1.5" data-testid="auth-plugin-bff">
      {status === "Authenticated" ? (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="cursor-pointer bg-transparent p-0"
          title="Manage BFF Cookie session"
          data-testid="auth-badge-authenticated"
        >
          <StatusPill
            status="completed"
            label={`Cookie · ${activeSession?.subjectId ?? "session"}`}
          />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="console-pill-btn console-pill-btn--brand"
          data-testid="auth-btn-authenticate"
        >
          Sign in (Cookie BFF)
        </button>
      )}

      {open && (
        <div
          className="absolute top-9 right-0 z-50 w-80 space-y-2.5 rounded-xl border border-border bg-bg-surface p-3 shadow-card-soft"
          data-testid="auth-popover-bff"
        >
          <div className="flex items-center justify-between">
            <span className="font-display text-xs font-semibold text-fg">
              HttpOnly Cookie Session (BFF)
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="text-xs text-fg-subtle hover:text-fg"
            >
              Close
            </button>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleProbeCookie()}
            className="console-pill-btn w-full justify-center text-xs"
            data-testid="auth-btn-bff-probe"
          >
            Adopt Active Browser Cookie
          </button>
          <form onSubmit={(e) => void handleEmailSignIn(e)} className="space-y-2 border-t border-border/60 pt-2">
            <label className="block space-y-1 text-[11px] text-fg-muted">
              <span>Email</span>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="operator@openma.ai"
                className="w-full rounded-md border border-border bg-bg px-2 py-1 text-xs text-fg"
              />
            </label>
            <label className="block space-y-1 text-[11px] text-fg-muted">
              <span>Password</span>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-md border border-border bg-bg px-2 py-1 text-xs text-fg"
              />
            </label>
            <label className="block space-y-1 text-[11px] text-fg-muted">
              <span>Workspace</span>
              <input
                type="text"
                value={workspaceId}
                onChange={(e) => setWorkspaceId(e.target.value)}
                className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
              />
            </label>
            {authSnap.lastError && <div className="text-[11px] text-danger">{authSnap.lastError}</div>}
            <div className="flex items-center justify-between gap-2 pt-1">
              {activeSession ? (
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="console-pill-btn text-xs"
                  data-testid="auth-btn-signout"
                >
                  Sign out
                </button>
              ) : (
                <span />
              )}
              <button
                type="submit"
                disabled={busy}
                className="console-pill-btn console-pill-btn--brand text-xs"
              >
                {busy ? "Signing in…" : "Sign in"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export const createApiKeyAuthPluginUi = (
  apiKey = "oma_dev_local",
  workspaceId = "default",
): AuthPluginUi => {
  const shared = materializeSharedAuthLayer(
    makeApiKeyAuthPluginLayer(apiKey ? { apiKey, workspaceId } : undefined),
  );
  return {
    id: "builtin-api-key",
    label: "API Key Auth",
    layer: shared.layer,
    renderBadge: (onAuthenticate, status, onSignOut) => (
      <ApiKeyAuthBadgeControl
        api={shared.api}
        initialKey={apiKey}
        initialWorkspace={workspaceId}
        onAuthenticate={onAuthenticate}
        onSignOut={onSignOut}
        status={status}
      />
    ),
  };
};

export const createOidcCookieAuthPluginUi = (
  issuerUrl = "https://auth.example.com",
  clientId = "openma-console",
  opts?: {
    readonly initialToken?: string;
    readonly workspaceId?: string;
    readonly redirectUri?: string;
    readonly authorizationEndpoint?: string;
    readonly tokenEndpoint?: string;
  },
): AuthPluginUi => {
  const workspaceId = opts?.workspaceId ?? "default";
  const issuerBase = issuerUrl.replace(/\/+$/, "");
  const redirectUri =
    opts?.redirectUri ??
    (typeof window !== "undefined" ? `${window.location.origin}/auth/callback` : `${issuerBase}/callback`);
  const authorizationEndpoint = opts?.authorizationEndpoint ?? `${issuerBase}/authorize`;
  const shared = materializeSharedAuthLayer(
    makeOidcPkceAuthPluginLayer({
      issuerUrl,
      clientId,
      redirectUri,
      authorizationEndpoint,
      tokenEndpoint: opts?.tokenEndpoint,
      initialToken: opts?.initialToken,
      workspaceId,
      descriptorId: "plugin-oidc-cookie",
    }),
  );
  return {
    id: "plugin-oidc-cookie",
    label: "OIDC PKCE Auth",
    layer: shared.layer,
    renderBadge: (onAuthenticate, status, onSignOut) => (
      <OidcPkceAuthBadgeControl
        api={shared.api}
        issuerUrl={issuerUrl}
        clientId={clientId}
        redirectUri={redirectUri}
        authorizationEndpoint={authorizationEndpoint}
        initialWorkspace={workspaceId}
        onAuthenticate={onAuthenticate}
        onSignOut={onSignOut}
        status={status}
      />
    ),
  };
};

export const createBffCookieAuthPluginUi = (opts?: {
  readonly baseUrl?: string;
  readonly sessionPath?: string;
  readonly signInPath?: string;
  readonly signOutPath?: string;
  readonly workspaceId?: string;
  readonly label?: string;
}): AuthPluginUi => {
  const workspaceId = opts?.workspaceId ?? "default";
  const shared = materializeSharedAuthLayer(
    makeBffCookieAuthPluginLayer({
      baseUrl: opts?.baseUrl ?? "",
      sessionPath: opts?.sessionPath,
      signInPath: opts?.signInPath,
      signOutPath: opts?.signOutPath,
      workspaceId,
      label: opts?.label,
    }),
  );
  return {
    id: "plugin-bff-cookie",
    label: opts?.label ?? "Cookie Session (BFF)",
    layer: shared.layer,
    credentials: "include",
    renderBadge: (onAuthenticate, status, onSignOut) => (
      <BffCookieAuthBadgeControl
        api={shared.api}
        initialWorkspace={workspaceId}
        onAuthenticate={onAuthenticate}
        onSignOut={onSignOut}
        status={status}
      />
    ),
  };
};

export const OpenMatterBondPluginUi: BondPluginUi = {
  descriptor: OpenMatterBondPluginDescriptor,
  renderPage: () => (
    <BondPageShell
      title="OpenMatter Bond (Channels & Deployments)"
      badge="3-Table Private Store"
      subtitle="Unified reactive channel bridge (Feishu / Slack / GitHub / GitLab) and proactive autonomous deployments (cron / manual / channel-bound runs), decoupled from Ring 1 Core via CMA Session Events and Z3-proved ILVM protocols (INV-S27, INV-S31)."
      properties={[
        ["Private Tables", "matter_channel_bindings / matter_deployments / matter_deployment_runs"],
        ["Channel Ingress", "POST /v1/bonds/matter/inbound"],
        ["Deployments API", "POST/GET /v1/deployments · /v1/bonds/matter/deployments/{id}/{run,pause,unpause,archive}"],
        ["Formal Proofs", "matter_channel_bridge.ilvm + matter_deployment.ilvm (Z3 PROVED_UNBOUNDED, AX-5 proved)"],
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

function HarborEvalsPage({ ctx }: { readonly ctx?: BondPluginPageContext }) {
  const runs = ctx?.resourcesState.harborEvalRuns ?? [];
  const busy = ctx?.resourcesState.busy ?? false;
  const passed = runs.filter((r) => r.status === "completed" && (r.reward ?? 0) >= 1).length;
  const meanReward =
    runs.length > 0
      ? runs.reduce((acc, r) => acc + (r.reward ?? 0), 0) / runs.length
      : null;

  return (
    <div className="console-detail-layout">
      <div className="console-detail-stack max-w-5xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="console-detail-title-block">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1>Harbor Benchmark Evals</h1>
              <StatusPill status="completed" label="Z3 Proved · INV-S23" />
            </div>
            <p>
              Hermetic task evaluation runs persisted as{" "}
              <span className="font-mono">eval_run</span> bonds under ILVM{" "}
              <span className="font-mono">harbor_eval_trial_v1</span> anti-cheat isolation with{" "}
              <span className="font-mono">ATIF-v1.6</span> trajectory inspection.
            </p>
          </div>
          {ctx && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void ctx.resourcesStore.refreshHarborEvals()}
              className="console-pill-btn"
            >
              {busy ? "Refreshing…" : "Refresh Evals"}
            </button>
          )}
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <section className="console-property-group">
            <h2 className="console-property-group-title">Total Trials</h2>
            <div className="font-display text-2xl font-semibold text-fg">{runs.length}</div>
          </section>
          <section className="console-property-group">
            <h2 className="console-property-group-title">Pass Rate (reward &gt;= 1.0)</h2>
            <div className="font-display text-2xl font-semibold text-fg">
              {runs.length > 0 ? `${passed}/${runs.length}` : "—"}
            </div>
          </section>
          <section className="console-property-group">
            <h2 className="console-property-group-title">Mean Reward</h2>
            <div className="font-mono text-2xl font-semibold text-fg">
              {meanReward !== null ? meanReward.toFixed(2) : "—"}
            </div>
          </section>
        </div>

        <div className="console-data-table-wrap">
          <table className="console-data-table">
            <thead className="console-data-head">
              <tr>
                <th className="w-[24%]">Task</th>
                <th className="w-[12%]">Mode</th>
                <th className="w-[14%]">Reward</th>
                <th className="w-[14%]">Trajectory</th>
                <th className="w-[12%]">Elapsed</th>
                <th className="w-[24%] text-right">Session Inspector</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 ? (
                <tr className="console-data-row">
                  <td colSpan={6} className="text-center text-fg-muted">
                    No Harbor <span className="font-mono">eval_run</span> bonds recorded yet. Run{" "}
                    <span className="font-mono">
                      node scripts/run-harbor-real-llm.mjs --task bonds/harbor/fixtures/fix-calc-bug
                    </span>{" "}
                    to publish live benchmark trials.
                  </td>
                </tr>
              ) : (
                runs.map((run) => {
                  const rewardOk = run.reward !== null && run.reward >= 1;
                  const tone =
                    run.status === "failed"
                      ? "errored"
                      : rewardOk
                        ? "completed"
                        : "awaiting";
                  return (
                    <tr key={run.bond_id} className="console-data-row is-interactive">
                      <td className="truncate font-mono text-xs font-medium text-fg">
                        <div>{run.task_id}</div>
                        <div className="text-[10px] text-fg-subtle">{run.bond_id}</div>
                      </td>
                      <td>
                        <Badge label={run.mode} />
                      </td>
                      <td>
                        <StatusPill
                          status={tone}
                          label={run.reward !== null ? `reward=${run.reward.toFixed(2)}` : run.status}
                        />
                      </td>
                      <td className="font-mono text-xs text-fg-muted">
                        {run.trajectory_schema_version ?? "—"}
                      </td>
                      <td className="font-mono text-xs text-fg-muted">
                        {run.elapsed_ms > 0 ? `${Math.round(run.elapsed_ms)}ms` : "—"}
                      </td>
                      <td className="text-right">
                        {run.session_id && ctx ? (
                          <button
                            type="button"
                            onClick={() => ctx.onOpenSession(run.session_id!)}
                            className="console-pill-btn text-xs"
                          >
                            Inspect {run.session_id.slice(0, 14)}…
                          </button>
                        ) : (
                          <span className="font-mono text-[11px] text-fg-subtle">
                            {run.session_id ?? "oracle-only"}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <section className="console-property-group">
          <h2 className="console-property-group-title">Bond Isolation Contract</h2>
          <dl className="console-property-list">
            <div className="console-property-row">
              <dt>Formal Spec</dt>
              <dd className="font-mono text-xs">
                harbor_eval_trial.ilvm (89 states · 9/9 mutants · Z3 PROVED_UNBOUNDED)
              </dd>
            </div>
            <div className="console-property-row">
              <dt>Anti-Cheat</dt>
              <dd className="font-mono text-xs">
                tests/ uploaded strictly AFTER agent settlement or timeout interrupt (INV-S23)
              </dd>
            </div>
            <div className="console-property-row">
              <dt>Persistence</dt>
              <dd className="font-mono text-xs">
                Generic bonds table (kind=eval_run; zero new kernel tables, INV-S5)
              </dd>
            </div>
            <div className="console-property-row">
              <dt>Trajectory</dt>
              <dd className="font-mono text-xs">
                GET /v1/sessions/:id/trajectory?format=atif (ATIF-v1.6)
              </dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
  );
}

export const HarborEvalsBondPluginUi: BondPluginUi = {
  descriptor: HarborEvalsBondPluginDescriptor,
  renderPage: (ctx) => <HarborEvalsPage ctx={ctx} />,
  renderSessionPanel: (sessionId) => (
    <BondSessionCard
      title="Harbor Benchmark Trial"
      status="completed"
      statusLabel="Anti-Cheat Armed"
      summary={`Session ${sessionId} exports ATIF-v1.6 trajectories and enforces INV-S23 post-settlement test upload isolation.`}
      meta="bond:harbor_eval"
    />
  ),
};

import {
  CodeModeBondPluginDescriptor,
  EnvironmentBondPluginDescriptor,
  McpBondPluginDescriptor,
  OpenMatterBondPluginDescriptor,
  makeApiKeyAuthPluginLayer,
} from "@openma/console-engine";
import type { AuthPluginUi, BondPluginUi } from "./types.ts";

export const createApiKeyAuthPluginUi = (apiKey = "oma_dev_local"): AuthPluginUi => ({
  id: "builtin-api-key",
  label: "API Key Auth",
  layer: makeApiKeyAuthPluginLayer({ apiKey, workspaceId: "default" }),
  renderBadge: (onAuthenticate, status) => (
    <div className="flex items-center gap-2 text-xs">
      <span className="rounded bg-zinc-800 px-2 py-1 text-zinc-300">Auth: {status}</span>
      {status !== "Authenticated" && (
        <button
          type="button"
          onClick={onAuthenticate}
          className="rounded bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-500"
        >
          Authenticate (API Key)
        </button>
      )}
    </div>
  ),
});

export const OpenMatterBondPluginUi: BondPluginUi = {
  descriptor: OpenMatterBondPluginDescriptor,
  renderPage: () => (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
      <h2 className="text-sm font-semibold text-zinc-100">OpenMatter Channel Bond</h2>
      <p className="mt-1 text-xs text-zinc-400">
        Pluggable channel bridge (Feishu / Slack / GitHub / GitLab) connected via standard CMA Session API &amp; native custom tools.
      </p>
    </section>
  ),
  renderSessionPanel: (sessionId) => (
    <div className="rounded border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-300">
      <div className="font-medium text-zinc-100">Channel Thread Binding</div>
      <div className="mt-1 text-zinc-400">Session {sessionId} — no external channel thread bound.</div>
    </div>
  ),
};

export const EnvironmentBondPluginUi: BondPluginUi = {
  descriptor: EnvironmentBondPluginDescriptor,
  renderPage: () => (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-4">
      <h2 className="text-sm font-semibold text-zinc-100">Environment Bond (Cloud ≡ Self-Hosted)</h2>
      <p className="mt-1 text-xs text-zinc-400">
        Language-agnostic sandbox &amp; worker registry backed by isomorphic env_instances / env_leases.
      </p>
    </section>
  ),
  renderSessionPanel: (sessionId) => (
    <div className="rounded border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-300">
      <div className="font-medium text-zinc-100">Environment Lease &amp; FUSE</div>
      <div className="mt-1 text-zinc-400">Session {sessionId} — lease isolated inside Environment Bond.</div>
    </div>
  ),
};

export const McpBondPluginUi: BondPluginUi = {
  descriptor: McpBondPluginDescriptor,
  renderPage: () => (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-4 space-y-2">
      <h2 className="text-sm font-semibold text-zinc-100">MCP Bond (EventLog-Decoupled Async Worker)</h2>
      <p className="text-xs text-zinc-400">
        Private 3-table store (thread_mcp_states / mcp_tool_schemas / mcp_leases), 3-attempt transient
        tools/list warmup, Compaction Prompt Cache prefix freeze, zero-cooldown 401/403 fast-fail, and
        strict non-replay on Ambiguous tools/call.
      </p>
    </section>
  ),
  renderSessionPanel: (sessionId) => (
    <div className="rounded border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-300">
      <div className="font-medium text-zinc-100">MCP Discovery &amp; Prefix Freeze</div>
      <div className="mt-1 text-zinc-400">
        Session {sessionId} — frozen schema window active; deferred tools unlocked monotonically via tool_search.
      </div>
    </div>
  ),
};

export const CodeModeBondPluginUi: BondPluginUi = {
  descriptor: CodeModeBondPluginDescriptor,
  renderPage: () => (
    <section className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-4 space-y-2">
      <h2 className="text-sm font-semibold text-zinc-100">Durable Code Mode (Runtime-Agnostic Replay)</h2>
      <p className="text-xs text-zinc-400">
        Deterministic EventLog-memoized multi-step scripts surviving Cold Hibernation (RequiresAction)
        across openma-host, Cloudflare Workers (wasm32), and Vercel Functions with ILVM-verified at-most-once dispatch.
      </p>
    </section>
  ),
  renderSessionPanel: (sessionId) => (
    <div className="rounded border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-300">
      <div className="font-medium text-zinc-100">Durable Code-Mode Replay</div>
      <div className="mt-1 text-zinc-400">
        Session {sessionId} — completed steps replay from EventLog in 0ms; Ambiguous halts fail-closed.
      </div>
    </div>
  ),
};

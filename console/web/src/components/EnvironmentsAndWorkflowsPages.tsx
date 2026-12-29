import {
  type EnvPrepStrategy,
  type EnvironmentBuildRecordView,
  type KernelResourcesState,
  type KernelResourcesStore,
  type ModelRateCardView,
  type SessionRecordView,
  type WorkflowRunRecordView,
  formatPicodollarsUsd,
} from "@openma/console-engine";
import { type FormEvent, useState } from "react";
import { Badge, StatusPill, type StatusTone } from "./Badge.tsx";
import { PlusIcon, RefreshIcon } from "./Icons.tsx";

interface ResourcePageProps {
  readonly state: KernelResourcesState;
  readonly store: KernelResourcesStore;
}

function formatTs(ms?: number | null): string {
  if (!ms) return "—";
  try {
    return new Date(ms).toLocaleString([], {
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch {
    return String(ms);
  }
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseOptionalInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function buildStatusTone(status: string): StatusTone {
  switch (status) {
    case "ready":
      return "completed";
    case "building":
      return "running";
    case "pending":
      return "rescheduling";
    case "gone":
      return "awaiting";
    case "failed":
      return "errored";
    case "archived":
      return "terminated";
    default:
      return "neutral";
  }
}

function workflowStatusTone(status: string): StatusTone {
  switch (status) {
    case "completed":
      return "completed";
    case "running":
      return "running";
    case "queued":
      return "rescheduling";
    case "failed":
      return "errored";
    case "cancelled":
      return "terminated";
    default:
      return "neutral";
  }
}

function layerKindLabel(kind: string): string {
  switch (kind) {
    case "base_image":
      return "L0 · BaseImage";
    case "env_packages":
      return "L1 · EnvPackages";
    case "github_repo_overlay":
      return "L2+ · GitHub Overlay";
    default:
      return kind;
  }
}

function StatusBanners({ state, store }: ResourcePageProps) {
  return (
    <>
      {state.error && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-subtle px-3 py-2 text-xs text-danger">
          <span>{state.error}</span>
          <button
            type="button"
            onClick={() => store.clearNotice()}
            className="cursor-pointer font-medium underline"
          >
            Dismiss
          </button>
        </div>
      )}
      {state.notice && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-brand/30 bg-brand-subtle px-3 py-2 text-xs text-brand">
          <span>{state.notice}</span>
          <button
            type="button"
            onClick={() => store.clearNotice()}
            className="cursor-pointer font-medium underline"
          >
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}

/* ==================== 1. ENVIRONMENTS & ENVIRONMENT BUILDS ==================== */

export function EnvironmentsPage({ state, store }: ResourcePageProps) {
  const [showNewEnv, setShowNewEnv] = useState(false);
  const [envName, setEnvName] = useState("");
  const [envDesc, setEnvDesc] = useState("");
  const [envImage, setEnvImage] = useState("openma-base:latest");
  const [envStrategy, setEnvStrategy] = useState<EnvPrepStrategy>("build_kit_first");
  const [aptPkgs, setAptPkgs] = useState("");
  const [pipPkgs, setPipPkgs] = useState("");
  const [npmPkgs, setNpmPkgs] = useState("");

  const [showNewBuild, setShowNewBuild] = useState(false);
  const [buildEnvId, setBuildEnvId] = useState("");
  const [buildStrategy, setBuildStrategy] = useState<"" | EnvPrepStrategy>("");
  const [sandboxNativeAvailable, setSandboxNativeAvailable] = useState(true);
  const [buildkitAvailable, setBuildkitAvailable] = useState(false);
  const [forceRebuild, setForceRebuild] = useState(false);
  const [repoUrl, setRepoUrl] = useState("");
  const [repoSha, setRepoSha] = useState("");
  const [repoMount, setRepoMount] = useState("repo");
  const [repoPrivate, setRepoPrivate] = useState(true);

  const [selectedBuildId, setSelectedBuildId] = useState("");

  const activeEnvs = state.environments.filter((e) => e.status !== "archived");
  const defaultBuildEnvId = buildEnvId || activeEnvs[0]?.id || state.environments[0]?.id || "";

  const selectedBuild: EnvironmentBuildRecordView | undefined =
    state.environmentBuilds.find((b) => b.id === selectedBuildId) ?? state.environmentBuilds[0];
  const selectedDockerfile = selectedBuild ? state.buildDockerfilesById[selectedBuild.id] : undefined;

  const readyBuildsCount = state.environmentBuilds.filter((b) => b.status === "ready").length;
  const totalCacheHits = state.environmentBuilds.reduce((acc, b) => acc + (b.cache_hits || 0), 0);
  const nativeBuildsCount = state.environmentBuilds.filter((b) => b.backend === "sandbox_native").length;
  const buildkitBuildsCount = state.environmentBuilds.filter((b) => b.backend === "build_kit").length;
  const snapshotBuildsCount = state.environmentBuilds.filter((b) => b.backend === "snapshot").length;

  const handleCreateEnv = async (e: FormEvent) => {
    e.preventDefault();
    if (!envName.trim()) return;
    const created = await store.createEnvironment({
      name: envName.trim(),
      description: envDesc.trim() || undefined,
      prep_strategy: envStrategy,
      config: {
        type: "cloud",
        networking: { type: "unrestricted" },
        packages: {
          apt: parseCsvList(aptPkgs),
          pip: parseCsvList(pipPkgs),
          npm: parseCsvList(npmPkgs),
          cargo: [],
          go: [],
          gem: [],
        },
      },
      _oma: envImage.trim() ? { sandbox_image: envImage.trim() } : undefined,
    });
    if (created) {
      setEnvName("");
      setEnvDesc("");
      setAptPkgs("");
      setPipPkgs("");
      setNpmPkgs("");
      setBuildEnvId(created.id);
      setShowNewEnv(false);
    }
  };

  const handleCreateBuild = async (e: FormEvent) => {
    e.preventDefault();
    if (!defaultBuildEnvId) return;
    const repos =
      repoUrl.trim() && repoSha.trim()
        ? [
            {
              url: repoUrl.trim(),
              resolved_commit_sha: repoSha.trim(),
              mount_path: repoMount.trim() || "repo",
              is_private: repoPrivate,
            },
          ]
        : [];
    const created = await store.createEnvironmentBuild({
      environment_id: defaultBuildEnvId,
      strategy: buildStrategy || undefined,
      sandbox_native_available: sandboxNativeAvailable,
      buildkit_available: buildkitAvailable,
      github_repos: repos,
      force_rebuild: forceRebuild,
    });
    if (created) {
      setSelectedBuildId(created.id);
      setShowNewBuild(false);
    }
  };

  return (
    <div className="console-detail-layout">
      <div className="console-detail-stack max-w-6xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="console-detail-title-block">
            <h1>Environments &amp; BuildKit / Snapshot Layer DAG</h1>
            <p>
              Declarative <span className="font-mono">environment</span> templates (
              <span className="font-mono">env_*</span>) separated from content-addressed Single-Flight{" "}
              <span className="font-mono">environment_build</span> artifacts (
              <span className="font-mono">envb_*</span>, <span className="font-mono">INV-S19</span>{" "}
              secret-scrubbed BuildKit-first with automatic Snapshot fallback).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                void store.refreshEnvironments(true);
                void store.refreshEnvironmentBuilds({ include_archived: true });
              }}
              className="console-pill-btn"
            >
              <RefreshIcon className="size-3.5" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setShowNewEnv((v) => !v)}
              className="console-pill-btn"
            >
              <PlusIcon className="size-3.5" />
              New Environment
            </button>
            <button
              type="button"
              onClick={() => setShowNewBuild((v) => !v)}
              disabled={state.environments.length === 0}
              className="console-pill-btn console-pill-btn--brand"
            >
              <PlusIcon className="size-3.5" />
              Trigger Build
            </button>
          </div>
        </div>

        <StatusBanners state={state} store={store} />

        <div className="console-kpi-row">
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Environments</div>
            <div className="mt-1 font-display text-2xl font-semibold text-fg">
              {activeEnvs.length}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">
              {state.environments.length} total (incl. archived)
            </div>
          </div>
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Ready Builds</div>
            <div className="mt-1 font-display text-2xl font-semibold text-fg">
              {readyBuildsCount}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">
              {state.environmentBuilds.length} builds tracked
            </div>
          </div>
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Single-Flight Cache Hits</div>
            <div className="mt-1 font-display text-2xl font-semibold text-brand">
              {totalCacheHits}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">
              Deduplicated concurrent builds
            </div>
          </div>
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Layer Backends</div>
            <div className="mt-1 font-display text-2xl font-semibold text-fg">
              {nativeBuildsCount} / {buildkitBuildsCount} / {snapshotBuildsCount}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">
              Native / BuildKit / Snapshot
            </div>
          </div>
        </div>

        {showNewEnv && (
          <form onSubmit={(e) => void handleCreateEnv(e)} className="console-property-group space-y-3">
            <h2 className="console-property-group-title">Create Declarative Environment (env_*)</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Environment Name</span>
                <input
                  type="text"
                  required
                  value={envName}
                  onChange={(e) => setEnvName(e.target.value)}
                  placeholder="Rust + Python CI Sandbox"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Base Image</span>
                <input
                  type="text"
                  value={envImage}
                  onChange={(e) => setEnvImage(e.target.value)}
                  placeholder="openma-base:latest"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Preparation Strategy</span>
                <select
                  value={envStrategy}
                  onChange={(e) => setEnvStrategy(e.target.value as EnvPrepStrategy)}
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                >
                  <option value="sandbox_native_first">
                    sandbox_native_first (Native Baker -&gt; BuildKit -&gt; Snapshot)
                  </option>
                  <option value="build_kit_first">
                    build_kit_first (BuildKit OCI -&gt; Native -&gt; Snapshot)
                  </option>
                  <option value="snapshot_first">snapshot_first (Runtime Snapshot Cache)</option>
                  <option value="direct_live_setup">direct_live_setup (No Layer Cache)</option>
                </select>
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-4">
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Description</span>
                <input
                  type="text"
                  value={envDesc}
                  onChange={(e) => setEnvDesc(e.target.value)}
                  placeholder="Optional description"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>apt packages (csv)</span>
                <input
                  type="text"
                  value={aptPkgs}
                  onChange={(e) => setAptPkgs(e.target.value)}
                  placeholder="ripgrep, jq"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>pip packages (csv)</span>
                <input
                  type="text"
                  value={pipPkgs}
                  onChange={(e) => setPipPkgs(e.target.value)}
                  placeholder="pytest, ruff"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>npm packages (csv)</span>
                <input
                  type="text"
                  value={npmPkgs}
                  onChange={(e) => setNpmPkgs(e.target.value)}
                  placeholder="typescript, vitest"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowNewEnv(false)} className="console-pill-btn">
                Cancel
              </button>
              <button type="submit" disabled={state.busy} className="console-pill-btn console-pill-btn--brand">
                Create Environment
              </button>
            </div>
          </form>
        )}

        {showNewBuild && (
          <form onSubmit={(e) => void handleCreateBuild(e)} className="console-property-group space-y-3">
            <h2 className="console-property-group-title">
              Trigger / Reuse Single-Flight Environment Build (envb_*)
            </h2>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Environment Template</span>
                <select
                  required
                  value={defaultBuildEnvId}
                  onChange={(e) => setBuildEnvId(e.target.value)}
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                >
                  {activeEnvs.map((env) => (
                    <option key={env.id} value={env.id}>
                      {env.name} ({env.id})
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Strategy Override</span>
                <select
                  value={buildStrategy}
                  onChange={(e) => setBuildStrategy(e.target.value as "" | EnvPrepStrategy)}
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                >
                  <option value="">(inherit from environment)</option>
                  <option value="sandbox_native_first">sandbox_native_first</option>
                  <option value="build_kit_first">build_kit_first</option>
                  <option value="snapshot_first">snapshot_first</option>
                  <option value="direct_live_setup">direct_live_setup</option>
                </select>
              </label>
              <div className="flex flex-wrap items-end gap-3 pb-1 text-xs text-fg-muted">
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={sandboxNativeAvailable}
                    onChange={(e) => setSandboxNativeAvailable(e.target.checked)}
                  />
                  <span>Sandbox native bake</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={buildkitAvailable}
                    onChange={(e) => setBuildkitAvailable(e.target.checked)}
                  />
                  <span>BuildKit + OCI</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={forceRebuild}
                    onChange={(e) => setForceRebuild(e.target.checked)}
                  />
                  <span>Force</span>
                </label>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-4">
              <label className="space-y-1 text-xs text-fg-muted sm:col-span-2">
                <span>Optional GitHub Repo Overlay URL (creds stripped per INV-S19)</span>
                <input
                  type="text"
                  value={repoUrl}
                  onChange={(e) => setRepoUrl(e.target.value)}
                  placeholder="https://github.com/openma-ai/open-managed-agents"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Commit SHA (7-40 hex)</span>
                <input
                  type="text"
                  value={repoSha}
                  onChange={(e) => setRepoSha(e.target.value)}
                  placeholder="0123456789abcdef..."
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Mount Path</span>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={repoMount}
                    onChange={(e) => setRepoMount(e.target.value)}
                    placeholder="repo"
                    className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                  />
                  <label className="inline-flex shrink-0 cursor-pointer items-center gap-1 text-[11px]">
                    <input
                      type="checkbox"
                      checked={repoPrivate}
                      onChange={(e) => setRepoPrivate(e.target.checked)}
                    />
                    <span>Priv</span>
                  </label>
                </div>
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowNewBuild(false)} className="console-pill-btn">
                Cancel
              </button>
              <button type="submit" disabled={state.busy} className="console-pill-btn console-pill-btn--brand">
                Plan &amp; Dedup Build
              </button>
            </div>
          </form>
        )}

        {/* Section A: Declarative Environment Templates */}
        <section className="space-y-2">
          <div className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">
            1. Declarative Environments (env_*)
          </div>
          <div className="console-data-table-wrap">
            <table className="console-data-table">
              <thead className="console-data-head">
                <tr>
                  <th>Name / ID</th>
                  <th>Prep Strategy</th>
                  <th>Image / Packages</th>
                  <th>Status</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {state.environments.length === 0 ? (
                  <tr className="console-data-row">
                    <td colSpan={5} className="text-center text-fg-muted">
                      No environments yet. Click New Environment to define a BuildKit/Snapshot template.
                    </td>
                  </tr>
                ) : (
                  state.environments.map((env) => {
                    const pkgs = env.config?.packages;
                    const pkgCount =
                      (pkgs?.apt?.length ?? 0) +
                      (pkgs?.pip?.length ?? 0) +
                      (pkgs?.npm?.length ?? 0) +
                      (pkgs?.cargo?.length ?? 0) +
                      (pkgs?.go?.length ?? 0) +
                      (pkgs?.gem?.length ?? 0);
                    return (
                      <tr key={env.id} className="console-data-row">
                        <td>
                          <div className="font-medium text-fg">{env.name}</div>
                          <div className="font-mono text-[11px] text-fg-subtle">{env.id}</div>
                        </td>
                        <td>
                          <Badge label={env.prep_strategy} />
                        </td>
                        <td className="font-mono text-xs text-fg-muted">
                          <div>{env._oma?.sandbox_image ?? "openma-base:latest"}</div>
                          <div className="text-[11px] text-fg-subtle">{pkgCount} package(s)</div>
                        </td>
                        <td>
                          <StatusPill
                            status={env.status === "archived" ? "terminated" : "completed"}
                            label={env.status}
                          />
                        </td>
                        <td className="text-right">
                          <div className="inline-flex items-center gap-1.5">
                            {env.status !== "archived" && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setBuildEnvId(env.id);
                                    setShowNewBuild(true);
                                  }}
                                  className="console-pill-btn"
                                >
                                  Build
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void store.archiveEnvironment(env.id)}
                                  className="console-pill-btn"
                                >
                                  Archive
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              onClick={() => void store.deleteEnvironment(env.id)}
                              className="console-pill-btn text-danger"
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Section B: Single-Flight Environment Builds */}
        <section className="space-y-2">
          <div className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">
            2. Single-Flight Environment Builds (envb_*)
          </div>
          <div className="console-data-table-wrap">
            <table className="console-data-table">
              <thead className="console-data-head">
                <tr>
                  <th>Build / Env</th>
                  <th>Status &amp; Backend</th>
                  <th>Single-Flight &amp; Security</th>
                  <th>Layers / Parent</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {state.environmentBuilds.length === 0 ? (
                  <tr className="console-data-row">
                    <td colSpan={5} className="text-center text-fg-muted">
                      No builds yet. Trigger a build to materialize layers via BuildKit or Snapshot.
                    </td>
                  </tr>
                ) : (
                  state.environmentBuilds.map((b) => (
                    <tr
                      key={b.id}
                      onClick={() => setSelectedBuildId(b.id)}
                      className={`console-data-row cursor-pointer ${
                        selectedBuild?.id === b.id ? "bg-brand-subtle/35" : ""
                      }`}
                    >
                      <td>
                        <div className="font-mono text-xs font-semibold text-fg">{b.id}</div>
                        <div className="font-mono text-[11px] text-fg-subtle">
                          {b.environment_id} · top={b.top_layer_key.slice(0, 12)}…
                        </div>
                      </td>
                      <td>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <StatusPill status={buildStatusTone(b.status)} label={b.status} />
                          <Badge label={b.backend} />
                        </div>
                      </td>
                      <td>
                        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                          <Badge label={`hits:${b.cache_hits}`} />
                          {b.single_flight_deduped && (
                            <span className="rounded bg-brand-subtle px-1.5 py-0.5 font-semibold text-brand">
                              SF-DEDUP
                            </span>
                          )}
                          {b.secrets_scrubbed && (
                            <span className="rounded bg-success-subtle px-1.5 py-0.5 text-success">
                              SCRUBBED
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="font-mono text-xs text-fg-muted">
                        <div>{b.layers.length} layer(s)</div>
                        <div className="text-[11px] text-fg-subtle">
                          {b.parent_build_id ? `parent=${b.parent_build_id}` : "root build"}
                        </div>
                      </td>
                      <td className="text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex flex-wrap justify-end gap-1">
                          {(b.status === "pending" ||
                            b.status === "building" ||
                            b.status === "failed" ||
                            b.status === "gone") && (
                            <button
                              type="button"
                              disabled={state.busy}
                              onClick={() => void store.materializeEnvironmentBuild(b.id)}
                              className="console-pill-btn console-pill-btn--brand"
                            >
                              Materialize
                            </button>
                          )}
                          {b.status === "ready" && (
                            <button
                              type="button"
                              disabled={state.busy}
                              onClick={() => void store.invalidateEnvironmentBuild(b.id)}
                              className="console-pill-btn"
                            >
                              Invalidate
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={state.busy}
                            onClick={() => {
                              setSelectedBuildId(b.id);
                              void store.loadBuildDockerfile(b.id);
                            }}
                            className="console-pill-btn"
                          >
                            Dockerfile
                          </button>
                          <button
                            type="button"
                            disabled={state.busy}
                            onClick={() => void store.deleteEnvironmentBuild(b.id)}
                            className="console-pill-btn text-danger"
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Section C: Content-Addressed Layer DAG + Dockerfile Viewer */}
        {selectedBuild && (
          <section className="console-property-group space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="console-property-group-title">
                Layer DAG · <span className="font-mono">{selectedBuild.id}</span> (
                {selectedBuild.strategy} -&gt; {selectedBuild.backend})
              </h3>
              <div className="flex items-center gap-2">
                {selectedBuild.artifact_ref && (
                  <Badge label={selectedBuild.artifact_ref} title="Materialized artifact reference" />
                )}
                <button
                  type="button"
                  onClick={() => void store.loadBuildDockerfile(selectedBuild.id)}
                  className="console-pill-btn"
                >
                  Load Dockerfile
                </button>
              </div>
            </div>

            {selectedBuild.error_message && (
              <div className="rounded-lg border border-danger/30 bg-danger-subtle px-3 py-2 font-mono text-xs text-danger">
                Build error: {selectedBuild.error_message}
              </div>
            )}

            <div className="flex flex-col gap-2">
              {selectedBuild.layers.length === 0 ? (
                <div className="text-xs text-fg-muted">No layer nodes attached to this build.</div>
              ) : (
                selectedBuild.layers.map((layer, idx) => (
                  <div
                    key={layer.layer_key}
                    className="rounded-lg border border-border/80 bg-bg p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded bg-brand-subtle px-2 py-0.5 font-mono text-[11px] font-semibold text-brand">
                          #{idx} {layerKindLabel(layer.kind)}
                        </span>
                        <span
                          className="font-mono text-xs text-fg"
                          title={`Full SHA-256 layer_key: ${layer.layer_key}`}
                        >
                          key={layer.layer_key.slice(0, 20)}…
                        </span>
                        {layer.parent_layer_key && (
                          <span className="font-mono text-[11px] text-fg-subtle">
                            &larr; parent={layer.parent_layer_key.slice(0, 12)}…
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 font-mono text-[11px]">
                        {layer.workspace_scope && (
                          <Badge label={`scope:${layer.workspace_scope}`} />
                        )}
                        {layer.requires_secret_scrub && (
                          <span className="rounded bg-warning-subtle px-1.5 py-0.5 text-warning">
                            INV-S19 secret-scrub
                          </span>
                        )}
                      </div>
                    </div>
                    <pre className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap rounded bg-bg-surface p-2 font-mono text-[11px] text-fg-muted">
                      {JSON.stringify(layer.descriptor, null, 2)}
                    </pre>
                  </div>
                ))
              )}
            </div>

            {selectedDockerfile !== undefined && (
              <div className="space-y-1.5 pt-1">
                <div className="text-xs font-medium text-fg-muted">
                  Deterministic BuildKit Multi-Stage Dockerfile (
                  <span className="font-mono">GET /v1/environment_builds/{selectedBuild.id}/dockerfile</span>)
                </div>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-border/70 bg-bg p-3 font-mono text-xs text-fg">
                  {selectedDockerfile}
                </pre>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

/* ==================== 2. OFFICIAL CMA WORKFLOW RUNS ==================== */

interface WorkflowRunsPageProps extends ResourcePageProps {
  readonly sessions: ReadonlyArray<SessionRecordView>;
}

export function WorkflowRunsPage({ state, store, sessions }: WorkflowRunsPageProps) {
  const [showCreate, setShowCreate] = useState(false);
  const [workflowId, setWorkflowId] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [threadId, setThreadId] = useState("main");
  const [inputJson, setInputJson] = useState('{"task":"verify"}');
  const [startImmediately, setStartImmediately] = useState(true);

  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState("");
  const [completeOutputJson, setCompleteOutputJson] = useState('{"ok":true}');

  const filteredRuns = state.workflowRuns.filter((r) => {
    if (statusFilter !== "all" && r.status !== statusFilter) return false;
    if (unreadOnly && !r.result_unread) return false;
    return true;
  });

  const selectedRun: WorkflowRunRecordView | undefined =
    filteredRuns.find((r) => r.id === selectedRunId) ?? filteredRuns[0];

  const activeCount = state.workflowRuns.filter(
    (r) => r.status === "queued" || r.status === "running",
  ).length;
  const unreadCount = state.workflowRuns.filter((r) => r.result_unread).length;
  const totalWakes = state.workflowRuns.reduce((acc, r) => acc + (r.wakes_emitted || 0), 0);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!workflowId.trim()) return;
    let parsedInput: unknown = {};
    if (inputJson.trim()) {
      try {
        parsedInput = JSON.parse(inputJson);
      } catch {
        parsedInput = { raw: inputJson };
      }
    }
    const created = await store.createWorkflowRun({
      workflow_id: workflowId.trim(),
      session_id: sessionId.trim() || undefined,
      thread_id: sessionId.trim() ? threadId.trim() || "main" : undefined,
      input: parsedInput,
      start_immediately: startImmediately,
    });
    if (created) {
      setWorkflowId("");
      setSelectedRunId(created.id);
      setShowCreate(false);
    }
  };

  const handleComplete = async (runId: string) => {
    let parsedOut: unknown = { ok: true };
    if (completeOutputJson.trim()) {
      try {
        parsedOut = JSON.parse(completeOutputJson);
      } catch {
        parsedOut = { text: completeOutputJson };
      }
    }
    await store.completeWorkflowRun(runId, { status: "completed", output: parsedOut });
  };

  return (
    <div className="console-detail-layout">
      <div className="console-detail-stack max-w-6xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="console-detail-title-block">
            <h1>CMA Workflow Runs</h1>
            <p>
              Z3-proved asynchronous workflow runs (<span className="font-mono">INV-S20</span>,{" "}
              <span className="font-mono">INV-L18</span>). Settling a session-bound run injects an
              exact-once idempotent <span className="font-mono">user.workflow_run_result</span> wake
              event into the parent session thread.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void store.refreshWorkflowRuns()}
              className="console-pill-btn"
            >
              <RefreshIcon className="size-3.5" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setShowCreate((v) => !v)}
              className="console-pill-btn console-pill-btn--brand"
            >
              <PlusIcon className="size-3.5" />
              New Workflow Run
            </button>
          </div>
        </div>

        <StatusBanners state={state} store={store} />

        <div className="console-kpi-row">
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Total Runs</div>
            <div className="mt-1 font-display text-2xl font-semibold text-fg">
              {state.workflowRuns.length}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">wfr_* registry</div>
          </div>
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Active (Queued / Running)</div>
            <div className="mt-1 font-display text-2xl font-semibold text-fg">{activeCount}</div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">Non-terminal</div>
          </div>
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Unread Results</div>
            <div className="mt-1 font-display text-2xl font-semibold text-warning">
              {unreadCount}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">Awaiting ack / delivery</div>
          </div>
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Session Wakes Emitted</div>
            <div className="mt-1 font-display text-2xl font-semibold text-brand">{totalWakes}</div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">Exact-once auto-wake</div>
          </div>
        </div>

        {showCreate && (
          <form onSubmit={(e) => void handleCreate(e)} className="console-property-group space-y-3">
            <h2 className="console-property-group-title">Start CMA Workflow Run</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Workflow ID</span>
                <input
                  type="text"
                  required
                  value={workflowId}
                  onChange={(e) => setWorkflowId(e.target.value)}
                  placeholder="wf_nightly_eval"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Bind Session (optional, enables auto-wake)</span>
                <select
                  value={sessionId}
                  onChange={(e) => setSessionId(e.target.value)}
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                >
                  <option value="">(detached — no session wake)</option>
                  {sessions.map((s) => (
                    <option key={s.session_id} value={s.session_id}>
                      {s.session_id} ({s.agent_id})
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Target Thread</span>
                <input
                  type="text"
                  disabled={!sessionId}
                  value={threadId}
                  onChange={(e) => setThreadId(e.target.value)}
                  placeholder="main"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg disabled:opacity-50"
                />
              </label>
            </div>
            <label className="block space-y-1 text-xs text-fg-muted">
              <span>Input JSON</span>
              <textarea
                rows={3}
                value={inputJson}
                onChange={(e) => setInputJson(e.target.value)}
                className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
              />
            </label>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-muted">
                <input
                  type="checkbox"
                  checked={startImmediately}
                  onChange={(e) => setStartImmediately(e.target.checked)}
                />
                <span>Start immediately (queued -&gt; running)</span>
              </label>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setShowCreate(false)} className="console-pill-btn">
                  Cancel
                </button>
                <button type="submit" disabled={state.busy} className="console-pill-btn console-pill-btn--brand">
                  Create Run
                </button>
              </div>
            </div>
          </form>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
            >
              <option value="all">Status: all ({state.workflowRuns.length})</option>
              <option value="queued">queued</option>
              <option value="running">running</option>
              <option value="completed">completed</option>
              <option value="failed">failed</option>
              <option value="cancelled">cancelled</option>
            </select>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-fg-muted">
              <input
                type="checkbox"
                checked={unreadOnly}
                onChange={(e) => setUnreadOnly(e.target.checked)}
              />
              <span>Unread results only</span>
            </label>
          </div>
          <div className="font-mono text-[11px] text-fg-subtle">
            Showing {filteredRuns.length} of {state.workflowRuns.length} run(s)
          </div>
        </div>

        <div className="console-data-table-wrap">
          <table className="console-data-table">
            <thead className="console-data-head">
              <tr>
                <th>Run / Workflow</th>
                <th>Session Binding</th>
                <th>Status</th>
                <th>Delivery &amp; Auto-Wake</th>
                <th className="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredRuns.length === 0 ? (
                <tr className="console-data-row">
                  <td colSpan={5} className="text-center text-fg-muted">
                    No workflow runs match the current filter.
                  </td>
                </tr>
              ) : (
                filteredRuns.map((run) => {
                  const isTerminal =
                    run.status === "completed" ||
                    run.status === "failed" ||
                    run.status === "cancelled";
                  return (
                    <tr
                      key={run.id}
                      onClick={() => setSelectedRunId(run.id)}
                      className={`console-data-row cursor-pointer ${
                        selectedRun?.id === run.id ? "bg-brand-subtle/35" : ""
                      }`}
                    >
                      <td>
                        <div className="font-mono text-xs font-semibold text-fg">
                          {run.workflow_id}
                        </div>
                        <div className="font-mono text-[11px] text-fg-subtle">
                          {run.id} · {formatTs(run.created_at_ms)}
                        </div>
                      </td>
                      <td className="font-mono text-xs text-fg-muted">
                        {run.session_id ? `${run.session_id}#${run.thread_id ?? "main"}` : "detached"}
                      </td>
                      <td>
                        <StatusPill status={workflowStatusTone(run.status)} label={run.status} />
                      </td>
                      <td>
                        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                          {run.result_unread && (
                            <span className="rounded bg-warning-subtle px-1.5 py-0.5 font-semibold text-warning">
                              UNREAD
                            </span>
                          )}
                          {run.wakes_emitted > 0 && (
                            <span className="rounded bg-brand-subtle px-1.5 py-0.5 text-brand">
                              woke:{run.wakes_emitted}
                            </span>
                          )}
                          {run.wake_event_id && (
                            <span className="text-fg-subtle" title={run.wake_event_id}>
                              {run.wake_event_id.slice(0, 14)}…
                            </span>
                          )}
                          {!run.result_unread && run.wakes_emitted === 0 && (
                            <span className="text-fg-subtle">
                              {isTerminal ? "delivered" : "pending"}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex flex-wrap justify-end gap-1">
                          {!isTerminal && (
                            <>
                              <button
                                type="button"
                                disabled={state.busy}
                                onClick={() => void handleComplete(run.id)}
                                className="console-pill-btn console-pill-btn--brand"
                              >
                                Complete
                              </button>
                              <button
                                type="button"
                                disabled={state.busy}
                                onClick={() =>
                                  void store.completeWorkflowRun(run.id, {
                                    status: "failed",
                                    error: "marked_failed_from_console",
                                  })
                                }
                                className="console-pill-btn"
                              >
                                Fail
                              </button>
                              <button
                                type="button"
                                disabled={state.busy}
                                onClick={() => void store.cancelWorkflowRun(run.id)}
                                className="console-pill-btn"
                              >
                                Cancel
                              </button>
                            </>
                          )}
                          {run.result_unread && (
                            <button
                              type="button"
                              disabled={state.busy}
                              onClick={() => void store.ackWorkflowRun(run.id)}
                              className="console-pill-btn"
                            >
                              Ack
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={state.busy}
                            onClick={() => void store.deleteWorkflowRun(run.id)}
                            className="console-pill-btn text-danger"
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {selectedRun && (
          <section className="console-property-group space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="console-property-group-title">
                Run Inspector · <span className="font-mono">{selectedRun.id}</span>
              </h3>
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                <Badge label={`dedupe:wfr_result:${selectedRun.id}`} />
                {selectedRun.wake_event_id && <Badge label={`wake:${selectedRun.wake_event_id}`} />}
              </div>
            </div>
            {(selectedRun.status === "queued" || selectedRun.status === "running") && (
              <div className="flex flex-wrap items-end gap-2">
                <label className="min-w-[240px] flex-1 space-y-1 text-xs text-fg-muted">
                  <span>Completion Output JSON (used by Complete button)</span>
                  <input
                    type="text"
                    value={completeOutputJson}
                    onChange={(e) => setCompleteOutputJson(e.target.value)}
                    className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                  />
                </label>
                <button
                  type="button"
                  disabled={state.busy}
                  onClick={() => void handleComplete(selectedRun.id)}
                  className="console-pill-btn console-pill-btn--brand"
                >
                  Complete &amp; Auto-Wake
                </button>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <div className="mb-1 text-xs font-medium text-fg-muted">Input</div>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-bg p-2.5 font-mono text-[11px] text-fg">
                  {JSON.stringify(selectedRun.input ?? {}, null, 2)}
                </pre>
              </div>
              <div>
                <div className="mb-1 text-xs font-medium text-fg-muted">
                  {selectedRun.error ? "Error" : "Output"}
                </div>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-bg p-2.5 font-mono text-[11px] text-fg">
                  {selectedRun.error
                    ? selectedRun.error
                    : JSON.stringify(selectedRun.output ?? null, null, 2)}
                </pre>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

/* ============ 3. WHITE-BOX PRICING & WORKSPACE QUOTA GOVERNANCE ============ */

export function GovernanceSection({ state, store }: ResourcePageProps) {
  const quota = state.quota;
  const pricing = state.pricing;

  const [maxCostInput, setMaxCostInput] = useState(
    quota?.policy.max_cost_picodollars != null ? String(quota.policy.max_cost_picodollars) : "",
  );
  const [maxTokensInput, setMaxTokensInput] = useState(
    quota?.policy.max_total_tokens != null ? String(quota.policy.max_total_tokens) : "",
  );
  const [maxSessionsInput, setMaxSessionsInput] = useState(
    quota?.policy.max_active_sessions != null ? String(quota.policy.max_active_sessions) : "",
  );
  const [warnBpsInput, setWarnBpsInput] = useState(
    quota?.policy.soft_warning_ratio_bps != null ? String(quota.policy.soft_warning_ratio_bps) : "",
  );

  const [rateKey, setRateKey] = useState("anthropic:claude-sonnet-4-6");
  const [rateInput, setRateInput] = useState("3000000");
  const [rateOutput, setRateOutput] = useState("15000000");
  const [rateCacheRead, setRateCacheRead] = useState("300000");
  const [rateCacheCreate, setRateCacheCreate] = useState("3750000");

  const parsedCostLimit = parseOptionalInt(maxCostInput);

  const handleSaveQuota = async (e: FormEvent) => {
    e.preventDefault();
    await store.saveWorkspaceQuota({
      max_cost_picodollars: parseOptionalInt(maxCostInput),
      max_total_tokens: parseOptionalInt(maxTokensInput),
      max_active_sessions: parseOptionalInt(maxSessionsInput),
      soft_warning_ratio_bps: parseOptionalInt(warnBpsInput),
    });
  };

  const handleResetQuota = async () => {
    setMaxCostInput("");
    setMaxTokensInput("");
    setMaxSessionsInput("");
    setWarnBpsInput("");
    await store.saveWorkspaceQuota({
      max_cost_picodollars: null,
      max_total_tokens: null,
      max_active_sessions: null,
      soft_warning_ratio_bps: null,
    });
  };

  const handleUpsertRate = async (e: FormEvent) => {
    e.preventDefault();
    const cleanedKey = rateKey.trim().toLowerCase();
    if (!cleanedKey) return;
    const nextCard: ModelRateCardView = {
      input_per_token: parseOptionalInt(rateInput) ?? 0,
      output_per_token: parseOptionalInt(rateOutput) ?? 0,
      cache_read_per_token: parseOptionalInt(rateCacheRead) ?? 0,
      cache_creation_per_token: parseOptionalInt(rateCacheCreate) ?? 0,
    };
    const nextOverrides: Record<string, ModelRateCardView> = {
      ...(pricing?.overrides ?? {}),
      [cleanedKey]: nextCard,
    };
    await store.saveWhiteBoxPricing(nextOverrides);
  };

  const handleRemoveRate = async (key: string) => {
    const nextOverrides: Record<string, ModelRateCardView> = { ...(pricing?.overrides ?? {}) };
    delete nextOverrides[key];
    await store.saveWhiteBoxPricing(nextOverrides);
  };

  const admission = quota?.admission;
  const overridesEntries = Object.entries(pricing?.overrides ?? {});
  const defaultsEntries = Object.entries(pricing?.defaults ?? {});

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-display text-sm font-semibold text-fg">
            Governance · Workspace Quota &amp; White-Box Pricing
          </h2>
          <p className="text-xs text-fg-muted">
            OSS fixed-point picodollar guardrails (<span className="font-mono">402 budget_reached</span>
            , never blocking <span className="font-mono">user.interrupt</span>) + transparent per-token
            rate overrides.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void store.refreshGovernance()}
          className="console-pill-btn"
        >
          <RefreshIcon className="size-3.5" />
          Sync Governance
        </button>
      </div>

      {admission && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
            admission.decision === "deny"
              ? "border-danger/35 bg-danger-subtle text-danger"
              : admission.warning
                ? "border-warning/35 bg-warning-subtle text-warning"
                : "border-success/35 bg-success-subtle text-success"
          }`}
        >
          <div className="flex flex-wrap items-center gap-2 font-mono">
            <span className="font-semibold uppercase">
              Admission: {admission.decision === "deny" ? `DENY (${admission.code})` : "ALLOW"}
            </span>
            <span>
              {admission.decision === "deny"
                ? admission.reason
                : admission.warning
                  ? admission.warning
                  : admission.remaining_cost_picodollars != null
                    ? `remaining=${formatPicodollarsUsd(admission.remaining_cost_picodollars)}`
                    : "unlimited workspace quota"}
            </span>
          </div>
          {quota && (
            <span className="font-mono text-[11px]">
              spent={formatPicodollarsUsd(quota.usage.spent_cost_picodollars)} · tokens=
              {quota.usage.total_tokens.toLocaleString()} · active_sessions=
              {quota.usage.active_sessions}
            </span>
          )}
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        {/* Quota Policy Editor */}
        <form
          onSubmit={(e) => void handleSaveQuota(e)}
          className="console-property-group space-y-3 lg:col-span-5"
        >
          <div className="flex items-center justify-between">
            <h3 className="console-property-group-title">Workspace Quota Policy</h3>
            <button
              type="button"
              onClick={() => {
                setMaxCostInput(
                  quota?.policy.max_cost_picodollars != null
                    ? String(quota.policy.max_cost_picodollars)
                    : "",
                );
                setMaxTokensInput(
                  quota?.policy.max_total_tokens != null ? String(quota.policy.max_total_tokens) : "",
                );
                setMaxSessionsInput(
                  quota?.policy.max_active_sessions != null
                    ? String(quota.policy.max_active_sessions)
                    : "",
                );
                setWarnBpsInput(
                  quota?.policy.soft_warning_ratio_bps != null
                    ? String(quota.policy.soft_warning_ratio_bps)
                    : "",
                );
              }}
              className="cursor-pointer text-[11px] text-fg-subtle underline hover:text-fg"
            >
              Load current
            </button>
          </div>
          {quota && (
            <div className="rounded bg-bg px-2 py-1 font-mono text-[11px] text-fg-muted">
              active: cost=
              {quota.policy.max_cost_picodollars != null
                ? formatPicodollarsUsd(quota.policy.max_cost_picodollars)
                : "∞"}{" "}
              · tokens=
              {quota.policy.max_total_tokens != null
                ? quota.policy.max_total_tokens.toLocaleString()
                : "∞"}{" "}
              · sessions=
              {quota.policy.max_active_sessions != null ? quota.policy.max_active_sessions : "∞"}
            </div>
          )}
          <label className="block space-y-1 text-xs text-fg-muted">
            <span>
              Max Cost (picodollars){" "}
              {parsedCostLimit != null && (
                <span className="font-mono text-brand">
                  = {formatPicodollarsUsd(parsedCostLimit)}
                </span>
              )}
            </span>
            <input
              type="text"
              value={maxCostInput}
              onChange={(e) => setMaxCostInput(e.target.value)}
              placeholder="e.g. 5000000000000 ($5.00)"
              className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
            />
          </label>
          <div className="grid gap-2.5 sm:grid-cols-2">
            <label className="space-y-1 text-xs text-fg-muted">
              <span>Max Total Tokens</span>
              <input
                type="text"
                value={maxTokensInput}
                onChange={(e) => setMaxTokensInput(e.target.value)}
                placeholder="unlimited"
                className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
              />
            </label>
            <label className="space-y-1 text-xs text-fg-muted">
              <span>Max Active Sessions</span>
              <input
                type="text"
                value={maxSessionsInput}
                onChange={(e) => setMaxSessionsInput(e.target.value)}
                placeholder="unlimited"
                className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
              />
            </label>
          </div>
          <label className="block space-y-1 text-xs text-fg-muted">
            <span>Soft Warning Ratio (bps, 8000 = 80%)</span>
            <input
              type="text"
              value={warnBpsInput}
              onChange={(e) => setWarnBpsInput(e.target.value)}
              placeholder="8000"
              className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={state.busy}
              onClick={() => void handleResetQuota()}
              className="console-pill-btn"
            >
              Unlimited
            </button>
            <button
              type="submit"
              disabled={state.busy}
              className="console-pill-btn console-pill-btn--brand"
            >
              Save Quota
            </button>
          </div>
        </form>

        {/* White-Box Pricing Table */}
        <div className="console-property-group space-y-3 lg:col-span-7">
          <h3 className="console-property-group-title">
            White-Box Pricing Overrides (picodollars / token)
          </h3>
          <form onSubmit={(e) => void handleUpsertRate(e)} className="space-y-2.5">
            <div className="grid gap-2 sm:grid-cols-5">
              <label className="space-y-1 text-[11px] text-fg-muted sm:col-span-2">
                <span>Key (provider:model)</span>
                <input
                  type="text"
                  required
                  value={rateKey}
                  onChange={(e) => setRateKey(e.target.value)}
                  className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-[11px] text-fg-muted">
                <span>Input pUSD/tok</span>
                <input
                  type="text"
                  value={rateInput}
                  onChange={(e) => setRateInput(e.target.value)}
                  className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-[11px] text-fg-muted">
                <span>Output pUSD/tok</span>
                <input
                  type="text"
                  value={rateOutput}
                  onChange={(e) => setRateOutput(e.target.value)}
                  className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
                />
              </label>
              <div className="flex items-end">
                <button
                  type="submit"
                  disabled={state.busy}
                  className="console-pill-btn console-pill-btn--brand w-full justify-center"
                >
                  Save Rate
                </button>
              </div>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="space-y-1 text-[11px] text-fg-muted">
                <span>Cache Read pUSD/tok</span>
                <input
                  type="text"
                  value={rateCacheRead}
                  onChange={(e) => setRateCacheRead(e.target.value)}
                  className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-[11px] text-fg-muted">
                <span>Cache Creation pUSD/tok</span>
                <input
                  type="text"
                  value={rateCacheCreate}
                  onChange={(e) => setRateCacheCreate(e.target.value)}
                  className="w-full rounded-md border border-border bg-bg px-2 py-1 font-mono text-xs text-fg"
                />
              </label>
            </div>
          </form>

          <div className="console-data-table-wrap">
            <table className="console-data-table">
              <thead className="console-data-head">
                <tr>
                  <th>Model Key</th>
                  <th className="text-right">In / Out</th>
                  <th className="text-right">Source</th>
                  <th className="text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {overridesEntries.map(([k, card]) => (
                  <tr key={`ovr-${k}`} className="console-data-row">
                    <td className="font-mono text-xs font-medium text-fg">{k}</td>
                    <td className="text-right font-mono text-xs text-brand">
                      {card.input_per_token.toLocaleString()} / {card.output_per_token.toLocaleString()}
                    </td>
                    <td className="text-right font-mono text-[11px] text-brand">override</td>
                    <td className="text-right">
                      <button
                        type="button"
                        onClick={() => void handleRemoveRate(k)}
                        className="console-pill-btn text-danger"
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
                {defaultsEntries.map(([k, card]) => (
                  <tr key={`def-${k}`} className="console-data-row">
                    <td className="font-mono text-xs text-fg-muted">{k}</td>
                    <td className="text-right font-mono text-xs text-fg-muted">
                      {card.input_per_token.toLocaleString()} / {card.output_per_token.toLocaleString()}
                    </td>
                    <td className="text-right font-mono text-[11px] text-fg-subtle">default</td>
                    <td className="text-right">
                      <button
                        type="button"
                        onClick={() => {
                          setRateKey(k);
                          setRateInput(String(card.input_per_token));
                          setRateOutput(String(card.output_per_token));
                          setRateCacheRead(String(card.cache_read_per_token));
                          setRateCacheCreate(String(card.cache_creation_per_token));
                        }}
                        className="console-pill-btn"
                      >
                        Edit
                      </button>
                    </td>
                  </tr>
                ))}
                {overridesEntries.length === 0 && defaultsEntries.length === 0 && (
                  <tr className="console-data-row">
                    <td colSpan={4} className="text-center text-fg-muted">
                      Click Sync Governance to inspect built-in model rate cards.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

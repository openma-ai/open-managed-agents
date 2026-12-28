import {
  type KernelResourcesState,
  type KernelResourcesStore,
  formatPicodollarsUsd,
} from "@openma/console-engine";
import { type ChangeEvent, type FormEvent, useState } from "react";
import { PlusIcon, RefreshIcon } from "./Icons.tsx";
import { GovernanceSection } from "./EnvironmentsAndWorkflowsPages.tsx";

interface ResourcePageProps {
  readonly state: KernelResourcesState;
  readonly store: KernelResourcesStore;
}

function formatTs(ms: number): string {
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

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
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

/* =========================== 1. CREDENTIAL VAULTS =========================== */

export function VaultsPage({ state, store }: ResourcePageProps) {
  const [selectedVaultId, setSelectedVaultId] = useState<string>("");
  const [vaultName, setVaultName] = useState("");
  const [showNewVault, setShowNewVault] = useState(false);

  const [credId, setCredId] = useState("");
  const [credKind, setCredKind] = useState<"bearer" | "static_headers" | "oauth2">("bearer");
  const [credDisplayName, setCredDisplayName] = useState("");
  const [credSecretRaw, setCredSecretRaw] = useState("");
  const [showCredForm, setShowCredForm] = useState(false);

  const activeVaultId =
    selectedVaultId && state.vaults.some((v) => v.vault_id === selectedVaultId)
      ? selectedVaultId
      : (state.vaults[0]?.vault_id ?? "");
  const activeVault = state.vaults.find((v) => v.vault_id === activeVaultId);
  const creds = activeVaultId ? (state.credentialsByVault[activeVaultId] ?? []) : [];

  const handleSelectVault = (vaultId: string) => {
    setSelectedVaultId(vaultId);
    void store.loadCredentials(vaultId);
  };

  const handleCreateVault = async (e: FormEvent) => {
    e.preventDefault();
    if (!vaultName.trim()) return;
    const created = await store.createVault({ name: vaultName.trim() });
    if (created) {
      setVaultName("");
      setShowNewVault(false);
      setSelectedVaultId(created.vault_id);
      void store.loadCredentials(created.vault_id);
    }
  };

  const handleUpsertCredential = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeVaultId || !credDisplayName.trim() || !credSecretRaw.trim()) return;
    let secret: Record<string, unknown>;
    if (credKind === "bearer") {
      secret = { token: credSecretRaw.trim() };
    } else if (credKind === "static_headers") {
      try {
        secret = JSON.parse(credSecretRaw) as Record<string, unknown>;
      } catch {
        secret = { headers: { Authorization: credSecretRaw.trim() } };
      }
    } else {
      try {
        secret = JSON.parse(credSecretRaw) as Record<string, unknown>;
      } catch {
        secret = { access_token: credSecretRaw.trim() };
      }
    }
    const saved = await store.upsertCredential(activeVaultId, {
      credential_id: credId.trim() || undefined,
      kind: credKind,
      display_name: credDisplayName.trim(),
      secret,
    });
    if (saved) {
      setCredId("");
      setCredDisplayName("");
      setCredSecretRaw("");
      setShowCredForm(false);
    }
  };

  return (
    <div className="console-detail-layout">
      <div className="console-detail-stack max-w-5xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="console-detail-title-block">
            <h1>Credential Vaults</h1>
            <p>
              AES-256-GCM envelope-sealed credentials (<span className="font-mono">INV-SEC3</span>).
              Secrets are encrypted at rest and never echoed back on wire responses; revocation
              invalidates bound MCP server caches immediately (<span className="font-mono">INV-L9</span>).
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                void store.refreshAll();
                if (activeVaultId) void store.loadCredentials(activeVaultId);
              }}
              className="console-pill-btn"
            >
              <RefreshIcon className="size-3.5" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setShowNewVault((v) => !v)}
              className="console-pill-btn console-pill-btn--brand"
            >
              <PlusIcon className="size-3.5" />
              New Vault
            </button>
          </div>
        </div>

        <StatusBanners state={state} store={store} />

        {showNewVault && (
          <form onSubmit={(e) => void handleCreateVault(e)} className="console-property-group space-y-3">
            <h2 className="console-property-group-title">Create Credential Vault</h2>
            <div className="flex flex-wrap items-end gap-3">
              <label className="min-w-[240px] flex-1 space-y-1 text-xs text-fg-muted">
                <span>Vault Name</span>
                <input
                  type="text"
                  required
                  value={vaultName}
                  onChange={(e) => setVaultName(e.target.value)}
                  placeholder="Production MCP Credentials"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-fg"
                />
              </label>
              <button type="submit" disabled={state.busy} className="console-pill-btn console-pill-btn--brand">
                Create Vault
              </button>
            </div>
          </form>
        )}

        <div className="grid gap-4 lg:grid-cols-12">
          <div className="console-data-table-wrap lg:col-span-5">
            <table className="console-data-table">
              <thead className="console-data-head">
                <tr>
                  <th>Vault</th>
                  <th className="text-right">ID</th>
                </tr>
              </thead>
              <tbody>
                {state.vaults.length === 0 ? (
                  <tr className="console-data-row">
                    <td colSpan={2} className="text-center text-fg-muted">
                      No vaults yet. Create one to store sealed credentials.
                    </td>
                  </tr>
                ) : (
                  state.vaults.map((v) => (
                    <tr
                      key={v.vault_id}
                      onClick={() => handleSelectVault(v.vault_id)}
                      className={`console-data-row cursor-pointer ${
                        v.vault_id === activeVaultId ? "bg-brand-subtle/40" : ""
                      }`}
                    >
                      <td className="font-medium text-fg">{v.name}</td>
                      <td className="text-right font-mono text-xs text-fg-subtle">{v.vault_id}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="space-y-3 lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-medium text-fg-muted">
                {activeVault ? (
                  <>
                    Credentials in <span className="font-semibold text-fg">{activeVault.name}</span>{" "}
                    <span className="font-mono text-fg-subtle">({activeVault.vault_id})</span>
                  </>
                ) : (
                  "Select or create a vault to manage credentials"
                )}
              </div>
              {activeVault && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void store.loadCredentials(activeVault.vault_id)}
                    className="console-pill-btn"
                  >
                    Load
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowCredForm((v) => !v)}
                    className="console-pill-btn console-pill-btn--brand"
                  >
                    <PlusIcon className="size-3.5" />
                    Seal / Rotate
                  </button>
                </div>
              )}
            </div>

            {showCredForm && activeVault && (
              <form
                onSubmit={(e) => void handleUpsertCredential(e)}
                className="console-property-group space-y-3"
              >
                <h3 className="console-property-group-title">Seal or Rotate Credential</h3>
                <div className="grid gap-3 sm:grid-cols-3">
                  <label className="space-y-1 text-xs text-fg-muted">
                    <span>Display Name</span>
                    <input
                      type="text"
                      required
                      value={credDisplayName}
                      onChange={(e) => setCredDisplayName(e.target.value)}
                      placeholder="GitHub PAT"
                      className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-fg"
                    />
                  </label>
                  <label className="space-y-1 text-xs text-fg-muted">
                    <span>Kind</span>
                    <select
                      value={credKind}
                      onChange={(e) =>
                        setCredKind(e.target.value as "bearer" | "static_headers" | "oauth2")
                      }
                      className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-fg"
                    >
                      <option value="bearer">bearer</option>
                      <option value="static_headers">static_headers</option>
                      <option value="oauth2">oauth2</option>
                    </select>
                  </label>
                  <label className="space-y-1 text-xs text-fg-muted">
                    <span>Credential ID (rotate)</span>
                    <input
                      type="text"
                      value={credId}
                      onChange={(e) => setCredId(e.target.value)}
                      placeholder="auto-generated"
                      className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                    />
                  </label>
                </div>
                <label className="block space-y-1 text-xs text-fg-muted">
                  <span>
                    {credKind === "bearer"
                      ? "Bearer Token (write-only, never returned)"
                      : "JSON Secret Payload (write-only, never returned)"}
                  </span>
                  <input
                    type="password"
                    required
                    value={credSecretRaw}
                    onChange={(e) => setCredSecretRaw(e.target.value)}
                    placeholder={
                      credKind === "bearer" ? "ghp_..." : '{"headers":{"X-Api-Key":"..."}}'
                    }
                    className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                  />
                </label>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setShowCredForm(false)} className="console-pill-btn">
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={state.busy}
                    className="console-pill-btn console-pill-btn--brand"
                  >
                    Encrypt &amp; Save
                  </button>
                </div>
              </form>
            )}

            <div className="console-data-table-wrap">
              <table className="console-data-table">
                <thead className="console-data-head">
                  <tr>
                    <th>Name</th>
                    <th>Kind</th>
                    <th>ID</th>
                    <th className="text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {creds.length === 0 ? (
                    <tr className="console-data-row">
                      <td colSpan={4} className="text-center text-fg-muted">
                        {activeVault
                          ? "No credentials loaded in this vault (click Load or Seal / Rotate)."
                          : "No vault selected."}
                      </td>
                    </tr>
                  ) : (
                    creds.map((c) => (
                      <tr key={c.credential_id} className="console-data-row">
                        <td className="font-medium text-fg">{c.display_name}</td>
                        <td className="font-mono text-xs text-fg-muted">{c.kind}</td>
                        <td className="font-mono text-xs text-fg-subtle">{c.credential_id}</td>
                        <td className="text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setCredId(c.credential_id);
                                setCredDisplayName(c.display_name);
                                setShowCredForm(true);
                              }}
                              className="console-pill-btn"
                            >
                              Rotate
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                activeVault && void store.deleteCredential(activeVault.vault_id, c.credential_id)
                              }
                              className="console-pill-btn text-danger"
                            >
                              Revoke
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* =========================== 2. MEMORY STORES =========================== */

export function MemoryStoresPage({ state, store }: ResourcePageProps) {
  const [selectedStoreId, setSelectedStoreId] = useState("");
  const [selectedMemoryId, setSelectedMemoryId] = useState("");
  const [storeName, setStoreName] = useState("");
  const [storeDesc, setStoreDesc] = useState("");
  const [showNewStore, setShowNewStore] = useState(false);

  const [memPath, setMemPath] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memExpectedVer, setMemExpectedVer] = useState("");
  const [showWriteForm, setShowWriteForm] = useState(false);

  const activeStoreId =
    selectedStoreId && state.memoryStores.some((s) => s.store_id === selectedStoreId)
      ? selectedStoreId
      : (state.memoryStores[0]?.store_id ?? "");
  const activeStore = state.memoryStores.find((s) => s.store_id === activeStoreId);
  const memories = activeStoreId ? (state.memoriesByStore[activeStoreId] ?? []) : [];
  const activeMemory = memories.find((m) => m.memory_id === selectedMemoryId);
  const versions = selectedMemoryId ? (state.memoryVersionsById[selectedMemoryId] ?? []) : [];

  const handleSelectStore = (storeId: string) => {
    setSelectedStoreId(storeId);
    setSelectedMemoryId("");
    void store.loadMemories(storeId);
  };

  const handleCreateStore = async (e: FormEvent) => {
    e.preventDefault();
    if (!storeName.trim()) return;
    const created = await store.createMemoryStore({
      name: storeName.trim(),
      description: storeDesc.trim() || undefined,
    });
    if (created) {
      setStoreName("");
      setStoreDesc("");
      setShowNewStore(false);
      setSelectedStoreId(created.store_id);
      void store.loadMemories(created.store_id);
    }
  };

  const handleWriteMemory = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeStoreId || !memPath.trim()) return;
    const parsedVer = memExpectedVer.trim() ? Number(memExpectedVer.trim()) : undefined;
    const saved = await store.writeMemory(activeStoreId, {
      path: memPath.trim(),
      content: memContent,
      expected_version: Number.isFinite(parsedVer) ? parsedVer : undefined,
    });
    if (saved) {
      setSelectedMemoryId(saved.memory_id);
      setMemPath("");
      setMemContent("");
      setMemExpectedVer("");
      setShowWriteForm(false);
    }
  };

  return (
    <div className="console-detail-layout">
      <div className="console-detail-stack max-w-5xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="console-detail-title-block">
            <h1>Memory Stores &amp; Audit Versions</h1>
            <p>
              Strongly consistent, CAS-versioned workspace memories (<span className="font-mono">INV-S12</span>)
              with immutable version audit trails and one-click PII/secret redaction.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                void store.refreshAll();
                if (activeStoreId) void store.loadMemories(activeStoreId);
              }}
              className="console-pill-btn"
            >
              <RefreshIcon className="size-3.5" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setShowNewStore((v) => !v)}
              className="console-pill-btn console-pill-btn--brand"
            >
              <PlusIcon className="size-3.5" />
              New Store
            </button>
          </div>
        </div>

        <StatusBanners state={state} store={store} />

        {showNewStore && (
          <form onSubmit={(e) => void handleCreateStore(e)} className="console-property-group space-y-3">
            <h2 className="console-property-group-title">Create Memory Store</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Store Name</span>
                <input
                  type="text"
                  required
                  value={storeName}
                  onChange={(e) => setStoreName(e.target.value)}
                  placeholder="Project Knowledge Base"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Description</span>
                <input
                  type="text"
                  value={storeDesc}
                  onChange={(e) => setStoreDesc(e.target.value)}
                  placeholder="Persistent architecture & runbook priors"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-fg"
                />
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowNewStore(false)} className="console-pill-btn">
                Cancel
              </button>
              <button type="submit" disabled={state.busy} className="console-pill-btn console-pill-btn--brand">
                Create Store
              </button>
            </div>
          </form>
        )}

        <div className="grid gap-4 lg:grid-cols-12">
          <div className="console-data-table-wrap lg:col-span-4">
            <table className="console-data-table">
              <thead className="console-data-head">
                <tr>
                  <th>Store</th>
                  <th className="text-right">ID</th>
                </tr>
              </thead>
              <tbody>
                {state.memoryStores.length === 0 ? (
                  <tr className="console-data-row">
                    <td colSpan={2} className="text-center text-fg-muted">
                      No memory stores yet.
                    </td>
                  </tr>
                ) : (
                  state.memoryStores.map((s) => (
                    <tr
                      key={s.store_id}
                      onClick={() => handleSelectStore(s.store_id)}
                      className={`console-data-row cursor-pointer ${
                        s.store_id === activeStoreId ? "bg-brand-subtle/40" : ""
                      }`}
                    >
                      <td>
                        <div className="font-medium text-fg">{s.name}</div>
                        {s.description && (
                          <div className="truncate text-[11px] text-fg-subtle">{s.description}</div>
                        )}
                      </td>
                      <td className="text-right font-mono text-xs text-fg-subtle">{s.store_id}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="space-y-3 lg:col-span-8">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-medium text-fg-muted">
                {activeStore ? (
                  <>
                    Memories in <span className="font-semibold text-fg">{activeStore.name}</span>
                  </>
                ) : (
                  "Select or create a memory store"
                )}
              </div>
              {activeStore && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void store.loadMemories(activeStore.store_id)}
                    className="console-pill-btn"
                  >
                    Load
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowWriteForm((v) => !v)}
                    className="console-pill-btn console-pill-btn--brand"
                  >
                    <PlusIcon className="size-3.5" />
                    Write Memory
                  </button>
                </div>
              )}
            </div>

            {showWriteForm && activeStore && (
              <form
                onSubmit={(e) => void handleWriteMemory(e)}
                className="console-property-group space-y-3"
              >
                <h3 className="console-property-group-title">Write / CAS-Update Memory Entry</h3>
                <div className="grid gap-3 sm:grid-cols-3">
                  <label className="space-y-1 text-xs text-fg-muted sm:col-span-2">
                    <span>Normalized Path</span>
                    <input
                      type="text"
                      required
                      value={memPath}
                      onChange={(e) => setMemPath(e.target.value)}
                      placeholder="notes/architecture.md"
                      className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                    />
                  </label>
                  <label className="space-y-1 text-xs text-fg-muted">
                    <span>Expected Version (CAS)</span>
                    <input
                      type="number"
                      min={0}
                      value={memExpectedVer}
                      onChange={(e) => setMemExpectedVer(e.target.value)}
                      placeholder="auto / 0"
                      className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                    />
                  </label>
                </div>
                <label className="block space-y-1 text-xs text-fg-muted">
                  <span>UTF-8 Content</span>
                  <textarea
                    rows={4}
                    required
                    value={memContent}
                    onChange={(e) => setMemContent(e.target.value)}
                    placeholder="# Architecture Notes..."
                    className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                  />
                </label>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setShowWriteForm(false)} className="console-pill-btn">
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={state.busy}
                    className="console-pill-btn console-pill-btn--brand"
                  >
                    Commit Version
                  </button>
                </div>
              </form>
            )}

            <div className="console-data-table-wrap">
              <table className="console-data-table">
                <thead className="console-data-head">
                  <tr>
                    <th>Path</th>
                    <th>Ver</th>
                    <th>Size</th>
                    <th className="text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {memories.length === 0 ? (
                    <tr className="console-data-row">
                      <td colSpan={4} className="text-center text-fg-muted">
                        {activeStore ? "No memories loaded (click Load or Write Memory)." : "No store selected."}
                      </td>
                    </tr>
                  ) : (
                    memories.map((m) => (
                      <tr key={m.memory_id} className="console-data-row">
                        <td className="font-mono text-xs font-medium text-fg">{m.path}</td>
                        <td className="font-mono text-xs text-brand">v{m.version}</td>
                        <td className="font-mono text-xs text-fg-muted">{formatBytes(m.size_bytes)}</td>
                        <td className="text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setMemPath(m.path);
                                setMemExpectedVer(String(m.version));
                                setShowWriteForm(true);
                              }}
                              className="console-pill-btn"
                            >
                              Update
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedMemoryId(m.memory_id);
                                if (activeStore) {
                                  void store.loadMemoryVersions(activeStore.store_id, m.memory_id);
                                }
                              }}
                              className="console-pill-btn"
                            >
                              Versions
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            {activeMemory && activeStore && (
              <section className="console-property-group space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="console-property-group-title">
                    Audit History · <span className="font-mono">{activeMemory.path}</span>
                  </h3>
                  <button
                    type="button"
                    onClick={() => void store.loadMemoryVersions(activeStore.store_id, activeMemory.memory_id)}
                    className="console-pill-btn"
                  >
                    Refresh Versions
                  </button>
                </div>
                {versions.length === 0 ? (
                  <p className="text-xs text-fg-muted">No versions loaded.</p>
                ) : (
                  <div className="space-y-2">
                    {versions.map((v) => (
                      <div
                        key={v.version_id}
                        className="rounded-lg border border-border/70 bg-bg p-3 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 font-mono">
                            <span className="font-semibold text-brand">v{v.version}</span>
                            <span className="text-fg-subtle">{v.version_id}</span>
                            <span className="text-fg-subtle">{formatTs(v.created_at_ms)}</span>
                          </div>
                          {v.redacted_at_ms ? (
                            <span className="rounded bg-danger-subtle px-2 py-0.5 font-mono text-[11px] text-danger">
                              REDACTED {formatTs(v.redacted_at_ms)}
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() =>
                                void store.redactMemoryVersion(
                                  activeStore.store_id,
                                  activeMemory.memory_id,
                                  v.version_id,
                                )
                              }
                              className="console-pill-btn text-danger"
                            >
                              Redact Version
                            </button>
                          )}
                        </div>
                        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-bg-surface p-2 font-mono text-[11px] text-fg-muted">
                          {v.redacted_at_ms
                            ? "[REDACTED — content tombstoned per INV-SEC3]"
                            : (v.inline_content ?? "(empty)")}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* =========================== 3. SKILLS =========================== */

export function SkillsPage({ state, store }: ResourcePageProps) {
  const [showPublish, setShowPublish] = useState(false);
  const [skillId, setSkillId] = useState("");
  const [skillName, setSkillName] = useState("");
  const [skillContent, setSkillContent] = useState("");
  const [expandedSkillId, setExpandedSkillId] = useState("");

  const handlePublish = async (e: FormEvent) => {
    e.preventDefault();
    if (!skillName.trim() || !skillContent.trim()) return;
    const saved = await store.upsertSkill({
      skill_id: skillId.trim() || undefined,
      name: skillName.trim(),
      content: skillContent,
    });
    if (saved) {
      setSkillId("");
      setSkillName("");
      setSkillContent("");
      setShowPublish(false);
      setExpandedSkillId(saved.skill_id);
      void store.loadSkillVersions(saved.skill_id);
    }
  };

  const versions = expandedSkillId ? (state.skillVersionsById[expandedSkillId] ?? []) : [];

  return (
    <div className="console-detail-layout">
      <div className="console-detail-stack max-w-5xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="console-detail-title-block">
            <h1>Skills &amp; Content-Addressed Versions</h1>
            <p>
              Immutable SHA-256 skill bundles published into workspace blob storage with monotonic
              revision tracking for Prompt-Cache-friendly progressive disclosure.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void store.refreshAll()} className="console-pill-btn">
              <RefreshIcon className="size-3.5" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setShowPublish((v) => !v)}
              className="console-pill-btn console-pill-btn--brand"
            >
              <PlusIcon className="size-3.5" />
              Publish Skill
            </button>
          </div>
        </div>

        <StatusBanners state={state} store={store} />

        {showPublish && (
          <form onSubmit={(e) => void handlePublish(e)} className="console-property-group space-y-3">
            <h2 className="console-property-group-title">Publish Skill Revision</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Skill Name</span>
                <input
                  type="text"
                  required
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  placeholder="verification-driven-design"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Skill ID (optional, to bump version)</span>
                <input
                  type="text"
                  value={skillId}
                  onChange={(e) => setSkillId(e.target.value)}
                  placeholder="auto-generated"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
            </div>
            <label className="block space-y-1 text-xs text-fg-muted">
              <span>SKILL.md / Package Content</span>
              <textarea
                rows={5}
                required
                value={skillContent}
                onChange={(e) => setSkillContent(e.target.value)}
                placeholder={"---\nname: my-skill\n---\n# Instructions\n..."}
                className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowPublish(false)} className="console-pill-btn">
                Cancel
              </button>
              <button type="submit" disabled={state.busy} className="console-pill-btn console-pill-btn--brand">
                Publish Revision
              </button>
            </div>
          </form>
        )}

        <div className="console-data-table-wrap">
          <table className="console-data-table">
            <thead className="console-data-head">
              <tr>
                <th>Name</th>
                <th>Skill ID</th>
                <th>Latest Rev</th>
                <th>Updated</th>
                <th className="text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {state.skills.length === 0 ? (
                <tr className="console-data-row">
                  <td colSpan={5} className="text-center text-fg-muted">
                    No skills published yet. Click Publish Skill to create v1.
                  </td>
                </tr>
              ) : (
                state.skills.map((sk) => (
                  <tr key={sk.skill_id} className="console-data-row">
                    <td className="font-medium text-fg">{sk.name}</td>
                    <td className="font-mono text-xs text-fg-subtle">{sk.skill_id}</td>
                    <td className="font-mono text-xs font-semibold text-brand">v{sk.latest_version}</td>
                    <td className="font-mono text-xs text-fg-muted">{formatTs(sk.updated_at_ms)}</td>
                    <td className="text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setSkillId(sk.skill_id);
                            setSkillName(sk.name);
                            setShowPublish(true);
                          }}
                          className="console-pill-btn"
                        >
                          New Version
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setExpandedSkillId(sk.skill_id);
                            void store.loadSkillVersions(sk.skill_id);
                          }}
                          className="console-pill-btn"
                        >
                          Versions
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {expandedSkillId && (
          <section className="console-property-group space-y-2">
            <h3 className="console-property-group-title">
              Versions · <span className="font-mono">{expandedSkillId}</span>
            </h3>
            <div className="console-data-table-wrap">
              <table className="console-data-table">
                <thead className="console-data-head">
                  <tr>
                    <th>Rev</th>
                    <th>SHA-256</th>
                    <th>Blob Key</th>
                    <th className="text-right">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {versions.length === 0 ? (
                    <tr className="console-data-row">
                      <td colSpan={4} className="text-center text-fg-muted">
                        No versions loaded yet.
                      </td>
                    </tr>
                  ) : (
                    versions.map((v) => (
                      <tr key={`${v.skill_id}-${v.version}`} className="console-data-row">
                        <td className="font-mono text-xs font-semibold text-brand">v{v.version}</td>
                        <td className="font-mono text-xs text-fg-muted">{v.sha256.slice(0, 16)}…</td>
                        <td className="truncate font-mono text-xs text-fg-subtle">{v.blob_key}</td>
                        <td className="text-right font-mono text-xs text-fg-muted">
                          {formatTs(v.created_at_ms)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

/* =========================== 4. FILES =========================== */

export function FilesPage({ state, store }: ResourcePageProps) {
  const [showUpload, setShowUpload] = useState(false);
  const [filename, setFilename] = useState("");
  const [mimeType, setMimeType] = useState("text/plain; charset=utf-8");
  const [content, setContent] = useState("");
  const [selectedFileId, setSelectedFileId] = useState("");

  const handleFileInput = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files?.[0];
    if (!picked) return;
    setFilename(picked.name);
    setMimeType(picked.type || "text/plain; charset=utf-8");
    void picked.text().then((txt) => setContent(txt));
  };

  const handleUpload = async (e: FormEvent) => {
    e.preventDefault();
    if (!filename.trim()) return;
    const created = await store.createFile({
      filename: filename.trim(),
      mime_type: mimeType.trim() || "text/plain; charset=utf-8",
      content,
    });
    if (created) {
      setFilename("");
      setContent("");
      setShowUpload(false);
      setSelectedFileId(created.file_id);
    }
  };

  const selectedFile = state.files.find((f) => f.file_id === selectedFileId);
  const selectedContent = selectedFileId ? state.fileContentsById[selectedFileId] : undefined;

  return (
    <div className="console-detail-layout">
      <div className="console-detail-stack max-w-5xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="console-detail-title-block">
            <h1>Workspace Files</h1>
            <p>
              Content-addressed workspace files backed by S3 / R2 / Vercel Blob storage with
              SHA-256 integrity digests.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void store.refreshAll()} className="console-pill-btn">
              <RefreshIcon className="size-3.5" />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setShowUpload((v) => !v)}
              className="console-pill-btn console-pill-btn--brand"
            >
              <PlusIcon className="size-3.5" />
              Upload File
            </button>
          </div>
        </div>

        <StatusBanners state={state} store={store} />

        {showUpload && (
          <form onSubmit={(e) => void handleUpload(e)} className="console-property-group space-y-3">
            <h2 className="console-property-group-title">Upload / Create File</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Filename</span>
                <input
                  type="text"
                  required
                  value={filename}
                  onChange={(e) => setFilename(e.target.value)}
                  placeholder="spec.md"
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>MIME Type</span>
                <input
                  type="text"
                  value={mimeType}
                  onChange={(e) => setMimeType(e.target.value)}
                  className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </label>
              <label className="space-y-1 text-xs text-fg-muted">
                <span>Pick Local Text File</span>
                <input
                  type="file"
                  onChange={handleFileInput}
                  className="w-full rounded-md border border-border bg-bg px-2 py-1 text-xs text-fg"
                />
              </label>
            </div>
            <label className="block space-y-1 text-xs text-fg-muted">
              <span>Content</span>
              <textarea
                rows={4}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder="Paste text or select a local file above..."
                className="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowUpload(false)} className="console-pill-btn">
                Cancel
              </button>
              <button type="submit" disabled={state.busy} className="console-pill-btn console-pill-btn--brand">
                Store File
              </button>
            </div>
          </form>
        )}

        <div className="console-data-table-wrap">
          <table className="console-data-table">
            <thead className="console-data-head">
              <tr>
                <th>Filename</th>
                <th>MIME</th>
                <th>Size</th>
                <th>SHA-256</th>
                <th className="text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {state.files.length === 0 ? (
                <tr className="console-data-row">
                  <td colSpan={5} className="text-center text-fg-muted">
                    No workspace files yet. Click Upload File to add one.
                  </td>
                </tr>
              ) : (
                state.files.map((f) => (
                  <tr key={f.file_id} className="console-data-row">
                    <td>
                      <div className="font-medium text-fg">{f.filename}</div>
                      <div className="font-mono text-[11px] text-fg-subtle">{f.file_id}</div>
                    </td>
                    <td className="font-mono text-xs text-fg-muted">{f.mime_type}</td>
                    <td className="font-mono text-xs text-fg-muted">{formatBytes(f.size_bytes)}</td>
                    <td className="font-mono text-xs text-fg-subtle">{f.sha256.slice(0, 14)}…</td>
                    <td className="text-right">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedFileId(f.file_id);
                          void store.loadFileContent(f.file_id);
                        }}
                        className="console-pill-btn"
                      >
                        Inspect
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {selectedFile && (
          <section className="console-property-group space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="console-property-group-title">
                Preview · <span className="font-mono">{selectedFile.filename}</span>
              </h3>
              <span className="font-mono text-[11px] text-fg-subtle">{selectedFile.blob_key}</span>
            </div>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-border/70 bg-bg p-3 font-mono text-xs text-fg">
              {selectedContent === undefined
                ? "Loading blob content..."
                : selectedContent === null
                  ? "(binary or blob unavailable)"
                  : selectedContent}
            </pre>
          </section>
        )}
      </div>
    </div>
  );
}

/* =========================== 5. USAGE & METERING =========================== */

export function UsagePage({ state, store }: ResourcePageProps) {
  const [filterInput, setFilterInput] = useState(state.usageSessionFilter);
  const { totals, data } = state.usage;

  const handleFilter = (e: FormEvent) => {
    e.preventDefault();
    void store.refreshUsage(filterInput);
  };

  return (
    <div className="console-detail-layout">
      <div className="console-detail-stack max-w-5xl">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="console-detail-title-block">
            <h1>Usage &amp; Picodollar Metering</h1>
            <p>
              Immutable per-turn token &amp; fixed-point picodollar ledger (
              <span className="font-mono">usage_events</span>, 1 USD = 10¹² picodollars).
            </p>
          </div>
          <form onSubmit={handleFilter} className="flex items-center gap-2">
            <input
              type="text"
              value={filterInput}
              onChange={(e) => setFilterInput(e.target.value)}
              placeholder="Filter by session_id..."
              className="rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
            />
            <button type="submit" className="console-pill-btn">
              <RefreshIcon className="size-3.5" />
              Apply
            </button>
          </form>
        </div>

        <StatusBanners state={state} store={store} />

        <div className="console-kpi-row">
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Total Cost</div>
            <div className="mt-1 font-display text-2xl font-semibold text-fg">
              {formatPicodollarsUsd(totals.cost_picodollars)}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">
              {totals.cost_picodollars.toLocaleString()} pUSD
            </div>
          </div>
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Input Tokens</div>
            <div className="mt-1 font-display text-2xl font-semibold text-fg">
              {totals.input_tokens.toLocaleString()}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">Prompt + Cache</div>
          </div>
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Output Tokens</div>
            <div className="mt-1 font-display text-2xl font-semibold text-fg">
              {totals.output_tokens.toLocaleString()}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">Completion</div>
          </div>
          <div className="console-kpi-card">
            <div className="text-xs font-medium text-fg-subtle">Metered Turns</div>
            <div className="mt-1 font-display text-2xl font-semibold text-fg">
              {totals.events_count}
            </div>
            <div className="mt-1 font-mono text-[11px] text-fg-muted">
              {state.usageSessionFilter || "All workspace sessions"}
            </div>
          </div>
        </div>

        <GovernanceSection state={state} store={store} />

        <div className="console-data-table-wrap">
          <table className="console-data-table">
            <thead className="console-data-head">
              <tr>
                <th>Provider / Model</th>
                <th>Session</th>
                <th className="text-right">Input</th>
                <th className="text-right">Output</th>
                <th className="text-right">Cost</th>
                <th className="text-right">Time</th>
              </tr>
            </thead>
            <tbody>
              {data.length === 0 ? (
                <tr className="console-data-row">
                  <td colSpan={6} className="text-center text-fg-muted">
                    No metered usage events recorded yet.
                  </td>
                </tr>
              ) : (
                data.map((u) => (
                  <tr key={u.usage_event_id} className="console-data-row">
                    <td className="font-mono text-xs text-fg">
                      {u.provider} / {u.model}
                    </td>
                    <td className="font-mono text-xs text-fg-subtle">
                      {u.session_id}#{u.thread_id}
                    </td>
                    <td className="text-right font-mono text-xs text-fg-muted">
                      {u.input_tokens.toLocaleString()}
                    </td>
                    <td className="text-right font-mono text-xs text-fg-muted">
                      {u.output_tokens.toLocaleString()}
                    </td>
                    <td className="text-right font-mono text-xs font-medium text-brand">
                      {formatPicodollarsUsd(u.cost_picodollars)}
                    </td>
                    <td className="text-right font-mono text-[11px] text-fg-subtle">
                      {formatTs(u.created_at_ms)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

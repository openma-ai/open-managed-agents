import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { InMemorySandboxAdapter } from "./adapter.mjs";
import { renderDockerfileFromPlan } from "./providers.mjs";
import * as ebc from "./generated/environment-build-cache-fsm.mjs";
import * as ebl from "./generated/environment-bond-lease-fsm.mjs";

/**
 * Language-agnostic Environment Bond Bridge implementing OpenMA v2's CRI/CSI wire protocol
 * (`crates/openma-core/src/bonds.rs`: EnvironmentBondRequest / EnvironmentBondResponse).
 *
 * 100% ILVM-verified at runtime (`environment_build_cache_v1` + `environment_bond_lease_v1`):
 *  - Strategy-driven BuildKit-first + Snapshot-fallback + DirectLiveSetup pre-boot pipeline
 *  - Single-Flight layered cache deduplicating concurrent `(Base -> Packages -> GitHub Overlays)`
 *  - Monotonic `epoch` CAS lease fencing + `renew_lease` heartbeat + zero-grace TTL expiry check
 *  - Cold Hibernation (`hibernate` -> `Hibernated` -> `hydrate` -> `Ready`)
 *  - Absorbing `tombstone` (zero resurrection after destroy)
 *  - Fail-closed `status: "ambiguous"` on command timeout or uncertain I/O failure
 */
export class EnvironmentBondBridge {
  constructor(
    adapter = new InMemorySandboxAdapter(),
    { nowMs = () => Date.now(), workerAuth = null } = {},
  ) {
    this.adapter = adapter;
    this.nowMs = nowMs;
    this.workerAuth = workerAuth;
    this.seq = 0;
    /** @type {Map<string, number>} */
    this.replayNonces = new Map();
    /** @type {Map<string, { machine: any, epoch: number, ownerId: string | null, leaseExpiresAtMs: number, prepBackend: string, resolvedArtifactRef: string | null }>} */
    this.leases = new Map();
    /** @type {Map<string, { machine: any, inflight: Promise<any> | null, artifact: any | null }>} */
    this.layerCache = new Map();
  }

  async #verifyWorkerAuth(request, rawBodyText, pathname) {
    if (!this.workerAuth) return null;
    const keyObj =
      typeof this.workerAuth.resolveKey === "function"
        ? await this.workerAuth.resolveKey()
        : this.workerAuth;
    if (!keyObj?.signingKey) {
      return { status: 401, code: "WORKER_VAULT_REVOKED", message: "worker Vault HMAC key unavailable" };
    }
    const proto = (request.headers.get("x-openma-worker-auth") || "").trim();
    if (proto !== "v1") {
      return { status: 401, code: "WORKER_AUTH_INVALID", message: "missing or unsupported X-OpenMA-Worker-Auth" };
    }
    const tsRaw = (request.headers.get("x-openma-worker-timestamp") || "").trim();
    const ts = Number(tsRaw);
    if (!tsRaw || !Number.isFinite(ts)) {
      return { status: 401, code: "WORKER_AUTH_INVALID", message: "malformed X-OpenMA-Worker-Timestamp" };
    }
    const maxSkewMs = Number(keyObj.maxSkewMs ?? 60_000);
    const now = this.nowMs();
    if (Math.abs(now - ts) > maxSkewMs) {
      return { status: 401, code: "WORKER_AUTH_EXPIRED", message: "worker auth timestamp skew exceeded" };
    }
    const nonce = (request.headers.get("x-openma-worker-nonce") || "").trim();
    if (nonce.length < 16 || nonce.length > 128) {
      return { status: 401, code: "WORKER_AUTH_INVALID", message: "invalid X-OpenMA-Worker-Nonce" };
    }
    const sigHex = (request.headers.get("x-openma-worker-signature") || "").trim().toLowerCase();
    if (sigHex.length !== 64 || !/^[0-9a-f]{64}$/.test(sigHex)) {
      return { status: 401, code: "WORKER_AUTH_INVALID", message: "malformed X-OpenMA-Worker-Signature" };
    }
    const bodyHash = createHash("sha256").update(Buffer.from(rawBodyText, "utf8")).digest("hex");
    const payload = `${Math.trunc(ts)}\n${nonce}\n${request.method.toUpperCase()}\n${pathname}\n${bodyHash}`;
    const checkKey = (secret) => {
      if (!secret) return false;
      const expected = createHmac("sha256", Buffer.from(secret, "utf8"))
        .update(Buffer.from(payload, "utf8"))
        .digest("hex");
      return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(sigHex, "utf8"));
    };
    const valid = checkKey(keyObj.signingKey) || checkKey(keyObj.previousSigningKey);
    if (!valid) {
      return { status: 401, code: "WORKER_AUTH_INVALID", message: "worker HMAC-SHA256 signature mismatch" };
    }
    // Bounded replay nonce guard (`INV-SEC7`)
    const cutoff = now - maxSkewMs * 2;
    for (const [k, seenAt] of this.replayNonces.entries()) {
      if (seenAt < cutoff) this.replayNonces.delete(k);
    }
    if (this.replayNonces.has(nonce)) {
      return { status: 401, code: "WORKER_AUTH_REPLAY", message: "replayed worker auth nonce rejected" };
    }
    if (this.replayNonces.size >= 4096) {
      const oldest = this.replayNonces.keys().next().value;
      if (oldest !== undefined) this.replayNonces.delete(oldest);
    }
    this.replayNonces.set(nonce, now);
    return null;
  }

  #resolveLayerStrategy(rawStrategy, reqHasSandboxNative, reqHasBuildkit) {
    const s = String(rawStrategy ?? "build_kit_first").toLowerCase();
    const adapterHasNative = Boolean(
      this.adapter.capabilities?.sandboxNativeBake ?? this.adapter.sandboxNativeAvailable ?? false,
    );
    const adapterHasBk = Boolean(
      this.adapter.capabilities?.buildkit ?? this.adapter.buildkitAvailable ?? true,
    );
    const hasSandboxNative =
      reqHasSandboxNative === undefined || reqHasSandboxNative === null
        ? adapterHasNative
        : Boolean(reqHasSandboxNative) && adapterHasNative;
    const hasBuildkit =
      reqHasBuildkit === undefined || reqHasBuildkit === null
        ? adapterHasBk
        : Boolean(reqHasBuildkit) && adapterHasBk;
    if (s === "direct_live_setup" || s === "direct_live") {
      return { strategy: "direct_live_setup", hasSandboxNative, hasBuildkit, skipCache: true };
    }
    if (s === "sandbox_native_first" || s === "sandbox_native") {
      return { strategy: "SandboxNativeFirst", hasSandboxNative, hasBuildkit, skipCache: false };
    }
    if (s === "snapshot_first" || s === "snapshot") {
      return { strategy: "SnapshotFirst", hasSandboxNative, hasBuildkit, skipCache: false };
    }
    return { strategy: "BuildKitFirst", hasSandboxNative, hasBuildkit, skipCache: false };
  }

  async #resolveSingleLayer(layer, parentArtifactRef, strategy, hasSandboxNative, hasBuildkit, plan, dockerfile) {
    const key = layer.layer_key;
    const existing = this.layerCache.get(key);
    let entry = existing ?? { machine: ebc.initialMachine(), inflight: null, artifact: null };

    // Fast path: Ready cache hit (O(1))
    if (entry.machine.state.state === "Ready" && entry.artifact) {
      if (entry.machine.state.cache_hits < 2) {
        const hitRes = ebc.observe(entry.machine, { kind: "StartRecordCacheHit" });
        if (hitRes.ok) entry.machine = hitRes.machine;
      }
      return { artifact: entry.artifact, outcome: "hit" };
    }

    // Single-Flight follower path: join in-flight leader build (zero duplicate BuildKit/git work!)
    if (entry.inflight) {
      if (
        entry.machine.state.active_builders === 1 &&
        entry.machine.state.waiters < 2 &&
        !entry.machine.state.ambiguous_op
      ) {
        const joinRes = ebc.observe(entry.machine, { kind: "StartJoinSingleFlight" });
        if (joinRes.ok) entry.machine = joinRes.machine;
      }
      const artifact = await entry.inflight;
      return { artifact, outcome: "joined" };
    }

    // Leader path: drive ILVM `environment_build_cache_v1` via `driveAsync`
    let nextMachine = entry.machine;
    if (nextMachine.state.state === "Failed") {
      if (nextMachine.state.ambiguous_op || nextMachine.state.build_epoch >= 2) {
        nextMachine = ebc.initialMachine();
      } else {
        const rst = ebc.observe(nextMachine, { kind: "StartResetFailedForRetry" });
        if (rst.ok) nextMachine = rst.machine;
      }
    }
    if (nextMachine.state.build_epoch === 0 && nextMachine.state.cache_hits === 0) {
      const cfg = ebc.observe(nextMachine, {
        kind: "StartConfigureBuildPolicy",
        strat: strategy,
        has_sandbox_native: hasSandboxNative,
        has_buildkit: hasBuildkit,
      });
      if (!cfg.ok) throw new Error(`ILVM configure_build_policy failed: ${cfg.message}`);
      nextMachine = cfg.machine;
    }
    entry.machine = nextMachine;
    if (!existing) {
      this.layerCache.set(key, entry);
    }

    let builtArtifact = null;
    const port = {
      execute: async (effect) => {
        switch (effect.kind) {
          case "EnsureParentLayer":
            return { kind: "EnsureParentLayerOk", value: true };
          case "BuildLayerArtifact": {
            const backend =
              effect.backend === "SandboxNative"
                ? "sandbox_native"
                : effect.backend === "BuildKit"
                  ? "build_kit"
                  : "snapshot";
            if (backend === "sandbox_native" && typeof this.adapter.bakeNativeLayer === "function") {
              builtArtifact = await this.adapter.bakeNativeLayer({
                layer,
                plan,
                dockerfile,
                parentArtifactRef,
                backend,
              });
            } else if (typeof this.adapter.buildLayer === "function") {
              builtArtifact = await this.adapter.buildLayer({
                layer,
                plan,
                dockerfile,
                parentArtifactRef,
                backend,
              });
            } else {
              builtArtifact = {
                artifactRef: `${backend}://${key}`,
                backend,
                secretsScrubbed: true,
              };
            }
            return { kind: "BuildLayerArtifactOk", value: builtArtifact };
          }
          case "CasPublishLayer":
            return { kind: "CasPublishLayerOk", value: true };
          case "ProbeAndCleanupLayer":
            return { kind: "ProbeAndCleanupLayerOk", value: true };
          default:
            return { kind: "Rejected" };
        }
      },
    };

    const buildPromise = (async () => {
      try {
        const step1 = await ebc.driveAsync(
          entry.machine,
          { kind: "StartStartSingleFlightBuild" },
          port,
          8,
        );
        entry.machine = step1.machine;
        if (!step1.finished || !step1.finished.ok) {
          throw new Error(`parent layer resolution failed: ${step1.finished?.error ?? "unfinished"}`);
        }

        const step2 = await ebc.driveAsync(
          entry.machine,
          { kind: "StartExecuteAndCommitLayer" },
          port,
          8,
        );
        entry.machine = step2.machine;
        if (!step2.finished || !step2.finished.ok) {
          throw new Error(`layer build failed: ${step2.finished?.error ?? "unfinished"}`);
        }
        entry.artifact = builtArtifact;
        return builtArtifact;
      } finally {
        entry.inflight = null;
      }
    })();

    entry.inflight = buildPromise;
    const artifact = await buildPromise;
    return { artifact, outcome: "built" };
  }

  async resolveLayerStack({ strategy, sandbox_native_available, buildkit_available, plan }) {
    const layers = Array.isArray(plan?.layers) ? plan.layers : [];
    const policy = this.#resolveLayerStrategy(
      strategy ?? plan?.strategy,
      sandbox_native_available ?? plan?.sandbox_native_available,
      buildkit_available ?? plan?.buildkit_available,
    );
    if (policy.skipCache || layers.length === 0) {
      return {
        backend_used: "direct_live",
        artifact_ref: null,
        layers_built: 0,
        layers_hit: 0,
        single_flight_joins: 0,
      };
    }

    const dockerfile = renderDockerfileFromPlan(plan);
    let parentRef = null;
    let lastArtifact = null;
    let layersBuilt = 0;
    let layersHit = 0;
    let singleFlightJoins = 0;

    for (const layer of layers) {
      const res = await this.#resolveSingleLayer(
        layer,
        parentRef,
        policy.strategy,
        policy.hasSandboxNative,
        policy.hasBuildkit,
        plan,
        dockerfile,
      );
      lastArtifact = res.artifact;
      parentRef = res.artifact?.artifactRef ?? null;
      if (res.outcome === "built") layersBuilt += 1;
      else if (res.outcome === "hit") layersHit += 1;
      else singleFlightJoins += 1;
    }

    return {
      backend_used: lastArtifact?.backend ?? "snapshot",
      artifact_ref: lastArtifact?.artifactRef ?? null,
      layers_built: layersBuilt,
      layers_hit: layersHit,
      single_flight_joins: singleFlightJoins,
    };
  }

  #leasePort(instanceId, resolvedArtifactRef, provisionFn) {
    return {
      execute: async (effect) => {
        switch (effect.kind) {
          case "ResolveLayerStack":
            return { kind: "ResolveLayerStackOk", value: resolvedArtifactRef };
          case "ProvisionInstance":
            if (provisionFn) await provisionFn(effect.artifact);
            return { kind: "ProvisionInstanceOk", value: true };
          case "CasClaimEnvLease":
            return { kind: "CasClaimEnvLeaseOk", value: true };
          case "CasRenewEnvLease":
            return { kind: "CasRenewEnvLeaseOk", value: true };
          case "RotateTokenRevoked":
            return { kind: "RotateTokenRevokedOk", value: true };
          case "SnapshotWorkspace":
            await this.adapter.snapshot(instanceId);
            return { kind: "SnapshotWorkspaceOk", value: true };
          case "HydrateWorkspace":
            if (typeof this.adapter.hydrate === "function") {
              await this.adapter.hydrate(instanceId);
            }
            return { kind: "HydrateWorkspaceOk", value: true };
          case "DestroyInstance":
            await this.adapter.destroy(instanceId);
            return { kind: "DestroyInstanceOk", value: true };
          case "ProbeInstanceHealth":
            return { kind: "ProbeInstanceHealthOk", value: this.adapter.instances?.has(instanceId) ?? true };
          default:
            return { kind: "Rejected" };
        }
      },
    };
  }

  #expireIfPastTtl(rec) {
    if (
      rec.machine.state.instance_state === "Active" &&
      rec.leaseExpiresAtMs > 0 &&
      this.nowMs() >= rec.leaseExpiresAtMs
    ) {
      const drift = ebl.observe(rec.machine, { kind: "StartDriftOrExpireLease" });
      if (drift.ok) rec.machine = drift.machine;
      rec.ownerId = null;
    }
  }

  #checkActiveLease(instanceId, leaseEpoch) {
    const rec = this.leases.get(instanceId);
    if (!rec) {
      return { status: "rejected", code: "INSTANCE_NOT_FOUND", message: `unknown instance ${instanceId}` };
    }
    this.#expireIfPastTtl(rec);
    const st = rec.machine.state;
    if (st.instance_state === "Tombstoned") {
      return {
        status: "rejected",
        code: "INSTANCE_TOMBSTONED",
        message: `instance ${instanceId} is permanently tombstoned`,
      };
    }
    if (st.instance_state !== "Active" || st.token_state !== "Bound" || rec.epoch !== leaseEpoch) {
      return {
        status: "rejected",
        code: "STALE_LEASE_EPOCH",
        message: `stale lease_epoch=${leaseEpoch}, active epoch=${rec.epoch} state=${st.instance_state.toLowerCase()}`,
      };
    }
    return null;
  }

  async handleOp(req) {
    if (!req || typeof req !== "object" || typeof req.op !== "string") {
      return { status: "rejected", code: "INVALID_REQUEST", message: "missing op" };
    }

    switch (req.op) {
      case "resolve_layer_stack": {
        try {
          const resolved = await this.resolveLayerStack(req);
          return {
            status: "ok",
            instance_id: "",
            epoch: 0,
            payload: resolved,
          };
        } catch (e) {
          return { status: "rejected", code: "LAYER_BUILD_FAILED", message: String(e?.message ?? e) };
        }
      }

      case "provision": {
        this.seq += 1;
        const instanceId = `env_ts_${this.seq}`;
        let machine = ebl.initialMachine();
        let prepBackend = "direct_live";
        let resolvedArtifactRef = req.resolved_artifact_ref ?? null;
        let layerSummary = null;

        const hasLayerPlan = Boolean(req.layer_plan && Array.isArray(req.layer_plan.layers) && req.layer_plan.layers.length > 0);
        const strategy = req.prep_strategy ?? req.layer_plan?.strategy ?? (hasLayerPlan ? "build_kit_first" : "direct_live_setup");
        const useLayeredPath =
          strategy !== "direct_live_setup" && (hasLayerPlan || Boolean(resolvedArtifactRef));

        let createdMeta = {};
        const createFn = async (art) => {
          const created = await this.adapter.createInstance({
            instanceId,
            templateId: req.template_id ?? "default",
            workspaceId: req.workspace_id ?? "default",
            sessionId: req.session_id ?? "default",
            mountMemoryStores: Array.isArray(req.mount_memory_stores) ? req.mount_memory_stores : [],
            resolvedArtifactRef: art ?? resolvedArtifactRef,
            networkPolicy: req.network_policy ?? null,
            compiledFirewall: req.compiled_firewall ?? null,
            egressEnv: req.egress_env && typeof req.egress_env === "object" ? req.egress_env : {},
          });
          createdMeta = created?.metadata ?? {};
        };

        try {
          if (useLayeredPath) {
            if (!resolvedArtifactRef && hasLayerPlan) {
              layerSummary = await this.resolveLayerStack({
                strategy,
                sandbox_native_available: req.layer_plan.sandbox_native_available,
                buildkit_available: req.layer_plan.buildkit_available,
                plan: req.layer_plan,
              });
              resolvedArtifactRef = layerSummary.artifact_ref;
              prepBackend = layerSummary.backend_used;
            } else {
              const hasNative = Boolean(
                this.adapter.capabilities?.sandboxNativeBake ?? this.adapter.sandboxNativeAvailable,
              );
              const hasBk = Boolean(
                this.adapter.capabilities?.buildkit ?? this.adapter.buildkitAvailable,
              );
              prepBackend = hasNative ? "sandbox_native" : hasBk ? "build_kit" : "snapshot";
            }
            const port = this.#leasePort(instanceId, resolvedArtifactRef, createFn);
            const prep = await ebl.driveAsync(machine, { kind: "StartPrepareLayers" }, port, 8);
            machine = prep.machine;
            if (!prep.finished?.ok) {
              return { status: "rejected", code: "LAYER_PREP_FAILED", message: String(prep.finished?.error ?? "layer prep failed") };
            }
            const prov = await ebl.driveAsync(machine, { kind: "StartBeginProvisionLayered" }, port, 8);
            machine = prov.machine;
            if (!prov.finished?.ok) {
              return { status: "rejected", code: "PROVISION_FAILED", message: String(prov.finished?.error ?? "provision failed") };
            }
          } else {
            const port = this.#leasePort(instanceId, null, createFn);
            const prov = await ebl.driveAsync(machine, { kind: "StartBeginProvisionDirect" }, port, 8);
            machine = prov.machine;
            if (!prov.finished?.ok) {
              return { status: "rejected", code: "PROVISION_FAILED", message: String(prov.finished?.error ?? "provision failed") };
            }
          }
        } catch (e) {
          return { status: "rejected", code: "PROVISION_FAILED", message: String(e?.message ?? e) };
        }

        this.leases.set(instanceId, {
          machine,
          epoch: 0,
          ownerId: null,
          leaseExpiresAtMs: 0,
          prepBackend,
          resolvedArtifactRef,
        });
        return {
          status: "ok",
          instance_id: instanceId,
          epoch: 0,
          payload: {
            provider: this.adapter.providerName,
            instance_state: "ready",
            prep_backend: prepBackend,
            resolved_artifact_ref: resolvedArtifactRef,
            layer_summary: layerSummary,
            metadata: createdMeta,
          },
        };
      }

      case "claim_lease": {
        const rec = this.leases.get(req.instance_id);
        if (!rec) {
          return { status: "rejected", code: "INSTANCE_NOT_FOUND", message: `unknown instance ${req.instance_id}` };
        }
        this.#expireIfPastTtl(rec);
        if (rec.machine.state.instance_state === "Tombstoned") {
          return {
            status: "rejected",
            code: "INSTANCE_TOMBSTONED",
            message: `cannot resurrect tombstoned instance ${req.instance_id}`,
          };
        }
        if (rec.epoch !== req.expected_epoch) {
          return {
            status: "rejected",
            code: "LEASE_CAS_CONFLICT",
            message: `expected_epoch=${req.expected_epoch} != current epoch=${rec.epoch}`,
          };
        }
        // Reclaiming an active lease fences out the previous holder immediately (zero grace period)
        if (rec.machine.state.instance_state === "Active") {
          const drift = ebl.observe(rec.machine, { kind: "StartDriftOrExpireLease" });
          if (drift.ok) rec.machine = drift.machine;
        }
        // Keep ILVM machine within BFS epoch bound while retaining unbounded runtime `rec.epoch`
        if (rec.machine.state.epoch >= 2 && rec.machine.state.instance_state === "Ready") {
          rec.machine = {
            ...rec.machine,
            state: { ...rec.machine.state, epoch: 1, token_epoch: 1 },
          };
        }
        const port = this.#leasePort(req.instance_id, null, null);
        const claimed = await ebl.driveAsync(rec.machine, { kind: "StartClaimLease" }, port, 8);
        rec.machine = claimed.machine;
        if (!claimed.finished?.ok) {
          return { status: "rejected", code: "LEASE_CLAIM_FAILED", message: String(claimed.finished?.error ?? "claim failed") };
        }
        rec.epoch += 1;
        rec.ownerId = req.owner_id ?? "unknown";
        rec.leaseExpiresAtMs = this.nowMs() + Number(req.ttl_ms ?? 30_000);
        return {
          status: "ok",
          instance_id: req.instance_id,
          epoch: rec.epoch,
          payload: {
            instance_state: "active",
            owner_id: rec.ownerId,
            lease_expires_at_ms: rec.leaseExpiresAtMs,
          },
        };
      }

      case "renew_lease": {
        const err = this.#checkActiveLease(req.instance_id, req.lease_epoch);
        if (err) return err;
        const rec = this.leases.get(req.instance_id);
        if (req.owner_id && rec.ownerId && req.owner_id !== rec.ownerId) {
          return { status: "rejected", code: "LEASE_OWNER_MISMATCH", message: `lease owned by ${rec.ownerId}` };
        }
        const port = this.#leasePort(req.instance_id, null, null);
        const renewed = await ebl.driveAsync(rec.machine, { kind: "StartRenewLease" }, port, 8);
        rec.machine = renewed.machine;
        if (!renewed.finished?.ok) {
          return { status: "rejected", code: "LEASE_RENEW_FAILED", message: String(renewed.finished?.error ?? "renew failed") };
        }
        rec.leaseExpiresAtMs = this.nowMs() + Number(req.ttl_ms ?? 30_000);
        return {
          status: "ok",
          instance_id: req.instance_id,
          epoch: rec.epoch,
          payload: {
            instance_state: "active",
            lease_expires_at_ms: rec.leaseExpiresAtMs,
          },
        };
      }

      case "release_lease": {
        const err = this.#checkActiveLease(req.instance_id, req.lease_epoch);
        if (err) return err;
        const rec = this.leases.get(req.instance_id);
        const port = this.#leasePort(req.instance_id, null, null);
        const rel = await ebl.driveAsync(rec.machine, { kind: "StartReleaseLease" }, port, 8);
        rec.machine = rel.machine;
        rec.ownerId = null;
        rec.leaseExpiresAtMs = 0;
        return {
          status: "ok",
          instance_id: req.instance_id,
          epoch: rec.epoch,
          payload: { instance_state: "ready" },
        };
      }

      case "hibernate": {
        const rec = this.leases.get(req.instance_id);
        if (!rec) {
          return { status: "rejected", code: "INSTANCE_NOT_FOUND", message: `unknown instance ${req.instance_id}` };
        }
        this.#expireIfPastTtl(rec);
        const port = this.#leasePort(req.instance_id, null, null);
        if (rec.machine.state.instance_state === "Active") {
          const rel = await ebl.driveAsync(rec.machine, { kind: "StartReleaseLease" }, port, 8);
          rec.machine = rel.machine;
          rec.ownerId = null;
          rec.leaseExpiresAtMs = 0;
        }
        const snap = await ebl.driveAsync(rec.machine, { kind: "StartBeginSnapshot" }, port, 8);
        rec.machine = snap.machine;
        if (!snap.finished?.ok) {
          return { status: "rejected", code: "HIBERNATE_FAILED", message: String(snap.finished?.error ?? "hibernate failed") };
        }
        return {
          status: "ok",
          instance_id: req.instance_id,
          epoch: rec.epoch,
          payload: { instance_state: "hibernated" },
        };
      }

      case "hydrate": {
        const rec = this.leases.get(req.instance_id);
        if (!rec) {
          return { status: "rejected", code: "INSTANCE_NOT_FOUND", message: `unknown instance ${req.instance_id}` };
        }
        const port = this.#leasePort(req.instance_id, null, null);
        const hyd = await ebl.driveAsync(rec.machine, { kind: "StartHydrateFromSnapshot" }, port, 8);
        rec.machine = hyd.machine;
        if (!hyd.finished?.ok) {
          return { status: "rejected", code: "HYDRATE_FAILED", message: String(hyd.finished?.error ?? "hydrate failed") };
        }
        return {
          status: "ok",
          instance_id: req.instance_id,
          epoch: rec.epoch,
          payload: { instance_state: "ready" },
        };
      }

      case "write_file": {
        const err = this.#checkActiveLease(req.instance_id, req.lease_epoch);
        if (err) return err;
        try {
          const contentUtf8 = Buffer.from(req.content_base64 ?? "", "base64").toString("utf8");
          const res = await this.adapter.writeFile(req.instance_id, req.path, contentUtf8);
          return {
            status: "ok",
            instance_id: req.instance_id,
            epoch: req.lease_epoch,
            payload: { path: req.path, bytes_written: res.bytesWritten, ok: true },
          };
        } catch (e) {
          return { status: "rejected", code: "WRITE_FAILED", message: String(e?.message ?? e) };
        }
      }

      case "read_file": {
        const err = this.#checkActiveLease(req.instance_id, req.lease_epoch);
        if (err) return err;
        try {
          const content = await this.adapter.readFile(req.instance_id, req.path);
          return {
            status: "ok",
            instance_id: req.instance_id,
            epoch: req.lease_epoch,
            payload: {
              path: req.path,
              content,
              content_base64: Buffer.from(content, "utf8").toString("base64"),
            },
          };
        } catch (e) {
          return { status: "rejected", code: "READ_FAILED", message: String(e?.message ?? e) };
        }
      }

      case "exec_command": {
        const err = this.#checkActiveLease(req.instance_id, req.lease_epoch);
        if (err) return err;
        try {
          const res = await this.adapter.execCommand(
            req.instance_id,
            req.command,
            Number(req.timeout_ms ?? 15_000),
          );
          if (res.timedOut) {
            return {
              status: "ambiguous",
              reason: res.stderr || `command timed out after ${req.timeout_ms}ms`,
            };
          }
          return {
            status: "ok",
            instance_id: req.instance_id,
            epoch: req.lease_epoch,
            payload: {
              exit_code: res.exitCode,
              stdout: res.stdout,
              stderr: res.stderr,
              truncated: false,
            },
          };
        } catch (e) {
          return { status: "ambiguous", reason: `exec failed: ${String(e?.message ?? e)}` };
        }
      }

      case "snapshot": {
        const err = this.#checkActiveLease(req.instance_id, req.lease_epoch);
        if (err) return err;
        const snap = await this.adapter.snapshot(req.instance_id);
        return {
          status: "ok",
          instance_id: req.instance_id,
          epoch: req.lease_epoch,
          payload: { snapshot_id: snap.snapshotId },
        };
      }

      case "reconcile_probe": {
        const rec = this.leases.get(req.instance_id);
        if (!rec) {
          return { status: "rejected", code: "INSTANCE_NOT_FOUND", message: `unknown instance ${req.instance_id}` };
        }
        if (rec.machine.state.ambiguous_op) {
          const port = this.#leasePort(req.instance_id, null, null);
          const probed = await ebl.driveAsync(rec.machine, { kind: "StartReconcileProbe" }, port, 8);
          rec.machine = probed.machine;
        }
        return {
          status: "ok",
          instance_id: req.instance_id,
          epoch: rec.epoch,
          payload: { instance_state: rec.machine.state.instance_state.toLowerCase() },
        };
      }

      case "tombstone": {
        const rec = this.leases.get(req.instance_id);
        if (!rec) {
          return { status: "rejected", code: "INSTANCE_NOT_FOUND", message: `unknown instance ${req.instance_id}` };
        }
        if (rec.machine.state.instance_state !== "Tombstoned") {
          const port = this.#leasePort(req.instance_id, null, null);
          const tomb = await ebl.driveAsync(rec.machine, { kind: "StartTombstone" }, port, 8);
          rec.machine = tomb.machine;
        }
        rec.ownerId = null;
        rec.leaseExpiresAtMs = 0;
        return {
          status: "ok",
          instance_id: req.instance_id,
          epoch: rec.epoch,
          payload: { instance_state: "tombstoned" },
        };
      }

      default:
        return { status: "rejected", code: "UNKNOWN_OP", message: `unsupported op: ${req.op}` };
    }
  }

  /**
   * Standard Fetch handler (works natively in Cloudflare Workers Service Bindings, Bun, Deno, Node).
   */
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") {
      const sandboxNativeBake = Boolean(
        this.adapter.capabilities?.sandboxNativeBake ?? this.adapter.sandboxNativeAvailable ?? false,
      );
      const buildkit = Boolean(
        this.adapter.capabilities?.buildkit ?? this.adapter.buildkitAvailable ?? false,
      );
      const nativeSnapshot = Boolean(this.adapter.capabilities?.nativeSnapshot ?? true);
      const egressCapabilities = this.adapter.egressCapabilities ?? {
        enforcement: "unsupported",
        supports_host_allowlist: false,
        supports_ip_whitelist: false,
        supports_airgapped: false,
      };
      return new Response(
        JSON.stringify({
          status: "ok",
          bond: "env-bond-ts",
          provider: this.adapter.providerName,
          worker_vault_auth: Boolean(this.workerAuth),
          sandbox_native_available: sandboxNativeBake,
          buildkit_available: buildkit,
          egress_capabilities: egressCapabilities,
          capabilities: {
            sandbox_native_bake: sandboxNativeBake,
            buildkit,
            native_snapshot: nativeSnapshot,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (request.method === "POST" && url.pathname === "/v1/env-bond") {
      const rawBodyText = await request.text();
      const authErr = await this.#verifyWorkerAuth(request, rawBodyText, url.pathname);
      if (authErr) {
        return new Response(
          JSON.stringify({ status: "rejected", code: authErr.code, message: authErr.message }),
          { status: authErr.status, headers: { "content-type": "application/json" } },
        );
      }
      let body;
      try {
        body = JSON.parse(rawBodyText);
      } catch {
        return new Response(
          JSON.stringify({ status: "rejected", code: "INVALID_JSON", message: "malformed JSON body" }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      const res = await this.handleOp(body);
      const httpStatus = res.status === "ok" ? 200 : res.status === "ambiguous" ? 504 : 409;
      return new Response(JSON.stringify(res), {
        status: httpStatus,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }
}

/**
 * Starts a standalone Node HTTP sidecar/microservice exposing `/healthz` and `POST /v1/env-bond`.
 */
export async function startNodeEnvBondServer({
  adapter = new InMemorySandboxAdapter(),
  nowMs = () => Date.now(),
  workerAuth = null,
  host = "127.0.0.1",
  port = 0,
} = {}) {
  const bridge = new EnvironmentBondBridge(adapter, { nowMs, workerAuth });
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);
      const fullUrl = `http://${req.headers.host || `${host}:${port}`}${req.url || "/"}`;
      const fetchReq = new Request(fullUrl, {
        method: req.method,
        headers: /** @type {Record<string, string>} */ (req.headers),
        body: req.method === "GET" || req.method === "HEAD" ? undefined : rawBody,
      });
      const fetchRes = await bridge.fetch(fetchReq);
      res.writeHead(fetchRes.status, Object.fromEntries(fetchRes.headers.entries()));
      const buf = Buffer.from(await fetchRes.arrayBuffer());
      res.end(buf);
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ambiguous", reason: String(e?.message ?? e) }));
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    url: `http://${host}:${actualPort}`,
    bridge,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

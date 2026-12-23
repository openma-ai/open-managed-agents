import http from "node:http";
import { InMemorySandboxAdapter } from "./adapter.mjs";

/**
 * Language-agnostic Environment Bond Bridge implementing OpenMA v2's CRI/CSI wire protocol
 * (`crates/openma-core/src/bonds.rs`: EnvironmentBondRequest / EnvironmentBondResponse).
 *
 * Enforces the formal `environment_bond_lease.ilvm` contract:
 *  - Monotonic `epoch` CAS lease fencing (`claim_lease` checks `expected_epoch`)
 *  - Zero-grace stale-epoch rejection on every `exec_command` / `read_file` / `write_file` / `snapshot`
 *  - Absorbing `tombstone` (zero resurrection after destroy)
 *  - Fail-closed `status: "ambiguous"` on command timeout or uncertain I/O failure
 *
 * Exposes standard Fetch `bridge.fetch(request)` (Cloudflare Service Binding ready)
 * AND Node `startNodeEnvBondServer()` (local sidecar / microservice ready).
 */
export class EnvironmentBondBridge {
  constructor(adapter = new InMemorySandboxAdapter()) {
    this.adapter = adapter;
    this.seq = 0;
    /** @type {Map<string, { state: "ready" | "active" | "tombstoned", epoch: number, ownerId: string | null, leaseExpiresAtMs: number }>} */
    this.leases = new Map();
  }

  #checkActiveLease(instanceId, leaseEpoch) {
    const rec = this.leases.get(instanceId);
    if (!rec) {
      return { status: "rejected", code: "INSTANCE_NOT_FOUND", message: `unknown instance ${instanceId}` };
    }
    if (rec.state === "tombstoned") {
      return {
        status: "rejected",
        code: "INSTANCE_TOMBSTONED",
        message: `instance ${instanceId} is permanently tombstoned`,
      };
    }
    if (rec.state !== "active" || rec.epoch !== leaseEpoch) {
      return {
        status: "rejected",
        code: "STALE_LEASE_EPOCH",
        message: `stale lease_epoch=${leaseEpoch}, active epoch=${rec.epoch} state=${rec.state}`,
      };
    }
    return null;
  }

  async handleOp(req) {
    if (!req || typeof req !== "object" || typeof req.op !== "string") {
      return { status: "rejected", code: "INVALID_REQUEST", message: "missing op" };
    }

    switch (req.op) {
      case "provision": {
        this.seq += 1;
        const instanceId = `env_ts_${this.seq}`;
        const created = await this.adapter.createInstance({
          instanceId,
          templateId: req.template_id ?? "default",
          workspaceId: req.workspace_id ?? "default",
          sessionId: req.session_id ?? "default",
          mountMemoryStores: Array.isArray(req.mount_memory_stores) ? req.mount_memory_stores : [],
        });
        this.leases.set(instanceId, {
          state: "ready",
          epoch: 0,
          ownerId: null,
          leaseExpiresAtMs: 0,
        });
        return {
          status: "ok",
          instance_id: instanceId,
          epoch: 0,
          payload: {
            provider: this.adapter.providerName,
            instance_state: "ready",
            metadata: created?.metadata ?? {},
          },
        };
      }

      case "claim_lease": {
        const rec = this.leases.get(req.instance_id);
        if (!rec) {
          return { status: "rejected", code: "INSTANCE_NOT_FOUND", message: `unknown instance ${req.instance_id}` };
        }
        if (rec.state === "tombstoned") {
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
        rec.epoch += 1;
        rec.state = "active";
        rec.ownerId = req.owner_id ?? "unknown";
        rec.leaseExpiresAtMs = Date.now() + Number(req.ttl_ms ?? 30_000);
        return {
          status: "ok",
          instance_id: req.instance_id,
          epoch: rec.epoch,
          payload: {
            instance_state: "active",
            owner_id: rec.ownerId,
          },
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

      case "tombstone": {
        const rec = this.leases.get(req.instance_id);
        if (!rec) {
          return { status: "rejected", code: "INSTANCE_NOT_FOUND", message: `unknown instance ${req.instance_id}` };
        }
        rec.state = "tombstoned";
        rec.ownerId = null;
        await this.adapter.destroy(req.instance_id);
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
      return new Response(
        JSON.stringify({
          status: "ok",
          bond: "env-bond-ts",
          provider: this.adapter.providerName,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (request.method === "POST" && url.pathname === "/v1/env-bond") {
      let body;
      try {
        body = await request.json();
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
  host = "127.0.0.1",
  port = 0,
} = {}) {
  const bridge = new EnvironmentBondBridge(adapter);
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
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

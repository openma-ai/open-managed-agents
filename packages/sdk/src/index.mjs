/**
 * Open Managed Agents v2 — Zero-Dependency TypeScript/ESM SDK (`@open-managed-agents/sdk`).
 *
 * 100% Web Standard (`fetch` + `ReadableStream` SSE async generator): works identically in
 * Node 20+, Cloudflare Workers, Vercel Edge/Serverless, Bun, Deno, and Browsers.
 */

export class OpenMAError extends Error {
  constructor(status, code, message, body = null) {
    super(message || `OpenMA API error (${status})`);
    this.name = "OpenMAError";
    this.status = status;
    this.code = code || "api_error";
    this.body = body;
  }
}

/**
 * Parses a standard HTTP `text/event-stream` response body into an async generator of SSE frames.
 */
export async function* parseSseStream(response) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let eventId = null;
  let dataLines = [];

  const flush = () => {
    if (dataLines.length === 0) return null;
    const rawData = dataLines.join("\n");
    let data = rawData;
    try {
      data = JSON.parse(rawData);
    } catch {
      // keep raw string
    }
    const frame = { event: eventName, id: eventId, data };
    eventName = "message";
    eventId = null;
    dataLines = [];
    return frame;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line === "") {
          const frame = flush();
          if (frame) yield frame;
        } else if (line.startsWith(":")) {
          continue;
        } else if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("id:")) {
          eventId = line.slice(3).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    const trailing = flush();
    if (trailing) yield trailing;
  } finally {
    reader.releaseLock();
  }
}

export class OpenMAClient {
  /**
   * @param {{
   *   baseUrl: string,
   *   apiKey?: string,
   *   bearerToken?: string,
   *   workspaceId?: string,
   *   fetch?: typeof fetch,
   *   headers?: Record<string, string>,
   * }} opts
   */
  constructor(opts) {
    if (!opts?.baseUrl) throw new TypeError("OpenMAClient requires { baseUrl }");
    this.baseUrl = String(opts.baseUrl).replace(/\/+$/, "");
    this.apiKey = opts.apiKey || null;
    this.bearerToken = opts.bearerToken || null;
    this.workspaceId = opts.workspaceId || null;
    this.fetchImpl = opts.fetch || globalThis.fetch;
    this.extraHeaders = opts.headers || {};

    this.auth = {
      session: () => this.request("GET", "/v1/auth/session"),
    };

    this.models = {
      list: (query = {}) => this.request("GET", this.#withQuery("/v1/models", query)),
      get: (modelId) => this.request("GET", `/v1/models/${encodeURIComponent(modelId)}`),
    };

    this.agents = {
      list: (query = {}) => this.request("GET", this.#withQuery("/v1/agents", query)),
      get: (agentId) => this.request("GET", `/v1/agents/${encodeURIComponent(agentId)}`),
      create: (body) => this.request("POST", "/v1/agents", body),
      update: (agentId, body) =>
        this.request("PATCH", `/v1/agents/${encodeURIComponent(agentId)}`, body),
      archive: (agentId) =>
        this.request("POST", `/v1/agents/${encodeURIComponent(agentId)}/archive`),
      versions: (agentId) =>
        this.request("GET", `/v1/agents/${encodeURIComponent(agentId)}/versions`),
    };

    this.sessions = {
      list: (query = {}) => this.request("GET", this.#withQuery("/v1/sessions", query)),
      get: (sessionId) => this.request("GET", `/v1/sessions/${encodeURIComponent(sessionId)}`),
      create: (body) => this.request("POST", "/v1/sessions", body),
      update: (sessionId, body) =>
        this.request("PATCH", `/v1/sessions/${encodeURIComponent(sessionId)}`, body),
      archive: (sessionId) =>
        this.request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/archive`),
      delete: (sessionId) =>
        this.request("DELETE", `/v1/sessions/${encodeURIComponent(sessionId)}`),
      listThreads: (sessionId, query = {}) =>
        this.request(
          "GET",
          this.#withQuery(`/v1/sessions/${encodeURIComponent(sessionId)}/threads`, query),
        ),
      archiveThread: (sessionId, threadId) =>
        this.request(
          "POST",
          `/v1/sessions/${encodeURIComponent(sessionId)}/threads/${encodeURIComponent(threadId)}/archive`,
        ),
      listEvents: (sessionId, query = {}) =>
        this.request(
          "GET",
          this.#withQuery(`/v1/sessions/${encodeURIComponent(sessionId)}/events`, query),
        ),
      appendEvents: (sessionId, body) =>
        this.request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/events`, body),
      streamEvents: (sessionId, query = {}, signal) =>
        this.stream(
          this.#withQuery(`/v1/sessions/${encodeURIComponent(sessionId)}/events/stream`, query),
          signal,
        ),
      compact: (sessionId, body = {}) =>
        this.request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/compact`, body),
      trajectory: (sessionId, format = "atif") =>
        this.request(
          "GET",
          this.#withQuery(`/v1/sessions/${encodeURIComponent(sessionId)}/trajectory`, { format }),
        ),
      outcomes: (sessionId) =>
        this.request("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/outcomes`),
      listResources: (sessionId) =>
        this.request("GET", `/v1/sessions/${encodeURIComponent(sessionId)}/resources`),
      addResource: (sessionId, body) =>
        this.request("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/resources`, body),
    };

    this.environments = {
      list: (query = {}) => this.request("GET", this.#withQuery("/v1/environments", query)),
      get: (envId) => this.request("GET", `/v1/environments/${encodeURIComponent(envId)}`),
      create: (body) => this.request("POST", "/v1/environments", body),
      delete: (envId) => this.request("DELETE", `/v1/environments/${encodeURIComponent(envId)}`),
      planLayers: (envId, body = {}) =>
        this.request("POST", `/v1/environments/${encodeURIComponent(envId)}/plan-layers`, body),
      createBuild: (envId, body = {}) =>
        this.request("POST", `/v1/environments/${encodeURIComponent(envId)}/builds`, body),
      materializeBuild: (buildId) =>
        this.request("POST", `/v1/environment_builds/${encodeURIComponent(buildId)}/materialize`),
    };

    this.vaults = {
      list: () => this.request("GET", "/v1/vaults"),
      create: (body) => this.request("POST", "/v1/vaults", body),
      listCredentials: (vaultId) =>
        this.request("GET", `/v1/vaults/${encodeURIComponent(vaultId)}/credentials`),
      upsertCredential: (vaultId, body) =>
        this.request("POST", `/v1/vaults/${encodeURIComponent(vaultId)}/credentials`, body),
      deleteCredential: (vaultId, credId) =>
        this.request(
          "DELETE",
          `/v1/vaults/${encodeURIComponent(vaultId)}/credentials/${encodeURIComponent(credId)}`,
        ),
    };

    this.memoryStores = {
      list: () => this.request("GET", "/v1/memory-stores"),
      create: (body) => this.request("POST", "/v1/memory-stores", body),
      listMemories: (storeId) =>
        this.request("GET", `/v1/memory-stores/${encodeURIComponent(storeId)}/memories`),
      putMemory: (storeId, body) =>
        this.request("POST", `/v1/memory-stores/${encodeURIComponent(storeId)}/memories`, body),
      listVersions: (storeId, memoryId) =>
        this.request(
          "GET",
          `/v1/memory-stores/${encodeURIComponent(storeId)}/memories/${encodeURIComponent(memoryId)}/versions`,
        ),
      redactVersion: (storeId, memoryId, versionId) =>
        this.request(
          "POST",
          `/v1/memory-stores/${encodeURIComponent(storeId)}/memories/${encodeURIComponent(memoryId)}/versions/${encodeURIComponent(versionId)}/redact`,
        ),
    };

    this.skills = {
      list: () => this.request("GET", "/v1/skills"),
      create: (body) => this.request("POST", "/v1/skills", body),
    };

    this.files = {
      list: () => this.request("GET", "/v1/files"),
      upload: (body) => this.request("POST", "/v1/files", body),
    };

    this.workflows = {
      list: (query = {}) => this.request("GET", this.#withQuery("/v1/workflows/runs", query)),
      create: (body) => this.request("POST", "/v1/workflows/runs", body),
      get: (runId) => this.request("GET", `/v1/workflows/runs/${encodeURIComponent(runId)}`),
      cancel: (runId) =>
        this.request("POST", `/v1/workflows/runs/${encodeURIComponent(runId)}/cancel`),
      complete: (runId, body) =>
        this.request("POST", `/v1/workflows/runs/${encodeURIComponent(runId)}/complete`, body),
      ack: (runId) => this.request("POST", `/v1/workflows/runs/${encodeURIComponent(runId)}/ack`),
    };

    this.usage = {
      summary: (query = {}) => this.request("GET", this.#withQuery("/v1/usage", query)),
    };

    this.bonds = {
      list: () => this.request("GET", "/v1/bonds"),
      upsert: (body) => this.request("POST", "/v1/bonds", body),
    };

    this.tunnels = {
      list: (query = {}) => this.request("GET", this.#withQuery("/v1/tunnels", query)),
      get: (tunnelId) => this.request("GET", `/v1/tunnels/${encodeURIComponent(tunnelId)}`),
      create: (body = {}) => this.request("POST", "/v1/tunnels", body),
      archive: (tunnelId) =>
        this.request("POST", `/v1/tunnels/${encodeURIComponent(tunnelId)}/archive`),
      revealToken: (tunnelId) =>
        this.request("POST", `/v1/tunnels/${encodeURIComponent(tunnelId)}/reveal_token`),
      rotateToken: (tunnelId, body = {}) =>
        this.request("POST", `/v1/tunnels/${encodeURIComponent(tunnelId)}/rotate_token`, body),
      verifyToken: (tunnelId, tunnelToken) =>
        this.request("POST", `/v1/tunnels/${encodeURIComponent(tunnelId)}/verify_token`, {
          tunnel_token: tunnelToken,
        }),
      listCertificates: (tunnelId, query = {}) =>
        this.request(
          "GET",
          this.#withQuery(`/v1/tunnels/${encodeURIComponent(tunnelId)}/certificates`, query),
        ),
      getCertificate: (tunnelId, certificateId) =>
        this.request(
          "GET",
          `/v1/tunnels/${encodeURIComponent(tunnelId)}/certificates/${encodeURIComponent(certificateId)}`,
        ),
      createCertificate: (tunnelId, caCertificatePem) =>
        this.request("POST", `/v1/tunnels/${encodeURIComponent(tunnelId)}/certificates`, {
          ca_certificate_pem: caCertificatePem,
        }),
      archiveCertificate: (tunnelId, certificateId) =>
        this.request(
          "POST",
          `/v1/tunnels/${encodeURIComponent(tunnelId)}/certificates/${encodeURIComponent(certificateId)}/archive`,
        ),
    };

    this.deployments = {
      list: (query = {}) => this.request("GET", this.#withQuery("/v1/deployments", query)),
      get: (deploymentId) =>
        this.request("GET", `/v1/deployments/${encodeURIComponent(deploymentId)}`),
      create: (body) => this.request("POST", "/v1/deployments", body),
      update: (deploymentId, body) =>
        this.request("PATCH", `/v1/deployments/${encodeURIComponent(deploymentId)}`, body),
      pause: (deploymentId) =>
        this.request("POST", `/v1/deployments/${encodeURIComponent(deploymentId)}/pause`),
      unpause: (deploymentId) =>
        this.request("POST", `/v1/deployments/${encodeURIComponent(deploymentId)}/unpause`),
      archive: (deploymentId) =>
        this.request("POST", `/v1/deployments/${encodeURIComponent(deploymentId)}/archive`),
      run: (deploymentId) =>
        this.request("POST", `/v1/deployments/${encodeURIComponent(deploymentId)}/run`),
      tick: (body = {}) =>
        this.request("POST", "/v1/bonds/matter/deployments/tick", body),
    };

    this.deploymentRuns = {
      list: (query = {}) => this.request("GET", this.#withQuery("/v1/deployment_runs", query)),
      get: (runId) => this.request("GET", `/v1/deployment_runs/${encodeURIComponent(runId)}`),
    };

    this.dreams = {
      list: (query = {}) => this.request("GET", this.#withQuery("/v1/dreams", query)),
      get: (dreamId) => this.request("GET", `/v1/dreams/${encodeURIComponent(dreamId)}`),
      create: (body) => this.request("POST", "/v1/dreams", body),
      run: (dreamId) => this.request("POST", `/v1/dreams/${encodeURIComponent(dreamId)}/run`),
      cancel: (dreamId) =>
        this.request("POST", `/v1/dreams/${encodeURIComponent(dreamId)}/cancel`),
      archive: (dreamId) =>
        this.request("POST", `/v1/dreams/${encodeURIComponent(dreamId)}/archive`),
    };

    this.evals = {
      listRuns: async () => {
        const res = await this.request("GET", "/v1/bonds");
        const all = Array.isArray(res?.data) ? res.data : [];
        return { data: all.filter((b) => b.kind === "eval_run") };
      },
      getRun: async (trialId) => {
        const { data } = await this.evals.listRuns();
        return data.find((b) => b.bond_id === trialId) || null;
      },
    };
  }

  health() {
    return this.request("GET", "/healthz");
  }

  #headers(extra = {}) {
    const h = { ...this.extraHeaders, ...extra };
    if (this.bearerToken) h.authorization = `Bearer ${this.bearerToken}`;
    else if (this.apiKey) h["x-api-key"] = this.apiKey;
    if (this.workspaceId) h["x-openma-workspace"] = this.workspaceId;
    return h;
  }

  #withQuery(path, query = {}) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) {
        for (const item of v) params.append(k, String(item));
      } else {
        params.set(k, String(v));
      }
    }
    const qs = params.toString();
    return qs ? `${path}?${qs}` : path;
  }

  async request(method, path, body = undefined) {
    const headers = this.#headers(body !== undefined ? { "content-type": "application/json" } : {});
    const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    if (!resp.ok) {
      const errObj = parsed?.error || parsed;
      throw new OpenMAError(
        resp.status,
        errObj?.code || errObj?.type || `http_${resp.status}`,
        errObj?.message || text || `HTTP ${resp.status}`,
        parsed,
      );
    }
    return parsed;
  }

  async *stream(path, signal) {
    const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "GET",
      headers: this.#headers({ accept: "text/event-stream" }),
      signal,
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new OpenMAError(resp.status, `http_${resp.status}`, text || `SSE HTTP ${resp.status}`);
    }
    yield* parseSseStream(resp);
  }
}

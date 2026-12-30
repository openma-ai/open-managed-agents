export class OpenMAError extends Error {
  status: number;
  code: string;
  body: unknown;
  constructor(status: number, code: string, message: string, body?: unknown);
}

export interface SseFrame<T = unknown> {
  event: string;
  id: string | null;
  data: T;
}

export function parseSseStream<T = unknown>(response: Response): AsyncGenerator<SseFrame<T>, void, void>;

export interface OpenMAClientOptions {
  baseUrl: string;
  apiKey?: string;
  bearerToken?: string;
  workspaceId?: string;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}

export class OpenMAClient {
  readonly baseUrl: string;
  readonly auth: { session(): Promise<Record<string, unknown>> };
  readonly models: {
    list(query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[] }>;
    get(modelId: string): Promise<Record<string, unknown>>;
  };
  readonly agents: {
    list(query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[] }>;
    get(agentId: string): Promise<Record<string, unknown>>;
    create(body: Record<string, unknown>): Promise<Record<string, unknown>>;
    update(agentId: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    archive(agentId: string): Promise<Record<string, unknown>>;
    versions(agentId: string): Promise<{ data: Record<string, unknown>[] }>;
  };
  readonly sessions: {
    list(query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[] }>;
    get(sessionId: string): Promise<Record<string, unknown>>;
    create(body: Record<string, unknown>): Promise<Record<string, unknown>>;
    update(sessionId: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    archive(sessionId: string): Promise<Record<string, unknown>>;
    delete(sessionId: string): Promise<Record<string, unknown>>;
    listThreads(sessionId: string, query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[] }>;
    archiveThread(sessionId: string, threadId: string): Promise<Record<string, unknown>>;
    listEvents(sessionId: string, query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[]; next_page?: string | null }>;
    appendEvents(sessionId: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    streamEvents(sessionId: string, query?: Record<string, unknown>, signal?: AbortSignal): AsyncGenerator<SseFrame, void, void>;
    compact(sessionId: string, body?: Record<string, unknown>): Promise<Record<string, unknown>>;
    trajectory(sessionId: string, format?: "atif" | "oma"): Promise<Record<string, unknown>>;
    outcomes(sessionId: string): Promise<Record<string, unknown>>;
    listResources(sessionId: string): Promise<{ data: Record<string, unknown>[] }>;
    addResource(sessionId: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  readonly environments: {
    list(query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[] }>;
    get(envId: string): Promise<Record<string, unknown>>;
    create(body: Record<string, unknown>): Promise<Record<string, unknown>>;
    delete(envId: string): Promise<Record<string, unknown>>;
    planLayers(envId: string, body?: Record<string, unknown>): Promise<Record<string, unknown>>;
    createBuild(envId: string, body?: Record<string, unknown>): Promise<Record<string, unknown>>;
    materializeBuild(buildId: string): Promise<Record<string, unknown>>;
  };
  readonly vaults: {
    list(): Promise<{ data: Record<string, unknown>[] }>;
    create(body: Record<string, unknown>): Promise<Record<string, unknown>>;
    listCredentials(vaultId: string): Promise<{ data: Record<string, unknown>[] }>;
    upsertCredential(vaultId: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    deleteCredential(vaultId: string, credId: string): Promise<Record<string, unknown>>;
  };
  readonly memoryStores: {
    list(): Promise<{ data: Record<string, unknown>[] }>;
    create(body: Record<string, unknown>): Promise<Record<string, unknown>>;
    listMemories(storeId: string): Promise<{ data: Record<string, unknown>[] }>;
    putMemory(storeId: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    listVersions(storeId: string, memoryId: string): Promise<{ data: Record<string, unknown>[] }>;
    redactVersion(storeId: string, memoryId: string, versionId: string): Promise<Record<string, unknown>>;
  };
  readonly skills: {
    list(): Promise<{ data: Record<string, unknown>[] }>;
    create(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  readonly files: {
    list(): Promise<{ data: Record<string, unknown>[] }>;
    upload(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  readonly workflows: {
    list(query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[] }>;
    create(body: Record<string, unknown>): Promise<Record<string, unknown>>;
    get(runId: string): Promise<Record<string, unknown>>;
    cancel(runId: string): Promise<Record<string, unknown>>;
    complete(runId: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    ack(runId: string): Promise<Record<string, unknown>>;
  };
  readonly usage: {
    summary(query?: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  readonly bonds: {
    list(): Promise<{ data: Record<string, unknown>[] }>;
    upsert(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  readonly tunnels: {
    list(query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[]; next_page?: string | null }>;
    get(tunnelId: string): Promise<Record<string, unknown>>;
    create(body?: Record<string, unknown>): Promise<Record<string, unknown>>;
    archive(tunnelId: string): Promise<Record<string, unknown>>;
    revealToken(tunnelId: string): Promise<Record<string, unknown>>;
    rotateToken(tunnelId: string, body?: Record<string, unknown>): Promise<Record<string, unknown>>;
    verifyToken(tunnelId: string, tunnelToken: string): Promise<Record<string, unknown>>;
    listCertificates(tunnelId: string, query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[]; next_page?: string | null }>;
    getCertificate(tunnelId: string, certificateId: string): Promise<Record<string, unknown>>;
    createCertificate(tunnelId: string, caCertificatePem: string): Promise<Record<string, unknown>>;
    archiveCertificate(tunnelId: string, certificateId: string): Promise<Record<string, unknown>>;
  };
  readonly deployments: {
    list(query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[]; next_page?: string | null }>;
    get(deploymentId: string): Promise<Record<string, unknown>>;
    create(body: Record<string, unknown>): Promise<Record<string, unknown>>;
    update(deploymentId: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    pause(deploymentId: string): Promise<Record<string, unknown>>;
    unpause(deploymentId: string): Promise<Record<string, unknown>>;
    archive(deploymentId: string): Promise<Record<string, unknown>>;
    run(deploymentId: string): Promise<Record<string, unknown>>;
    tick(body?: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  readonly deploymentRuns: {
    list(query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[]; next_page?: string | null }>;
    get(runId: string): Promise<Record<string, unknown>>;
  };
  readonly dreams: {
    list(query?: Record<string, unknown>): Promise<{ data: Record<string, unknown>[]; next_page?: string | null }>;
    get(dreamId: string): Promise<Record<string, unknown>>;
    create(body: Record<string, unknown>): Promise<Record<string, unknown>>;
    run(dreamId: string): Promise<Record<string, unknown>>;
    cancel(dreamId: string): Promise<Record<string, unknown>>;
    archive(dreamId: string): Promise<Record<string, unknown>>;
  };
  readonly evals: {
    listRuns(): Promise<{ data: Record<string, unknown>[] }>;
    getRun(trialId: string): Promise<Record<string, unknown> | null>;
  };

  constructor(opts: OpenMAClientOptions);
  health(): Promise<Record<string, unknown>>;
  request<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<T>;
  stream<T = unknown>(path: string, signal?: AbortSignal): AsyncGenerator<SseFrame<T>, void, void>;
}

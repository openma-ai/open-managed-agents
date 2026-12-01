import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { SandboxTokenSession } from "@open-managed-agents/sandbox-gateway";
import type { R2EventMessage } from "@open-managed-agents/shared";
import { sandboxStorageRoutes } from "../src/routes/sandbox-storage";

type StoredObject = {
  bytes: Uint8Array;
  customMetadata: Record<string, string>;
  contentType: string;
  uploaded: Date;
};

function bucket(initial: Record<string, string>) {
  const values = new Map<string, StoredObject>(Object.entries(initial).map(([key, value]) => [key, {
    bytes: new TextEncoder().encode(value),
    customMetadata: {},
    contentType: "text/plain",
    uploaded: new Date("2026-01-01T00:00:00.000Z"),
  }]));
  const object = (key: string) => {
    const value = values.get(key);
    if (!value) return null;
    return {
      key,
      size: value.bytes.byteLength,
      etag: "etag",
      uploaded: value.uploaded,
      httpMetadata: { contentType: value.contentType },
      customMetadata: value.customMetadata,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(value.bytes);
          controller.close();
        },
      }),
    };
  };
  const port = {
    values,
    async head(key: string) { return object(key); },
    async get(key: string, options?: { range?: { offset?: number; length?: number } }) {
      const result = object(key);
      if (!result || !options?.range) return result;
      const value = values.get(key)!;
      const offset = options.range.offset ?? 0;
      const end = options.range.length === undefined ? value.bytes.length : offset + options.range.length;
      const bytes = value.bytes.slice(offset, end);
      return { ...result, size: bytes.length, body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } }) };
    },
    async put(key: string, body: ReadableStream<Uint8Array>, options?: { customMetadata?: Record<string, string>; httpMetadata?: { contentType?: string } }) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      values.set(key, {
        bytes,
        customMetadata: options?.customMetadata ?? {},
        contentType: options?.httpMetadata?.contentType ?? "application/octet-stream",
        uploaded: new Date(),
      });
      return object(key);
    },
    async delete(key: string) { values.delete(key); },
    async list(options: { prefix?: string; delimiter?: string } = {}) {
      const prefix = options.prefix ?? "";
      const objects: ReturnType<typeof object>[] = [];
      const delimitedPrefixes = new Set<string>();
      for (const key of values.keys()) {
        if (!key.startsWith(prefix)) continue;
        const remainder = key.slice(prefix.length);
        const slash = remainder.indexOf("/");
        if (slash >= 0 && options.delimiter === "/") delimitedPrefixes.add(`${prefix}${remainder.slice(0, slash + 1)}`);
        else if (object(key)) objects.push(object(key));
      }
      return { objects, delimitedPrefixes: [...delimitedPrefixes], truncated: false, cursor: "" };
    },
  };
  return port;
}

const session = {
  workspaceId: "tenant",
  sessionId: "sess",
  archivedAt: null,
  environmentId: "env",
  vaultIds: [],
  agent: { id: "agent", version: 1 },
  skills: [{ skillId: "skill-demo", version: "1" }],
  fileIds: [],
  memoryStores: [{ memoryStoreId: "store", access: "read_write" as const }],
} satisfies SandboxTokenSession;

function appFor(storage: ReturnType<typeof bucket>, sent: R2EventMessage[] = [], manifest: string | null = null) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("tenant_id", "tenant");
    c.set("sandbox_session", session);
    c.set("services", { kv: { get: async (key: string) => key === "t:tenant:skillver:skill-demo:1" ? manifest : null } });
    await next();
  });
  app.route("/v1/oma/storage", sandboxStorageRoutes);
  return { app, env: { FILES_BUCKET: storage, MEMORY_BUCKET: storage, MEMORY_QUEUE: { send: async (event: R2EventMessage) => { sent.push(event); } } } };
}

describe("sandbox storage gateway", () => {
  it("returns entries relative to the requested directory", async () => {
    const storage = bucket({ "store/dir/a.txt": "a", "store/dir/b.txt": "b", "store/root.txt": "r" });
    const { app, env } = appFor(storage);
    const response = await app.request("/v1/oma/storage/sessions/sess/objects/memory/store?prefix=dir", {}, env);
    expect(response.status).toBe(200);
    expect((await response.json()).entries).toMatchObject([
      { path: "a.txt", is_dir: false },
      { path: "b.txt", is_dir: false },
    ]);
  });

  it("persists SetModTime metadata through the File API", async () => {
    const storage = bucket({ "store/a.txt": "a" });
    const { app, env } = appFor(storage);
    const response = await app.request("/v1/oma/storage/sessions/sess/objects/memory/store/a.txt", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mod_time: "2026-02-03T04:05:06.000Z" }),
    }, env);
    expect(response.status).toBe(204);
    expect((await storage.head("store/a.txt"))?.customMetadata).toEqual({
      oma_mod_time: "2026-02-03T04:05:06.000Z",
      actor_type: "agent_session",
      actor_id: "sess",
    });
    const listing = await app.request("/v1/oma/storage/sessions/sess/objects/memory/store?prefix=", {}, env);
    const listingBody = await listing.json();
    expect(listing.status, JSON.stringify(listingBody)).toBe(200);
    expect(listingBody.entries).toMatchObject([{ path: "a.txt", mod_time: "2026-02-03T04:05:06.000Z" }]);
  });

  it("attributes direct Memory Store writes to the sandbox session", async () => {
    const storage = bucket({});
    const sent: R2EventMessage[] = [];
    const { app, env } = appFor(storage, sent);
    const response = await app.request("/v1/oma/storage/sessions/sess/objects/memory/store/a.txt", {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "from agent",
    }, env);
    expect(response.status).toBe(204);
    expect((await storage.head("store/a.txt"))?.customMetadata).toMatchObject({
      actor_type: "agent_session",
      actor_id: "sess",
    });
    expect(sent).toMatchObject([{ action: "PutObject", object: { key: "store/a.txt" }, actor: { type: "agent_session", id: "sess" } }]);
  });

  it("serves rclone-style single byte ranges", async () => {
    const storage = bucket({ "store/a.txt": "0123456789" });
    const { app, env } = appFor(storage);
    const response = await app.request("/v1/oma/storage/sessions/sess/objects/memory/store/a.txt", { headers: { range: "bytes=2-5" } }, env);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(await response.text()).toBe("2345");
  });

  it("rejects unsatisfiable ranges with rclone-compatible metadata", async () => {
    const storage = bucket({ "store/a.txt": "0123456789" });
    const { app, env } = appFor(storage);
    const response = await app.request("/v1/oma/storage/sessions/sess/objects/memory/store/a.txt", { headers: { range: "bytes=20-" } }, env);
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */10");
  });
});


describe("sandbox skills storage", () => {
  const base = "/v1/oma/storage/sessions/sess/objects/skills/skill-demo/1";
  const manifest = JSON.stringify({
    version: "1",
    created_at: "2026-01-01T00:00:00.000Z",
    files: [{ filename: "SKILL.md", size_bytes: 5 }, { filename: "ref/a%20.bin", size_bytes: 10 }],
  });
  const make = (metadata: string | null = manifest) => {
    const storage = bucket({
      "t/tenant/skills/skill-demo/1/SKILL.md": "entry",
      "t/tenant/skills/skill-demo/1/ref/a%20.bin": "0123456789",
      "t/tenant/skills/skill-demo/1/internal.txt": "not in the manifest",
    });
    const { app, env } = appFor(storage, [], metadata);
    return (path: string, init?: RequestInit) => app.request(path, init, env);
  };

  it("lists manifest metadata only, relative to the requested directory", async () => {
    const request = make();
    const root = await request(base + "?prefix=");
    expect(root.status).toBe(200);
    expect((await root.json()).entries).toMatchObject([
      { path: "SKILL.md", is_dir: false, size: 5 },
      { path: "ref", is_dir: true, size: -1 },
    ]);
    const nested = await request(base + "?prefix=ref");
    expect((await nested.json()).entries).toMatchObject([{ path: "a%20.bin", is_dir: false, size: 10 }]);
    const rooted = await request(base + "/ref?prefix=");
    expect(rooted.status).toBe(200);
    expect(await rooted.json()).toEqual(await (await request(base + "?prefix=ref")).json());
    expect((await request(base + "/unknown?prefix=")).status).toBe(404);
    expect((await request(base + "/ref?prefix=..")).status).toBe(400);
  });

  it("serves HEAD, a whole member, and one byte range without downloading the ZIP", async () => {
    const request = make();
    const member = base + "/ref/a%2520.bin";
    const head = await request(member, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("10");
    expect(await head.text()).toBe("");
    expect(await (await request(member)).text()).toBe("0123456789");
    const part = await request(member, { headers: { Range: "bytes=2-4" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await part.text()).toBe("234");
    const invalid = await request(member, { headers: { Range: "bytes=10-" } });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toBe("bytes */10");
  });

  it("requires exact grants, denies writes, and ignores client semantic hints", async () => {
    const request = make();
    const headers = { "X-OMA-Storage-Semantic": "files" };
    expect((await request(base.replace("/1", "/2") + "?prefix=", { headers })).status).toBe(403);
    expect((await request(base.replace("/sess/", "/other/") + "?prefix=", { headers })).status).toBe(403);
    for (const method of ["PUT", "POST", "PATCH", "DELETE"]) {
      expect((await request(base + "/SKILL.md", { method, headers })).status).toBe(403);
    }
    expect((await request(base + "/internal.txt")).status).toBe(404);
    expect((await make(null)(base + "/SKILL.md")).status).toBe(404);
    expect((await make("{}")(base + "?prefix=")).status).toBe(500);
  });
});

import { describe, expect, it } from "vitest";
import { InMemoryBlobStore } from "@open-managed-agents/blob-store";

import { BOXRUN_KEEP_ALIVE_MS, createNodeBoxRunSessionAdapter } from "../src/boxrun-session-adapter";
import {
  CLOUDFLARE_BRIDGE_KEEP_ALIVE_MS,
  createNodeCloudflareBridgeSessionAdapter,
} from "../src/cloudflare-bridge-session-adapter";
import { DAYTONA_KEEP_ALIVE_MS, createNodeDaytonaSessionAdapter } from "../src/daytona-session-adapter";
import {
  createNodeGroundboxSessionAdapter,
  defaultGroundboxLeaseMs,
} from "../src/groundbox-session-adapter";
import { LITEBOX_KEEP_ALIVE_MS, createNodeLiteBoxSessionAdapter } from "../src/litebox-session-adapter";
import {
  createNodeSpritesSessionAdapter,
  defaultSpritesLeaseMs,
} from "../src/sprites-session-adapter";

describe("Node Sandbox SDK v2 session adapters (Wave 1 migrated providers)", () => {
  it("composes groundbox with lease validation and catalog image fallback", () => {
    const idleMs = 15 * 60_000;
    const adapter = createNodeGroundboxSessionAdapter({ GROUNDBOX_API_KEY: "gbx_1" }, idleMs);
    expect(adapter.adapter.name).toBe("groundbox");
    expect(adapter.image(undefined)).toBe("groundbox-default");
    expect(adapter.image({ alias: "py", reference: "python:3.12" })).toBe("python:3.12");
    expect(adapter.keepAliveMs).toBe(Math.floor(defaultGroundboxLeaseMs(idleMs) / 3));

    expect(() => createNodeGroundboxSessionAdapter(
      { GROUNDBOX_API_KEY: "gbx_1", GROUNDBOX_TIMEOUT_MINUTES: "5" },
      idleMs,
    )).toThrow(/GROUNDBOX_TIMEOUT_MINUTES/);
  });

  it("composes sprites with fixed preinstalled image and lease validation", () => {
    const idleMs = 15 * 60_000;
    const adapter = createNodeSpritesSessionAdapter({ SPRITES_TOKEN: "tok", SPRITES_API_URL: "https://sprites.test" }, idleMs);
    expect(adapter.adapter.name).toBe("sprites");
    expect(adapter.image(undefined)).toBe("sprites:preinstalled");
    expect(() => adapter.image({ alias: "other", reference: "ubuntu:24.04" })).toThrow(/sprites/i);
    expect(adapter.keepAliveMs).toBe(Math.floor(defaultSpritesLeaseMs(idleMs) / 3));

    expect(() => createNodeSpritesSessionAdapter({ SPRITES_LEASE_TTL_MS: "0" }, idleMs))
      .toThrow(/SPRITES_LEASE_TTL_MS/);
    expect(() => createNodeSpritesSessionAdapter({ SPRITES_LEASE_TTL_MS: "1000" }, idleMs))
      .toThrow(/SPRITES_LEASE_TTL_MS/);
  });

  it("composes cloudflare-bridge and enforces HTTPS and fixed image", () => {
    const blobs = new InMemoryBlobStore();
    expect(() => createNodeCloudflareBridgeSessionAdapter({}, blobs)).toThrow(/requires CLOUDFLARE_SANDBOX_BRIDGE_URL/);
    expect(() => createNodeCloudflareBridgeSessionAdapter({
      CLOUDFLARE_SANDBOX_BRIDGE_URL: "http://insecure.example",
      CLOUDFLARE_SANDBOX_BRIDGE_KEY: "k",
      CLOUDFLARE_SANDBOX_BRIDGE_IMAGE: "img:fixed",
    }, blobs)).toThrow(/HTTPS without credentials/);
    expect(() => createNodeCloudflareBridgeSessionAdapter({
      CLOUDFLARE_SANDBOX_BRIDGE_URL: "https://user:pass@bridge.example",
      CLOUDFLARE_SANDBOX_BRIDGE_KEY: "k",
      CLOUDFLARE_SANDBOX_BRIDGE_IMAGE: "img:fixed",
    }, blobs)).toThrow(/HTTPS without credentials/);
    expect(() => createNodeCloudflareBridgeSessionAdapter({
      CLOUDFLARE_SANDBOX_BRIDGE_URL: "https://bridge.example",
      CLOUDFLARE_SANDBOX_BRIDGE_KEY: "k",
      CLOUDFLARE_SANDBOX_BRIDGE_IMAGE: "img:fixed",
      SANDBOX_IMAGE: "img:override",
    }, blobs)).toThrow(/fixed deployment image/);

    const adapter = createNodeCloudflareBridgeSessionAdapter({
      CLOUDFLARE_SANDBOX_BRIDGE_URL: "https://bridge.example",
      CLOUDFLARE_SANDBOX_BRIDGE_KEY: "k",
      CLOUDFLARE_SANDBOX_BRIDGE_IMAGE: "img:fixed",
    }, blobs);
    expect(adapter.adapter.name).toBe("cloudflare-sandbox-bridge");
    expect(adapter.keepAliveMs).toBe(CLOUDFLARE_BRIDGE_KEEP_ALIVE_MS);
    expect(adapter.image(undefined)).toBe("img:fixed");
    expect(adapter.image({ alias: "same", reference: "img:fixed" })).toBe("img:fixed");
    expect(() => adapter.image({ alias: "other", reference: "img:other" })).toThrow(/fixed deployment image/);
  });

  it("composes litebox with optional image, cpu/memory, jailer, and homeDir", () => {
    const adapter = createNodeLiteBoxSessionAdapter({
      SANDBOX_IMAGE: "custom:1",
      LITEBOX_CPUS: "2",
      LITEBOX_MEMORY_MIB: "2048",
      LITEBOX_HOME_DIR: "/tmp/boxlite-home",
      LITEBOX_JAILER: "0",
    }, "/tmp/scratch");
    expect(adapter.adapter.name).toBe("litebox");
    expect(adapter.keepAliveMs).toBe(LITEBOX_KEEP_ALIVE_MS);
    expect(adapter.image(undefined)).toBe("custom:1");
    expect(adapter.image({ alias: "env", reference: "env:2" })).toBe("env:2");
  });

  it("composes boxrun with BOXRUN_URL validation and image resolution", () => {
    expect(() => createNodeBoxRunSessionAdapter({})).toThrow(/BOXRUN_URL/);
    const adapter = createNodeBoxRunSessionAdapter({
      BOXRUN_URL: "http://127.0.0.1:8080/v1/default",
      SANDBOX_IMAGE: "boxrun:custom",
    });
    expect(adapter.adapter.name).toBe("boxrun");
    expect(adapter.keepAliveMs).toBe(BOXRUN_KEEP_ALIVE_MS);
    expect(adapter.image(undefined)).toBe("boxrun:custom");
    expect(adapter.image({ alias: "env", reference: "env:3" })).toBe("env:3");
  });

  it("composes daytona with DAYTONA_API_KEY validation and image resolution", () => {
    expect(() => createNodeDaytonaSessionAdapter({})).toThrow(/DAYTONA_API_KEY/);
    const adapter = createNodeDaytonaSessionAdapter({
      DAYTONA_API_KEY: "dtn_test",
      DAYTONA_API_URL: "https://daytona.example",
      SANDBOX_IMAGE: "daytona:custom",
    });
    expect(adapter.adapter.name).toBe("daytona");
    expect(adapter.keepAliveMs).toBe(DAYTONA_KEEP_ALIVE_MS);
    expect(adapter.image(undefined)).toBe("daytona:custom");
    expect(adapter.image({ alias: "env", reference: "env:4" })).toBe("env:4");
    expect(adapter.adapter.lifecycle.snapshotEnvironment).toBeUndefined();
    expect(adapter.adapter.native).toBeUndefined();
  });
});

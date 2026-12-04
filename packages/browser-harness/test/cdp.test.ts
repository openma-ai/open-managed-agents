import { describe, expect, it, vi } from "vitest";
import { createCdpBrowserHarness } from "../src/cdp";
import type { BrowserPage } from "../src/index";

describe("createCdpBrowserHarness", () => {
  it("attaches to the browser-level CDP endpoint and creates a fresh page", async () => {
    const page = { url: () => "about:blank" } as unknown as BrowserPage;
    const context = { newPage: vi.fn(async () => page) };
    const browser = {
      newContext: vi.fn(async () => context),
      close: vi.fn(async () => undefined),
    };
    const connect = vi.fn(async () => browser);
    const harness = createCdpBrowserHarness({
      url: "wss://browser.example.test/connect/example?token=secret",
      connect,
    });

    const session = await harness.launch();
    expect(await session.page()).toBe(page);
    expect(connect).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledWith(
      "wss://browser.example.test/connect/example?token=secret",
    );
    expect(browser.newContext).toHaveBeenCalledOnce();
    expect(context.newPage).toHaveBeenCalledOnce();

    await session.close();
    expect(browser.close).toHaveBeenCalledOnce();
  });
});

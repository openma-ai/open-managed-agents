import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setActiveTenantId } from "../../lib/api";
import { server } from "../../mocks/server";
import { FilesPanel } from "./Panels";

const base = "/v1/sessions/s_demo/outputs";
const filename = "résumé #2+%.bin";
const save = vi.fn();
const create = vi.fn(() => "blob:test");
const revoke = vi.fn();

beforeEach(() => {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    save(this.href, this.download);
  });
  server.use(http.get(base, () => HttpResponse.json({
    data: [{ filename, size_bytes: 3, media_type: "application/octet-stream", uploaded_at: "2026-01-01" }],
  })));
});

afterEach(() => {
  setActiveTenantId(null);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each(["tn_second", null])("downloads the original bytes using active tenant %s", async tenant => {
  setActiveTenantId(tenant);
  let received: Request | undefined;
  server.use(http.get(base + "/:name", ({ request }) => {
    received = request;
    return HttpResponse.arrayBuffer(new Uint8Array([255, 0, 42]).buffer);
  }));
  render(<FilesPanel sessionId="s_demo" onClose={() => {}} />);
  fireEvent.click(await screen.findByRole("button", { name: filename }));
  await waitFor(() => expect(save).toHaveBeenCalledWith("blob:test", filename));
  expect(received?.headers.get("x-active-tenant")).toBe(tenant);
  expect(new URL(received!.url).pathname).toBe(base + "/" + encodeURIComponent(filename));
  const file = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob;
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([255, 0, 42]));
  await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:test"));
});

it("never saves the error response and allows a retry", async () => {
  server.use(http.get(base + "/:name", () => HttpResponse.json({ error: "Output not found" }, { status: 404 })));
  render(<FilesPanel sessionId="s_demo" onClose={() => {}} />);
  const button = await screen.findByRole("button", { name: filename });
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("Output not found");
  expect(create).not.toHaveBeenCalled();
  expect(button).toBeEnabled();
  server.use(http.get(base + "/:name", () => HttpResponse.text("ok")));
  fireEvent.click(button);
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(screen.queryByRole("alert")).toBeNull();
});

it("does not start a second download while the first request is pending", async () => {
  let requests = 0;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  server.use(http.get(base + "/:name", async () => {
    requests++;
    await wait;
    return HttpResponse.text("one");
  }));
  render(<FilesPanel sessionId="s_demo" onClose={() => {}} />);
  const button = await screen.findByRole("button", { name: filename });
  fireEvent.click(button);
  try {
    expect(button).toBeDisabled();
    fireEvent.click(button);
  } finally {
    release();
  }
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(requests).toBe(1);
});

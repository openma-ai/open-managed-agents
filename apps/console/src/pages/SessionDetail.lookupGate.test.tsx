import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { ApiError, shouldSilenceApiErrorToast } from "../lib/api";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", async (orig) => {
  const actual = await orig<typeof import("sonner")>();
  return { ...actual, toast: Object.assign(vi.fn(), { ...actual.toast, error: toastError }) };
});

const managedApi = vi.hoisted(() => ({
  sessions: {
    retrieve: vi.fn(),
    events: { list: vi.fn(), stream: vi.fn(), send: vi.fn() },
    threads: { list: vi.fn() },
  },
  agents: { retrieve: vi.fn(async () => ({ metadata: {} })) },
  environments: { retrieve: vi.fn(async () => ({ id: "env_1", name: "Env" })) },
  vaults: { retrieve: vi.fn(async (id: string) => ({ id, display_name: id })) },
}));
vi.mock("../lib/useManagedApi", () => ({ useManagedApi: () => managedApi }));

vi.mock("../lib/api", async (orig) => {
  const actual = await orig<typeof import("../lib/api")>();
  const api = vi.fn(async () => ({ data: [] }));
  const apiRaw = vi.fn(async () => new Response("{}", { status: 200 }));
  const apiStream = vi.fn();
  return { ...actual, useApi: () => ({ api, apiRaw, apiStream }) };
});

import { SessionDetail } from "./SessionDetail";
import { I18nProvider } from "../i18n";

function mount(id: string) {
  return render(
    <I18nProvider>
      <MemoryRouter initialEntries={[`/sessions/${id}`]}>
        <Routes><Route path="/sessions/:id" element={<SessionDetail />} /></Routes>
      </MemoryRouter>
    </I18nProvider>,
  );
}

function never<T>() { return new Promise<T>(() => {}); }
function openedStream() {
  return { [Symbol.asyncIterator]: () => ({ next: () => never<IteratorResult<never>>() }) };
}

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

describe("SessionDetail gates history/stream/threads on the session lookup", () => {
  it("404: renders only the not-found view; no events/threads fetch, no toasts", async () => {
    managedApi.sessions.retrieve.mockRejectedValue(
      new ApiError({ status: 404, code: "not_found_error", message: "Session sesn_x was not found" }),
    );
    mount("sesn_x");
    await screen.findByTestId("session-not-found");
    await new Promise((r) => setTimeout(r, 20));
    expect(managedApi.sessions.events.list).not.toHaveBeenCalled();
    expect(managedApi.sessions.events.stream).not.toHaveBeenCalled();
    expect(managedApi.sessions.threads.list).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(screen.queryByText(/Send a message to start/)).toBeNull();
  });

  it("valid id: starts history, stream and threads once the session resolves", async () => {
    managedApi.sessions.retrieve.mockResolvedValue({
      id: "session_ok", status: "idle", agent: { id: "agent_1", metadata: {} },
      created_at: "2026-10-31T00:00:00Z", metadata: {},
    });
    managedApi.sessions.events.list.mockResolvedValue({ data: [], next_page: null });
    managedApi.sessions.events.stream.mockResolvedValue(openedStream());
    managedApi.sessions.threads.list.mockResolvedValue({ data: [] });
    let open!: (stream: ReturnType<typeof openedStream>) => void;
    managedApi.sessions.events.stream.mockReturnValue(new Promise(resolve => { open = resolve; }));
    mount("session_ok");
    await waitFor(() => expect(managedApi.sessions.events.stream).toHaveBeenCalledTimes(1));
    expect(managedApi.sessions.events.list).not.toHaveBeenCalled();
    open(openedStream());
    await waitFor(() => expect(managedApi.sessions.events.list).toHaveBeenCalledTimes(1));
    expect(managedApi.sessions.events.stream).toHaveBeenCalledTimes(1);
    expect(managedApi.sessions.threads.list).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("session-not-found")).toBeNull();
  });

  it.each([500, 403])("%i on lookup keeps existing behavior: still loads history/stream/threads", async (status) => {
    managedApi.sessions.retrieve.mockRejectedValue(new ApiError({ status, code: "api_error", message: "boom" }));
    managedApi.sessions.events.list.mockResolvedValue({ data: [], next_page: null });
    managedApi.sessions.events.stream.mockResolvedValue(openedStream());
    managedApi.sessions.threads.list.mockResolvedValue({ data: [] });
    mount("session_err");
    await waitFor(() => expect(managedApi.sessions.events.list).toHaveBeenCalled());
    expect(managedApi.sessions.events.stream).toHaveBeenCalled();
    expect(managedApi.sessions.threads.list).toHaveBeenCalled();
    expect(screen.queryByTestId("session-not-found")).toBeNull();
  });

  it("submits a canonical streamed custom call while the Session remains running", async () => {
    managedApi.sessions.retrieve.mockResolvedValue({
      id: "session_live", status: "running", agent: { id: "agent_1", metadata: {} },
      created_at: "2026-11-12T00:00:00Z", metadata: {},
    });
    managedApi.sessions.events.list.mockResolvedValue({ data: [], next_page: null });
    managedApi.sessions.threads.list.mockResolvedValue({ data: [] });
    managedApi.sessions.events.stream.mockResolvedValue({ async *[Symbol.asyncIterator]() {
      yield { type: "agent.custom_tool_use", id: "live-call", name: "approve", input: { ticket: 1 }, processed_at: "2026-11-12T00:00:01Z" };
      await never();
    } });
    managedApi.sessions.events.send.mockResolvedValue({ data: [{
      id: "receipt", type: "user.custom_tool_result", custom_tool_use_id: "live-call",
      content: [{ type: "text", text: "approved" }], processed_at: "2026-11-12T00:00:02Z",
    }] });
    // jsdom does not implement the browser resize API used by the transcript.
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    mount("session_live");
    fireEvent.change(await screen.findByLabelText("Result for approve"), { target: { value: "approved" } });
    fireEvent.click(screen.getByText("Submit result"));
    await waitFor(() => expect(managedApi.sessions.events.send).toHaveBeenCalledWith("session_live", {
      events: [{ type: "user.custom_tool_result", custom_tool_use_id: "live-call", content: [{ type: "text", text: "approved" }] }],
    }));
    await waitFor(() => expect(screen.queryByText("Submit result")).toBeNull());
  });

  it("recovers a missing live interrupt before its idle event without reloading the page", async () => {
    const input = { type: "user.message", id: "ask", content: [{ type: "text", text: "Run the check" }] };
    const call = { type: "agent.tool_use", id: "call", name: "bash", input: { command: "sleep 6" } };
    const stop = { type: "user.interrupt", id: "stop" };
    const idle = { type: "session.status_idle", id: "closed", stop_reason: { type: "end_turn" } };
    const stamp = (e: object) => ({ ...e, processed_at: "2026-11-12T00:00:01Z" });
    managedApi.sessions.retrieve.mockResolvedValue({
      id: "session_stop", status: "running", agent: { id: "agent_1", metadata: {} },
      created_at: "2026-11-12T00:00:00Z", metadata: {},
    });
    managedApi.sessions.threads.list.mockResolvedValue({ data: [] });
    managedApi.sessions.events.list.mockImplementation(async (_id, params) => ({
      data: params.order === "desc" ? [idle, stop, call, input].map(stamp) : [],
    }));
    managedApi.sessions.events.stream.mockResolvedValue({ async *[Symbol.asyncIterator]() {
      for (const event of [input, call, idle]) yield stamp(event);
      await never();
    } });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    mount("session_stop");
    fireEvent.click(await screen.findByRole("tab", { name: "Trace" }));
    await waitFor(() => expect(screen.getByRole("tree")).toHaveTextContent("turn interrupted"));
    expect(managedApi.sessions.events.list).toHaveBeenCalledTimes(2);
  });

  it("silences the toast only for a 404 on GET /v1/sessions/:id", () => {
    expect(shouldSilenceApiErrorToast("/v1/sessions/sesn_x", 404)).toBe(true);
    expect(shouldSilenceApiErrorToast("/v1/oma/sessions/sesn_x/trajectory", 404)).toBe(true);
    expect(shouldSilenceApiErrorToast("/v1/oma/sessions/sesn_x/events", 404)).toBe(false);
    expect(shouldSilenceApiErrorToast("/v1/sessions/sesn_x", 500)).toBe(false);
    expect(shouldSilenceApiErrorToast("/v1/sessions/sesn_x", 403)).toBe(false);
    expect(shouldSilenceApiErrorToast("/v1/sessions/sesn_x/events?limit=100", 404)).toBe(false);
    expect(shouldSilenceApiErrorToast("/v1/sessions/sesn_x/threads?limit=100", 404)).toBe(false);
  });
});

describe("SessionDetail processed mid-turn input", () => {
  const user = (id: string, text: string, processed_at: string | null) => ({
    type: "user.message", id, processed_at, content: [{ type: "text", text }],
  });
  const at = "2026-11-01T01:00:00Z";
  const first = user("one", "First request", at);
  const running = { type: "session.status_running", id: "running", processed_at: at };
  const next = user("two", "Use the shorter version", at);
  const answer = { type: "agent.message", id: "reply", processed_at: at, content: [{ type: "text", text: "Short reply" }] };
  const idle = { type: "session.status_idle", id: "idle", processed_at: at };

  async function replay(rows: { type: string; processed_at: string | null }[], status = "idle") {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    managedApi.sessions.retrieve.mockResolvedValue({ id: "s", status, created_at: at, agent: { id: "a", metadata: {} }, metadata: {} });
    managedApi.sessions.threads.list.mockResolvedValue({ data: [] });
    const data = rows.map((row, index) => ({
      ...row, processed_at: row.processed_at && new Date(Date.parse(at) + index * 100).toISOString(),
    }));
    managedApi.sessions.events.list.mockResolvedValue({ data, next_page: null });
    managedApi.sessions.events.stream.mockReturnValue(openedStream());
    mount("s");
    await screen.findByText("First request");
    return screen.getByRole("log");
  }

  it("restores the consumed message before its answer without a transient steer notification", async () => {
    const log = await replay([first, running, next, answer, idle]);
    expect(log.textContent).toMatch(/First request.*Use the shorter version.*Short reply/s);
    expect(screen.getAllByText("Use the shorter version")).toHaveLength(1);
    expect(screen.queryByRole("list", { name: "1 queued" })).toBeNull();
    expect(log.querySelectorAll("[data-session-turn-status]")).toHaveLength(1);
  });

  it("keeps genuinely unprocessed input in the queue while running", async () => {
    const log = await replay([first, running, { ...next, processed_at: null }], "running");
    expect(log).not.toHaveTextContent("Use the shorter version");
    expect(screen.getByRole("list", { name: "1 queued" })).toHaveTextContent("Use the shorter version");
  });

  it("opens a separate turn after idle", async () => {
    const log = await replay([first, running, answer, idle, next], "running");
    expect(log.textContent).toMatch(/Short reply.*Use the shorter version/s);
    expect(log.querySelectorAll("[data-session-turn-status]")).toHaveLength(2);
  });
});

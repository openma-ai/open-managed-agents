import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";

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
const at = (n: number) => new Date(1800000000000 + n * 1000).toISOString();

function setupBaseSession(id = "s_stream", threads: Array<Record<string, unknown>> = []) {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.setItem("oma-locale", "en");
  managedApi.sessions.retrieve.mockResolvedValue({
    id,
    status: "idle",
    agent: { id: "agent_1", metadata: {} },
    created_at: at(0),
    metadata: {},
  });
  managedApi.sessions.threads.list.mockResolvedValue({ data: threads });
  managedApi.sessions.events.list.mockResolvedValue({ data: [], next_page: null });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("SessionDetail streaming preview, reconciliation, and failure cleanup", () => {
  it("merges multi-index deltas cleanly, reconciles with canonical agent.message without duplicating, and ignores late deltas", async () => {
    setupBaseSession("s_reconcile");
    let releaseCanonical!: () => void;
    let releaseLate!: () => void;
    const waitCanonical = new Promise<void>((r) => { releaseCanonical = r; });
    const waitLate = new Promise<void>((r) => { releaseLate = r; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "u1", type: "user.message", content: [{ type: "text", text: "Explain" }], processed_at: at(1) };
        yield { id: "r1", type: "session.status_running", processed_at: at(2) };
        yield { id: "req_1", type: "span.model_request_start", processed_at: at(3) };
        yield { type: "event_start", event: { id: "m1", type: "agent.message" } };
        yield { type: "event_delta", event_id: "m1", delta: { type: "content_delta", index: 0, content: { type: "text", text: "BlockZeroA " } } };
        yield { type: "event_delta", event_id: "m1", delta: { type: "content_delta", index: 1, content: { type: "text", text: "BlockOneA" } } };
        yield { type: "event_delta", event_id: "m1", delta: { type: "content_delta", index: 0, content: { type: "text", text: "BlockZeroB" } } };
        await waitCanonical;
        yield {
          id: "m1",
          type: "agent.message",
          content: [
            { type: "text", text: "Canonical block zero" },
            { type: "text", text: "Canonical block one" },
          ],
          processed_at: at(4),
        };
        yield {
          id: "end_1",
          type: "span.model_request_end",
          model_request_start_id: "req_1",
          is_error: false,
          model_usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          processed_at: at(5),
        };
        yield { id: "i1", type: "session.status_idle", stop_reason: { type: "end_turn" }, processed_at: at(6) };
        await waitLate;
        // Late delta and duplicate event_start after canonical reconciliation must not resurrect preview or pollute history.
        yield { type: "event_delta", event_id: "m1", delta: { type: "content_delta", index: 0, content: { type: "text", text: "GHOST_LATE_DELTA" } } };
        yield { type: "event_start", event: { id: "m1", type: "agent.message" } };
        yield { type: "event_delta", event_id: "m1", delta: { type: "content_delta", index: 0, content: { type: "text", text: "GHOST_ZOMBIE" } } };
        await never();
      },
    });

    mount("s_reconcile");
    await screen.findByText(/BlockZeroA BlockZeroB/);
    expect(screen.getByText(/BlockOneA/)).toBeInTheDocument();

    releaseCanonical();
    await screen.findByText(/Canonical block zero/);
    expect(screen.getByText(/Canonical block one/)).toBeInTheDocument();
    // Preview text replaced cleanly without duplication.
    expect(screen.queryByText(/BlockZeroA/)).toBeNull();
    expect(screen.getAllByText(/Canonical block zero/)).toHaveLength(1);

    releaseLate();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/GHOST_LATE_DELTA/)).toBeNull();
    expect(screen.queryByText(/GHOST_ZOMBIE/)).toBeNull();

    // Ephemeral late frames must not have entered canonical event history (Trace count).
    fireEvent.click(screen.getByRole("tab", { name: "Trace" }));
    await waitFor(() => expect(screen.getByText("6 events")).toBeInTheDocument());
  });

  it("closes ghost preview on failed span.model_request_end (no buffered event) and recovers cleanly on retry", async () => {
    setupBaseSession("s_fail_retry");
    let failAttempt!: () => void;
    let recoverAttempt!: () => void;
    const waitFail = new Promise<void>((r) => { failAttempt = r; });
    const waitRecover = new Promise<void>((r) => { recoverAttempt = r; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "u1", type: "user.message", content: [{ type: "text", text: "Compute" }], processed_at: at(1) };
        yield { id: "r1", type: "session.status_running", processed_at: at(2) };
        yield { id: "req_1", type: "span.model_request_start", processed_at: at(3) };
        yield { type: "event_start", event: { id: "m_fail", type: "agent.message" } };
        yield { type: "event_delta", event_id: "m_fail", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Partial ghost attempt one" } } };
        await waitFail;
        // CMA contract: failed model request emits NO buffered agent.message — terminal span.model_request_end closes preview.
        yield {
          id: "end_1",
          type: "span.model_request_end",
          model_request_start_id: "req_1",
          is_error: true,
          model_usage: { input_tokens: 5, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          processed_at: at(4),
        };
        yield {
          id: "err_1",
          type: "session.error",
          error: { type: "model_rate_limited_error", message: "HTTP 429 retry", retry_status: { type: "retrying" } },
          processed_at: at(5),
        };
        yield { id: "rs_1", type: "session.status_rescheduled", processed_at: at(6) };
        // Late stale delta from attempt 1 must stay closed.
        yield { type: "event_delta", event_id: "m_fail", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Resurrected ghost" } } };
        await waitRecover;
        yield { id: "r2", type: "session.status_running", processed_at: at(7) };
        yield { id: "req_2", type: "span.model_request_start", processed_at: at(8) };
        yield { type: "event_start", event: { id: "m_ok", type: "agent.message" } };
        yield { type: "event_delta", event_id: "m_ok", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Clean recovered answer" } } };
        yield {
          id: "m_ok",
          type: "agent.message",
          content: [{ type: "text", text: "Clean recovered answer" }],
          processed_at: at(9),
        };
        yield {
          id: "end_2",
          type: "span.model_request_end",
          model_request_start_id: "req_2",
          is_error: false,
          model_usage: { input_tokens: 5, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          processed_at: at(10),
        };
        yield { id: "i1", type: "session.status_idle", stop_reason: { type: "end_turn" }, processed_at: at(11) };
        await never();
      },
    });

    mount("s_fail_retry");
    await screen.findByText(/Partial ghost attempt one/);

    failAttempt();
    await screen.findByText(/^Rescheduling$/i);
    await waitFor(() => expect(screen.queryByText(/Partial ghost attempt one/)).toBeNull());
    expect(screen.queryByText(/Resurrected ghost/)).toBeNull();
    expect(screen.queryByText(/^Idle$/i)).toBeNull();

    recoverAttempt();
    await screen.findByText(/Clean recovered answer/);
    await screen.findByText(/^Idle$/i);
    expect(screen.queryByText(/Partial ghost attempt one/)).toBeNull();
    expect(screen.getAllByText(/Clean recovered answer/)).toHaveLength(1);
  });

  it("isolates child-thread span.model_request_end and session.error so primary preview and Running status stay intact", async () => {
    setupBaseSession("s_threads", [
      { id: "sthr_child", parent_thread_id: "sthr_primary", agent: { name: "Researcher" } },
    ]);
    let failChild!: () => void;
    const waitFailChild = new Promise<void>((r) => { failChild = r; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "u1", type: "user.message", content: [{ type: "text", text: "Coordinate" }], processed_at: at(1) };
        yield { id: "r1", type: "session.status_running", processed_at: at(2) };
        yield { id: "req_main", type: "span.model_request_start", processed_at: at(3) };
        yield { type: "event_start", event: { id: "m_main", type: "agent.message" } };
        yield { type: "event_delta", event_id: "m_main", delta: { type: "content_delta", content: { type: "text", text: "PRIMARY_STILL_STREAMING" } } };

        yield { id: "req_child", type: "span.model_request_start", session_thread_id: "sthr_child", processed_at: at(4) };
        yield { type: "event_start", session_thread_id: "sthr_child", event: { id: "m_child", type: "agent.message" } };
        yield { type: "event_delta", event_id: "m_child", delta: { type: "content_delta", content: { type: "text", text: "CHILD_PARTIAL" } } };

        await failChild;
        yield {
          id: "end_child",
          type: "span.model_request_end",
          session_thread_id: "sthr_child",
          model_request_start_id: "req_child",
          is_error: true,
          model_usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          processed_at: at(5),
        };
        yield {
          id: "err_child",
          type: "session.error",
          session_thread_id: "sthr_child",
          error: { type: "unknown_error", message: "Child failed", retry_status: { type: "exhausted" } },
          processed_at: at(6),
        };
        yield {
          id: "child_idle",
          type: "session.thread_status_idle",
          session_thread_id: "sthr_child",
          agent_name: "Researcher",
          stop_reason: { type: "retries_exhausted" },
          processed_at: at(7),
        };
        await never();
      },
    });

    mount("s_threads");
    await screen.findByText(/PRIMARY_STILL_STREAMING/);
    // Primary thread view must not display the child thread's preview.
    expect(screen.queryByText(/CHILD_PARTIAL/)).toBeNull();

    failChild();
    await new Promise((r) => setTimeout(r, 40));

    // Primary stream and Running status must remain untouched.
    expect(screen.getByText(/PRIMARY_STILL_STREAMING/)).toBeInTheDocument();
    expect(screen.getByText(/^Running$/i)).toBeInTheDocument();

    // Switching to Researcher thread confirms child's ghost preview was closed.
    fireEvent.click(screen.getByRole("tab", { name: "Researcher" }));
    await waitFor(() => expect(screen.queryByText(/PRIMARY_STILL_STREAMING/)).toBeNull());
    expect(screen.queryByText(/CHILD_PARTIAL/)).toBeNull();
  });

  it("closes aborted legacy message_stream_end previews immediately without resurrecting on late chunks", async () => {
    setupBaseSession("s_legacy");
    let abortStream!: () => void;
    const waitAbort = new Promise<void>((r) => { abortStream = r; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "u1", type: "user.message", content: [{ type: "text", text: "Legacy" }], processed_at: at(1) };
        yield { id: "r1", type: "session.status_running", processed_at: at(2) };
        yield { type: "agent.message_stream_start", message_id: "leg_1" };
        yield { type: "agent.message_chunk", message_id: "leg_1", delta: "Legacy partial draft" };
        await waitAbort;
        yield { type: "agent.message_stream_end", message_id: "leg_1", status: "error" };
        yield { type: "agent.message_chunk", message_id: "leg_1", delta: "Legacy late ghost" };
        await never();
      },
    });

    mount("s_legacy");
    await screen.findByText(/Legacy partial draft/);
    abortStream();
    await waitFor(() => expect(screen.queryByText(/Legacy partial draft/)).toBeNull());
    expect(screen.queryByText(/Legacy late ghost/)).toBeNull();
  });

  it("does not open a duplicate ghost preview when history already committed the canonical message before stale SSE deltas arrive", async () => {
    setupBaseSession("s_reconnect");
    let releaseStale!: () => void;
    const waitStale = new Promise<void>((r) => { releaseStale = r; });

    managedApi.sessions.events.list.mockResolvedValue({
      data: [
        { id: "u1", type: "user.message", content: [{ type: "text", text: "Ping" }], processed_at: at(1) },
        { id: "m_done", type: "agent.message", content: [{ type: "text", text: "Committed reply" }], processed_at: at(2) },
        { id: "i1", type: "session.status_idle", stop_reason: { type: "end_turn" }, processed_at: at(3) },
      ],
      next_page: null,
    });
    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        await waitStale;
        yield { type: "event_start", event: { id: "m_done", type: "agent.message" } };
        yield { type: "event_delta", event_id: "m_done", delta: { type: "content_delta", index: 0, content: { type: "text", text: "Stale replay preview" } } };
        await never();
      },
    });

    mount("s_reconnect");
    await screen.findByText(/Committed reply/);
    releaseStale();
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.queryByText(/Stale replay preview/)).toBeNull();
    expect(screen.getAllByText(/Committed reply/)).toHaveLength(1);
  });
});

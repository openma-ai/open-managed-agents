import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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

function setupBaseSession(id = "s1") {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.setItem("oma-locale", "en");
  managedApi.sessions.retrieve.mockResolvedValue({
    id,
    status: "idle",
    agent: { id: "agent_1", metadata: {} },
    created_at: at(0),
    metadata: {},
  });
  managedApi.sessions.threads.list.mockResolvedValue({ data: [] });
  managedApi.sessions.events.list.mockResolvedValue({ data: [], next_page: null });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("SessionDetail retry and terminal status transitions", () => {
  it("does not show idle during a 429 retry and shows Rescheduling instead", async () => {
    setupBaseSession("s1");
    let unblock!: () => void;
    const wait = new Promise<void>((resolve) => { unblock = resolve; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "r", type: "session.status_running", processed_at: at(1) };
        await wait;
        yield {
          id: "e",
          type: "session.error",
          processed_at: at(2),
          error: {
            type: "model_rate_limited_error",
            message: "HTTP 429",
            retry_status: { type: "retrying" },
          },
        };
        yield { id: "s", type: "session.status_rescheduled", processed_at: at(3) };
        await never();
      },
    });

    mount("s1");
    await screen.findByText(/^Running$/i);
    unblock();
    await screen.findByText(/HTTP 429/);

    expect(screen.queryByText(/^Idle$/i)).toBeNull();
    expect(await screen.findByText(/^Rescheduling$/i)).toBeInTheDocument();
  });

  it("transitions Running -> Rescheduling -> Running -> Idle when retry succeeds", async () => {
    setupBaseSession("s2");
    let step1!: () => void;
    let step2!: () => void;
    let step3!: () => void;
    const wait1 = new Promise<void>((r) => { step1 = r; });
    const wait2 = new Promise<void>((r) => { step2 = r; });
    const wait3 = new Promise<void>((r) => { step3 = r; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "r1", type: "session.status_running", processed_at: at(1) };
        await wait1;
        yield {
          id: "e1",
          type: "session.error",
          processed_at: at(2),
          error: {
            type: "model_rate_limited_error",
            message: "HTTP 429 transient",
            retry_status: "retrying",
          },
        };
        yield { id: "rs1", type: "session.status_rescheduled", processed_at: at(3) };
        await wait2;
        yield { id: "r2", type: "session.status_running", processed_at: at(4) };
        await wait3;
        yield {
          id: "m1",
          type: "agent.message",
          processed_at: at(5),
          content: [{ type: "text", text: "Recovered answer" }],
        };
        yield { id: "i1", type: "session.status_idle", processed_at: at(6), stop_reason: { type: "end_turn" } };
        await never();
      },
    });

    mount("s2");
    await screen.findByText(/^Running$/i);

    step1();
    await screen.findByText(/^Rescheduling$/i);
    expect(screen.queryByText(/^Idle$/i)).toBeNull();

    step2();
    await screen.findByText(/^Running$/i);

    step3();
    await screen.findByText(/Recovered answer/);
    await screen.findByText(/^Idle$/i);
  });

  it("transitions to Idle when retry_status is exhausted", async () => {
    setupBaseSession("s3");
    let unblock!: () => void;
    const wait = new Promise<void>((r) => { unblock = r; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "r1", type: "session.status_running", processed_at: at(1) };
        await wait;
        yield {
          id: "e_ex",
          type: "session.error",
          processed_at: at(2),
          error: {
            type: "model_rate_limited_error",
            message: "Retries exhausted",
            retry_status: { type: "exhausted" },
          },
        };
        await never();
      },
    });

    mount("s3");
    await screen.findByText(/^Running$/i);
    unblock();
    await screen.findByText(/Retries exhausted/);
    await screen.findByText(/^Idle$/i);
  });

  it("transitions to Terminated on retry_status terminal and on session.status_terminated", async () => {
    setupBaseSession("s4");
    let unblock!: () => void;
    const wait = new Promise<void>((r) => { unblock = r; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "r1", type: "session.status_running", processed_at: at(1) };
        await wait;
        yield {
          id: "e_term",
          type: "session.error",
          processed_at: at(2),
          error: {
            type: "billing_error",
            message: "Account suspended",
            retry_status: { type: "terminal" },
          },
        };
        await never();
      },
    });

    mount("s4");
    await screen.findByText(/^Running$/i);
    unblock();
    await screen.findByText(/Account suspended/);
    await waitFor(() => expect(screen.getByText(/^Terminated$/i)).toBeInTheDocument());
    expect(screen.queryByText(/^Idle$/i)).toBeNull();
  });

  it("transitions to Terminated when session.status_terminated arrives without a prior error", async () => {
    setupBaseSession("s5");
    let unblock!: () => void;
    const wait = new Promise<void>((r) => { unblock = r; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "r1", type: "session.status_running", processed_at: at(1) };
        await wait;
        yield { id: "t1", type: "session.status_terminated", processed_at: at(2) };
        await never();
      },
    });

    mount("s5");
    await screen.findByText(/^Running$/i);
    unblock();
    await waitFor(() => expect(screen.getByText(/^Terminated$/i)).toBeInTheDocument());
  });

  it("falls back to Idle for untyped legacy session.error without retry_status", async () => {
    setupBaseSession("s6");
    let unblock!: () => void;
    const wait = new Promise<void>((r) => { unblock = r; });

    managedApi.sessions.events.stream.mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { id: "r1", type: "session.status_running", processed_at: at(1) };
        await wait;
        yield {
          id: "e_legacy",
          type: "session.error",
          processed_at: at(2),
          error: { type: "unknown_error", message: "Unexpected crash" },
        };
        await never();
      },
    });

    mount("s6");
    await screen.findByText(/^Running$/i);
    unblock();
    await screen.findByText(/Unexpected crash/);
    await screen.findByText(/^Idle$/i);
  });
});

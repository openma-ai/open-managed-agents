import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "../i18n";
import { server } from "../mocks/server";
import { SessionsList } from "./SessionsList";

vi.mock("../lib/auth", () => ({
  useAuth: () => ({ user: { id: "user_1", name: "Ada", email: "ada@example.com" } }),
}));

const agent = { id: "agent_1", name: "Triage bot" };
const environment = { id: "env_1", name: "prod" };

const page = <T,>(data: T[]) => HttpResponse.json({ data, next_page: null });

function mockCatalog() {
  server.use(
    http.get("*/v1/sessions", () => page([])),
    http.get("*/v1/deployments", () => page([])),
    http.get("*/v1/agents", () => page([agent])),
    http.get("*/v1/agents/agent_1", () => HttpResponse.json(agent)),
    http.get("*/v1/environments", () => page([environment])),
    http.get("*/v1/environments/env_1", () => HttpResponse.json(environment)),
    http.get("*/v1/vaults", () => page([])),
    http.get("*/v1/files", () =>
      HttpResponse.json({ data: [], has_more: false, first_id: null, last_id: null }),
    ),
    http.get("*/v1/memory_stores", () => page([])),
  );
}

function renderSessionsList() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [
      { path: "/sessions", element: <SessionsList /> },
      { path: "/sessions/:id", element: <p>Session page</p> },
    ],
    { initialEntries: ["/sessions"] },
  );
  render(
    <QueryClientProvider client={client}>
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return router;
}

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.releasePointerCapture = vi.fn();
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

beforeEach(() => {
  localStorage.setItem("oma-locale", "en");
  mockCatalog();
});

afterEach(() => {
  server.resetHandlers();
});

describe("SessionsList new session dialog", () => {
  it("forwards the typed session title while keeping autofill-defeating input attributes", async () => {
    const user = userEvent.setup();
    let post: Record<string, unknown> | undefined;
    server.use(
      http.post("*/v1/sessions", async ({ request }) => {
        post = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ id: "sess_1", ...post }, { status: 201 });
      }),
    );

    renderSessionsList();
    await screen.findByText("No active sessions");
    await user.click(screen.getByRole("button", { name: /create session/i }));

    const field = await screen.findByLabelText(/Title/i);
    // Keep Chrome/Safari email autofill defeat intact (name !== "title" and autoComplete="off").
    expect(field).toHaveAttribute("name", "oma-session-title");
    expect(field).toHaveAttribute("autocomplete", "off");

    await user.type(field, "Sample title");
    expect(field).toHaveValue("Sample title");

    const create = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(create).toBeEnabled());
    await user.click(create);

    await waitFor(() => expect(post).toBeDefined());
    expect(post?.title).toBe("Sample title");
  });

  it("omits title when the input is left blank or whitespace-only", async () => {
    const user = userEvent.setup();
    const posts: Array<Record<string, unknown>> = [];
    server.use(
      http.post("*/v1/sessions", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        posts.push(body);
        return HttpResponse.json({ id: `sess_${posts.length}`, ...body }, { status: 201 });
      }),
    );

    renderSessionsList();
    await screen.findByText("No active sessions");
    await user.click(screen.getByRole("button", { name: /create session/i }));

    const field = await screen.findByLabelText(/Title/i);
    expect(field).toHaveValue("");

    const create = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(create).toBeEnabled());
    await user.click(create);

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(Object.hasOwn(posts[0]!, "title")).toBe(false);
  });

  it("omits title when the input contains only whitespace", async () => {
    const user = userEvent.setup();
    let post: Record<string, unknown> | undefined;
    server.use(
      http.post("*/v1/sessions", async ({ request }) => {
        post = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ id: "sess_ws", ...post }, { status: 201 });
      }),
    );

    renderSessionsList();
    await screen.findByText("No active sessions");
    await user.click(screen.getByRole("button", { name: /create session/i }));

    const field = await screen.findByLabelText(/Title/i);
    await user.type(field, "   ");

    const create = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(create).toBeEnabled());
    await user.click(create);

    await waitFor(() => expect(post).toBeDefined());
    expect(Object.hasOwn(post!, "title")).toBe(false);
  });

  it("resets a typed title when the dialog is closed and reopened", async () => {
    const user = userEvent.setup();
    renderSessionsList();
    await screen.findByText("No active sessions");

    await user.click(screen.getByRole("button", { name: /create session/i }));
    const field = await screen.findByLabelText(/Title/i);
    await user.type(field, "Draft title");
    expect(field).toHaveValue("Draft title");

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: /create session/i }));

    const reopenedField = await screen.findByLabelText(/Title/i);
    expect(reopenedField).toHaveValue("");
  });
});

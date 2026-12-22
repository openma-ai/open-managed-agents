import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { EnvironmentDetail } from "./EnvironmentDetail";
import { I18nProvider } from "../i18n";

const update = vi.fn(async (_id: string, _body: unknown) => currentEnv);

const runtimeEnvironment = {
  id: "env-rt",
  name: "Laptop",
  description: null,
  config: { type: "self_hosted" },
  type: "environment",
  metadata: {},
  archived_at: null,
  created_at: "2026-11-04T00:00:00.000Z",
  updated_at: "2026-11-04T00:00:00.000Z",
  _oma: { runtime: { runtime_id: "rt_1", env: { NODE_ENV: "development" } } },
};

const cloudEnvironment = {
  id: "env-cloud",
  name: "Cloud Runner",
  description: null,
  config: {
    type: "cloud",
    networking: { type: "unrestricted" },
    packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
  },
  type: "environment",
  metadata: {},
  archived_at: null,
  created_at: "2026-11-10T00:00:00.000Z",
  updated_at: "2026-11-10T00:00:00.000Z",
  _oma: { env: { APP_ENV: "staging" } },
};

let currentEnv: Record<string, unknown> = runtimeEnvironment;

vi.mock("../lib/api", () => ({ useApi: () => ({ api: vi.fn() }) }));
vi.mock("../lib/useManagedApi", () => ({
  useManagedApi: () => ({ environments: { update } }),
}));
vi.mock("../lib/useApiQuery", () => ({
  useApiQuery: (path: string | null) => {
    if (path === "/v1/oma/runtimes") {
      return {
        data: { runtimes: [{ id: "rt_1", hostname: "mbp", os: "darwin", status: "online" }] },
        error: null,
        isLoading: false,
      };
    }
    if (path === "/v1/environments/env-rt") return { data: runtimeEnvironment, error: null };
    if (path === "/v1/environments/env-cloud") return { data: cloudEnvironment, error: null };
    return { data: undefined, error: null };
  },
}));

function renderPage(envId = "env-rt") {
  currentEnv = envId === "env-cloud" ? cloudEnvironment : runtimeEnvironment;
  render(
    <MemoryRouter initialEntries={[`/environments/${envId}`]}>
      <Routes>
        <Route path="/environments/:id" element={<I18nProvider><EnvironmentDetail /></I18nProvider>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  update.mockClear();
});

describe("EnvironmentDetail runtime attachment", () => {
  it("shows the attached runtime and overlay, and saves only the changed attachment", async () => {
    renderPage();
    const overlay = (await screen.findByLabelText(/Env overlay/)) as HTMLTextAreaElement;
    expect(overlay.value).toBe("NODE_ENV=development");
    expect(screen.getByText(/mbp · darwin · online/)).toBeTruthy();

    fireEvent.change(overlay, { target: { value: "NODE_ENV=development\nDEBUG=1" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![1]).toMatchObject({
      config: { type: "self_hosted" },
      _oma: { runtime: { runtime_id: "rt_1", env: { NODE_ENV: "development", DEBUG: "1" } } },
    });
  });

  it("blocks saving while the overlay has errors", async () => {
    renderPage();
    const overlay = await screen.findByLabelText(/Env overlay/);
    fireEvent.change(overlay, { target: { value: "not a pair" } });
    expect(await screen.findByText("Line 1: expected KEY=value")).toBeTruthy();
    expect((screen.getByRole("button", { name: /save/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("EnvironmentDetail cloud plain environment variables", () => {
  it("distinguishes plain env from Vault environment_variable credentials, saves updates, and clears with null", async () => {
    renderPage("env-cloud");
    const textarea = (await screen.findByLabelText(/Variables \(KEY=value per line\)/)) as HTMLTextAreaElement;
    expect(textarea.value).toBe("APP_ENV=staging");
    expect(screen.getByText(/Plain Environment Variables/)).toBeTruthy();
    expect(screen.getByText(/oma_vault_\*/)).toBeTruthy();

    // Update plain env values.
    fireEvent.change(textarea, { target: { value: "APP_ENV=production\nLOG_LEVEL=info" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![1]).toMatchObject({
      _oma: { env: { APP_ENV: "production", LOG_LEVEL: "info" } },
    });

    // Clearing all variables sends `_oma.env: null`.
    update.mockClear();
    fireEvent.change(textarea, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![1]).toMatchObject({
      _oma: { env: null },
    });
  });

  it("blocks saving reserved variable names on cloud environments", async () => {
    renderPage("env-cloud");
    const textarea = await screen.findByLabelText(/Variables \(KEY=value per line\)/);
    fireEvent.change(textarea, { target: { value: "OMA_TOKEN=forged" } });
    expect(await screen.findByText('Line 1: reserved variable name "OMA_TOKEN" cannot be set')).toBeTruthy();
    expect((screen.getByRole("button", { name: /save/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});

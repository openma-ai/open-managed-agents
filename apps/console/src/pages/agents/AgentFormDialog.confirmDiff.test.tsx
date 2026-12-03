import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { server } from "../../mocks/server";
import { I18nProvider } from "../../i18n";
import { AgentFormDialog } from "./AgentFormDialog";
import type { AgentRecord } from "../../types/agent";

const writes = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: "new", version: 1 })),
  update: vi.fn(async (_id: string, _payload: Record<string, unknown>) => ({ id: "agent_1", version: 4 })),
}));

vi.mock("../../lib/useManagedApi", () => ({ useManagedApi: () => ({ agents: writes }) }));
vi.mock("../../components/McpServerPickerModal", () => ({ McpServerPickerModal: () => null }));
vi.mock("../../components/Combobox", () => ({
  Combobox: ({ onValueChange, placeholder }: { onValueChange: (id: string, item: { model_id: string }) => void; placeholder?: string }) => (
    <button type="button" onClick={() => onValueChange("card-2", { model_id: "claude-opus-4-6" })}>
      Select {placeholder}
    </button>
  ),
}));

const catalog = {
  object: "list",
  default_harness_id: "pi",
  data: [
    {
      id: "pi",
      label: "Pi",
      description: "Host harness",
      execution: { placement: "host" },
      capabilities: { runtime_binding: false },
      requirements: [],
    },
  ],
};

function makeAgent(overrides: Record<string, unknown> = {}): AgentRecord {
  return {
    id: "agent_1",
    type: "agent",
    version: 3,
    name: "Researcher",
    description: "Initial description",
    model: "claude-sonnet-4-6",
    system: "You are concise.",
    tools: [
      {
        type: "agent_toolset_20260401",
        default_config: { enabled: true, permission_policy: { type: "always_allow" } },
        configs: [],
      },
      {
        type: "mcp_toolset",
        mcp_server_name: "docs",
        default_config: { enabled: true, permission_policy: { type: "always_allow" } },
        configs: [],
      },
    ],
    skills: [{ type: "anthropic", skill_id: "pdf", version: "latest" }],
    mcp_servers: [{ name: "docs", type: "url", url: "https://docs.example.test/mcp" }],
    metadata: { team: "platform" },
    multiagent: null,
    created_at: "2026-10-01T00:00:00.000Z",
    updated_at: "2026-10-01T00:00:00.000Z",
    archived_at: null,
    ...overrides,
  } as unknown as AgentRecord;
}

function openEdit(agent = makeAgent(), onUpdated = vi.fn()) {
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <I18nProvider>
        <AgentFormDialog
          open
          onClose={onClose}
          onUpdated={onUpdated}
          agent={agent}
          allAgents={[]}
          customSkills={[]}
          modelCards={[
            { id: "card-1", model_id: "claude-sonnet-4-6", model: "claude-sonnet-4-6", is_default: true } as never,
            { id: "card-2", model_id: "claude-opus-4-6", model: "claude-opus-4-6", is_default: false } as never,
          ]}
        />
      </I18nProvider>
    </MemoryRouter>,
  );
  return { onClose, onUpdated };
}

beforeEach(() => {
  vi.clearAllMocks();
  server.use(http.get("/v1/oma/harnesses", () => HttpResponse.json(catalog)));
});

describe("AgentFormDialog confirm-before-save diff", () => {
  it("shows a diff confirmation with v{n+1} before calling update, supports going back, and sends version on confirm", async () => {
    const onUpdated = vi.fn();
    openEdit(makeAgent(), onUpdated);
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled());

    fireEvent.change(screen.getByLabelText("Name *"), { target: { value: "Senior Researcher" } });
    fireEvent.change(screen.getByLabelText("System Prompt"), { target: { value: "Be thorough." } });
    fireEvent.click(screen.getByRole("tab", { name: /^Skills/ }));
    fireEvent.click(screen.getByRole("button", { name: /Excel \(xlsx\)/ }));

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(writes.update).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "Confirm update" })).toBeInTheDocument();
    expect(screen.getByText("v3 → v4")).toBeInTheDocument();
    expect(screen.getByText(/saving v4/i)).toBeInTheDocument();
    expect(screen.getByText("Senior Researcher")).toBeInTheDocument();
    expect(screen.getByText("Be thorough.")).toBeInTheDocument();
    expect(screen.getByText("+ xlsx")).toBeInTheDocument();
    // CMA wording only ("Update" / "Save"), never "Release" / "Publish".
    expect(screen.queryByText(/\b(Release|Publish)\b/i)).not.toBeInTheDocument();

    // Back preserves edits in the form.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("tab", { name: "Basic" }));
    expect(screen.getByLabelText("Name *")).toHaveValue("Senior Researcher");
    expect(writes.update).not.toHaveBeenCalled();

    // Save again -> Confirm & save submits with optimistic concurrency version.
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm & save" }));

    await waitFor(() => expect(writes.update).toHaveBeenCalledTimes(1));
    expect(writes.update).toHaveBeenCalledWith(
      "agent_1",
      expect.objectContaining({
        version: 3,
        name: "Senior Researcher",
        system: "Be thorough.",
      }),
    );
    expect(onUpdated).toHaveBeenCalledWith({ id: "agent_1", version: 4 });
  });

  it("skips the confirmation step when the definition is unchanged", async () => {
    openEdit();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(writes.update).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("heading", { name: "Confirm update" })).not.toBeInTheDocument();
    expect(writes.update).toHaveBeenCalledWith(
      "agent_1",
      expect.objectContaining({ version: 3 }),
    );
  });

  it("also confirms JSON/YAML code edits when changed and skips when unchanged", async () => {
    openEdit();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "JSON" }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: JSON.stringify({ description: "Updated in JSON" }) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(writes.update).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "Confirm update" })).toBeInTheDocument();
    expect(screen.getByText("Updated in JSON")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm & save" }));
    await waitFor(() => expect(writes.update).toHaveBeenCalledTimes(1));
    expect(writes.update).toHaveBeenCalledWith("agent_1", {
      description: "Updated in JSON",
      version: 3,
    });
  });

  it("surfaces version conflict errors inside the confirmation step without discarding edits", async () => {
    writes.update.mockRejectedValueOnce(new Error("Agent version does not match: expected 3, current 4"));
    openEdit();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled());

    fireEvent.change(screen.getByLabelText("Name *"), { target: { value: "Conflict Edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm & save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Agent version does not match: expected 3, current 4");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByLabelText("Name *")).toHaveValue("Conflict Edit");
  });
});

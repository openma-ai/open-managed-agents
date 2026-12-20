import { render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CanonicalChatTurn } from "@openma/common/session-events/managed";
import { CanonicalSessionTurn, projectCanonicalSessionTurn } from "./CanonicalSessionTurn";

describe("CanonicalSessionTurn", () => {
  it("projects Managed events through the OpenMA Agent UI turn", () => {
    const turn: CanonicalChatTurn = {
      id: "turn-1",
      status: "completed",
      userText: "Inspect the repository",
      rawEvents: [],
      render: {
        thoughtText: "Reading files",
        currentThoughtText: "",
        assistantText: "Everything looks good.",
        tools: [],
        plan: [],
        notes: [],
        timeline: [
          { kind: "thought", messageId: "thought-1", text: "Reading files" },
          { kind: "assistant_text", text: "Everything looks good." },
        ],
      },
    };

    const projected = projectCanonicalSessionTurn(turn);
    expect(JSON.stringify(projected.items)).toContain("Reading files");

    const html = renderToStaticMarkup(<CanonicalSessionTurn turn={turn} projectedTurn={projected} />);

    expect(html).toContain('data-session-turn-status="completed"');
    expect(html).toContain('data-session-process-state="complete"');
    expect(html).toContain("Inspect the repository");
    // Process details (thoughts) may be collapsed/hidden in chat-ui markup;
    // projection above asserts the thought is still wired through.
    expect(html).toContain("Everything looks good.");
  });
});

describe("CanonicalSessionTurn queued state", () => {
  const baseTurn: CanonicalChatTurn = {
    id: "turn-queued",
    status: "running",
    userText: "still waiting",
    rawEvents: [],
    render: {
      thoughtText: "",
      currentThoughtText: "",
      assistantText: "",
      tools: [],
      plan: [],
      notes: [],
      timeline: [],
    },
  };

  it("renders a queued turn.queued, then transitions in place on delivery processed", () => {
    const queued: CanonicalChatTurn = {
      ...baseTurn,
      rawEvents: [
        {
          type: "turn.queued",
          id: "sevt_queued",
          content: [{ type: "text", text: "still waiting" }],
          delivery: "queued",
        },
      ],
    };
    const { container, rerender } = render(<CanonicalSessionTurn turn={queued} />);

    expect(container.querySelector('[data-session-turn-status="queued"]')).toBeInTheDocument();
    expect(screen.getByText("queued")).toBeInTheDocument();
    expect(screen.getByText("still waiting")).toBeInTheDocument();

    const processed: CanonicalChatTurn = {
      ...queued,
      rawEvents: [
        {
          type: "user.message",
          id: "sevt_queued",
          content: [{ type: "text", text: "still waiting" }],
          delivery: "processed",
        },
      ],
    };
    rerender(<CanonicalSessionTurn turn={processed} />);

    expect(container.querySelector('[data-session-turn-status="queued"]')).toBeNull();
    expect(container.querySelector('[data-session-turn-status="running"]')).toBeInTheDocument();
    expect(screen.queryByText("queued")).toBeNull();
  });
});

describe("CanonicalSessionTurn segment boundaries", () => {
  it.each([
    ["Progress", "Reply is complete."],
    ["Reading the output…", "OK"],
    ["列出文件 🧪", "一切正常"],
    ["Checking", "Checking is complete"],
  ])("renders the full answer after %s during streaming and replay", (progress, answer) => {
    const turn: CanonicalChatTurn = {
      id: "turn",
      status: "running",
      userText: "Check the output",
      rawEvents: [],
      render: {
        thoughtText: "",
        currentThoughtText: "",
        assistantText: progress + answer,
        tools: [],
        plan: [],
        notes: [],
        timeline: [
          { kind: "assistant_text", text: progress },
          { kind: "thought", messageId: "reason", text: "Checking the result" },
          { kind: "assistant_text", text: answer },
        ],
      },
    };

    const { container, rerender } = render(<CanonicalSessionTurn turn={turn} />);
    const finalText = () => container.querySelector("[data-session-turn-answer]")?.textContent;
    expect(finalText()).toBe(answer);
    rerender(<CanonicalSessionTurn turn={{ ...turn, status: "completed" }} />);
    expect(finalText()).toBe(answer);
  });
});

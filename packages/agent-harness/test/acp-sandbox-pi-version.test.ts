import { describe, expect, it } from "vitest";

import { AcpSandboxHarness } from "../src/acp-sandbox-loop";
import type { HarnessContext } from "../src/interface";

interface FakePiSandboxOptions {
  /** Reported `_meta.pi.piVersion` returned by ACP `initialize`. */
  reportedPiVersion?: string | null;
  /** Simulated install failure output (when set, install fails loudly). */
  installFailure?: string;
}

function fakePiSandbox(options: FakePiSandboxOptions) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const files = new Map<string, string>();
  const execCalls: string[] = [];
  const spawnCommands: string[] = [];
  const prompted: string[] = [];
  const resumeAttempts: string[] = [];
  let sessionCount = 0;

  return {
    files,
    execCalls,
    spawnCommands,
    prompted,
    resumeAttempts,
    sandbox: {
      exec: async (command: string) => {
        execCalls.push(command);
        if (command.includes("OMA_ACP_INSTALL_OK")) {
          if (options.installFailure !== undefined) {
            return `exit=1\n${options.installFailure}`;
          }
          const match = /oma_dir="\$HOME\/\.oma\/installed-agent\/pi-acp\/([^"]+)"/.exec(command);
          const installVersion = match?.[1] ?? "0.1.9+pi-1.5.2";
          return `exit=0\nOMA_ACP_LAUNCHER=/home/agent/.oma/installed-agent/pi-acp/${installVersion}/acp-launch.sh\nOMA_ACP_INSTALL_OK`;
        }
        if (command.includes("printf present")) {
          return "exit=0\npresent";
        }
        return "exit=0\n";
      },
      readFile: async (path: string) => {
        const value = files.get(path);
        if (value === undefined) throw new Error(`ENOENT: ${path}`);
        return value;
      },
      writeFile: async (path: string, content: string) => {
        files.set(path, content);
        return path;
      },
      async spawnDuplexProcess(spec: { command: string }) {
        spawnCommands.push(spec.command);
        let output!: ReadableStreamDefaultController<Uint8Array>;
        let exit!: (value: { code: number | null; signal: string | null }) => void;
        const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => { exit = resolve; });
        const send = (message: unknown) => output.enqueue(encoder.encode(`${JSON.stringify(message)}\n`));
        let buffered = "";
        return {
          stdout: new ReadableStream<Uint8Array>({ start: (controller) => { output = controller; } }),
          stderr: new ReadableStream<Uint8Array>(),
          stdin: new WritableStream<Uint8Array>({
            write(chunk) {
              buffered += decoder.decode(chunk);
              let index: number;
              while ((index = buffered.indexOf("\n")) >= 0) {
                const request = JSON.parse(buffered.slice(0, index)) as {
                  id?: number;
                  method: string;
                  params?: { sessionId?: string; prompt?: Array<{ type: string; text?: string }> };
                };
                buffered = buffered.slice(index + 1);
                const result = (value: unknown) => send({ jsonrpc: "2.0", id: request.id, result: value });
                if (request.method === "initialize") {
                  result({
                    protocolVersion: 1,
                    agentInfo: { name: "openma-pi-acp", version: "0.1.9" },
                    agentCapabilities: {
                      loadSession: true,
                      _meta: {
                        pi: {
                          version: "0.1.9",
                          ...(options.reportedPiVersion === null
                            ? {}
                            : { piVersion: options.reportedPiVersion ?? "1.5.2" }),
                        },
                      },
                    },
                  });
                } else if (request.method === "session/new") {
                  sessionCount += 1;
                  result({ sessionId: `pi_sess_${sessionCount}` });
                } else if (request.method === "session/load") {
                  resumeAttempts.push(request.params?.sessionId ?? "");
                  result({});
                } else if (request.method === "session/prompt") {
                  const text = (request.params?.prompt ?? [])
                    .map((block) => block.text ?? "")
                    .join("\n");
                  prompted.push(text);
                  send({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: request.params?.sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: `reply:${options.reportedPiVersion ?? "1.5.2"}` },
                      },
                    },
                  });
                  result({ stopReason: "end_turn" });
                } else if (request.id !== undefined) {
                  send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } });
                }
              }
            },
          }),
          exited,
          async kill() {
            try { output.close(); } catch { /* already closed */ }
            exit({ code: 0, signal: null });
          },
        };
      },
    },
  };
}

function makeRuntime(sandbox: ReturnType<typeof fakePiSandbox>["sandbox"], events: Array<Record<string, unknown>>) {
  return {
    sandbox,
    history: { getEvents: () => events },
    broadcast: (event: Record<string, unknown>) => events.push(event),
    broadcastStreamStart: async () => {},
    broadcastChunk: async () => {},
    broadcastStreamEnd: async () => {},
    broadcastThinkingStart: async () => {},
    broadcastThinkingChunk: async () => {},
    broadcastThinkingEnd: async () => {},
  };
}

describe("AcpSandboxHarness pi-acp Pi version selection", () => {
  it.each(["1.2.0", "2.0.0", "latest", "^1.5.0"])(
    "fails closed with session.error before install or first turn for unsupported pi_version %s",
    async (piVersion) => {
      const fake = fakePiSandbox({ reportedPiVersion: "1.5.2" });
      const events: Array<Record<string, unknown>> = [];
      const harness = new AcpSandboxHarness();
      try {
        await harness.run({
          agent: {
            model: "minimax-m2",
            acp: { agent: { registry: "pi-acp@0.1.9", pi_version: piVersion } },
          },
          session_id: "sess_bad_pi",
          userMessage: { id: "u1", type: "user.message", content: [{ type: "text", text: "hello" }] },
          systemPrompt: "",
          env: {},
          runtime: makeRuntime(fake.sandbox, events),
        } as unknown as HarnessContext);
      } finally {
        await harness.dispose("destroy");
      }

      expect(fake.execCalls).toEqual([]);
      expect(fake.spawnCommands).toEqual([]);
      expect(fake.prompted).toEqual([]);
      expect(events).toContainEqual({
        type: "session.error",
        error: expect.stringMatching(/supported range >=1\.3\.0 <2|exact semver/),
      });
    },
  );

  it("fails closed with session.error before first turn when an unknown Pi version cannot be installed", async () => {
    const fake = fakePiSandbox({
      installFailure: "npm error code ETARGET\nnpm error notarget No matching version found for @earendil-works/pi-coding-agent@1.99.99",
    });
    const events: Array<Record<string, unknown>> = [];
    const harness = new AcpSandboxHarness();
    try {
      await harness.run({
        agent: {
          model: "minimax-m2",
          acp: { agent: { registry: "pi-acp@0.1.9", pi_version: "1.99.99" } },
        },
        session_id: "sess_unknown_pi",
        userMessage: { id: "u1", type: "user.message", content: [{ type: "text", text: "hello" }] },
        systemPrompt: "",
        env: {},
        runtime: makeRuntime(fake.sandbox, events),
      } as unknown as HarnessContext);
    } finally {
      await harness.dispose("destroy");
    }

    expect(fake.spawnCommands).toEqual([]);
    expect(fake.prompted).toEqual([]);
    expect(events).toContainEqual({
      type: "session.error",
      error: expect.stringMatching(/ACP agent install failed for pi-acp@0\.1\.9\+pi-1\.99\.99[\s\S]*ETARGET/),
    });
  });

  it("runs two different supported Pi versions and reports each session's initialized Pi version", async () => {
    for (const piVersion of ["1.3.0", "1.5.2"]) {
      const fake = fakePiSandbox({ reportedPiVersion: piVersion });
      const events: Array<Record<string, unknown>> = [];
      const harness = new AcpSandboxHarness();
      try {
        await harness.run({
          agent: {
            model: "minimax-m2",
            acp: { agent: { registry: "pi-acp@0.1.9", pi_version: piVersion } },
          },
          session_id: `sess_pi_${piVersion}`,
          userMessage: { id: "u1", type: "user.message", content: [{ type: "text", text: "turn one" }] },
          systemPrompt: "",
          env: {},
          runtime: makeRuntime(fake.sandbox, events),
        } as unknown as HarnessContext);
      } finally {
        await harness.dispose("destroy");
      }

      expect(fake.spawnCommands).toEqual([
        `/home/agent/.oma/installed-agent/pi-acp/0.1.9+pi-${piVersion}/acp-launch.sh`,
      ]);
      expect(events.filter((event) => event.type === "session.error")).toEqual([]);
      expect(events).toContainEqual(expect.objectContaining({
        type: "session.warning",
        source: "oma.acp_context",
        details: expect.objectContaining({ pi_version: piVersion }),
      }));
    }
  });

  it("refuses to start a turn when the adapter reports a different Pi version on initialize than requested", async () => {
    const fake = fakePiSandbox({ reportedPiVersion: "1.5.2" });
    const events: Array<Record<string, unknown>> = [];
    const harness = new AcpSandboxHarness();
    try {
      await harness.run({
        agent: {
          model: "minimax-m2",
          acp: { agent: { registry: "pi-acp@0.1.9", pi_version: "1.3.0" } },
        },
        session_id: "sess_pi_mismatch",
        userMessage: { id: "u1", type: "user.message", content: [{ type: "text", text: "hello" }] },
        systemPrompt: "",
        env: {},
        runtime: makeRuntime(fake.sandbox, events),
      } as unknown as HarnessContext);
    } finally {
      await harness.dispose("destroy");
    }

    expect(fake.prompted).toEqual([]);
    expect(events).toContainEqual({
      type: "session.error",
      error: "ACP adapter loaded Pi 1.5.2, expected 1.3.0",
    });
  });

  it("falls back to canonical history with a warning instead of loading incompatible native Pi state after a pi_version change", async () => {
    const fake130 = fakePiSandbox({ reportedPiVersion: "1.3.0" });
    const events: Array<Record<string, unknown>> = [];
    const turn1Msg = { id: "u1", type: "user.message", content: [{ type: "text", text: "remember alpha" }] };
    events.push(turn1Msg);
    const harness = new AcpSandboxHarness();
    await harness.run({
      agent: {
        model: "minimax-m2",
        acp: { agent: { registry: "pi-acp@0.1.9", pi_version: "1.3.0" } },
      },
      session_id: "sess_pi_upgrade",
      userMessage: turn1Msg,
      systemPrompt: "",
      env: {},
      runtime: makeRuntime(fake130.sandbox, events),
    } as unknown as HarnessContext);

    // Carry the durable checkpoint files onto a fresh harness running pi_version 1.5.2.
    const fake152 = fakePiSandbox({ reportedPiVersion: "1.5.2" });
    for (const [path, content] of fake130.files.entries()) fake152.files.set(path, content);

    const turn2Msg = { id: "u2", type: "user.message", content: [{ type: "text", text: "what did I say?" }] };
    events.push(turn2Msg);
    const harness2 = new AcpSandboxHarness();
    try {
      await harness2.run({
        agent: {
          model: "minimax-m2",
          acp: { agent: { registry: "pi-acp@0.1.9", pi_version: "1.5.2" } },
        },
        session_id: "sess_pi_upgrade",
        userMessage: turn2Msg,
        systemPrompt: "",
        env: {},
        runtime: makeRuntime(fake152.sandbox, events),
      } as unknown as HarnessContext);
    } finally {
      await harness2.dispose("destroy");
    }

    expect(fake152.resumeAttempts).toEqual([]);
    expect(fake152.prompted).toHaveLength(1);
    expect(fake152.prompted[0]).toContain('<openma-recovery version="1" reason="checkpoint-unavailable">');
    expect(fake152.prompted[0]).toContain("remember alpha");
    expect(events.filter((event) => event.type === "session.error")).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({
      type: "session.warning",
      source: "oma.acp_context",
      message: expect.stringContaining("rebuilt from canonical history"),
    }));
  });
});

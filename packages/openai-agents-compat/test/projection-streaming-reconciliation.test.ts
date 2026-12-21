import { describe, expect, it } from 'vitest';
import OpenAI from 'openai';
import { outputText } from 'openai/lib/agents/output-text';
import { buildOpenAIAgentsProtocolApi, validateOpenAIAgentsSchema } from '@open-managed-agents/openai-agents-api';
import { acceptInput, applyManagedEvents, createProjectionState, type ManagedProjectionEvent } from '../src/projection';
import { createSessionsHandler, type SessionSemanticDependencies } from '../src/sessions';
import { normalizeAgentConfig } from '../src/resources';

const fresh = () =>
  acceptInput(
    createProjectionState({ sessionId: 's', agentId: 'a', createdAt: 1 }),
    [{ id: 'input', type: 'user.message', content: [{ type: 'text', text: 'Start' }] }],
    { observedAt: 2 },
  ).state;

const apply = (events: ManagedProjectionEvent[], state = fresh(), extra = {}) => {
  const result = applyManagedEvents(state, events, { observedAt: 3, ...extra });
  for (const event of result.events) {
    expect(validateOpenAIAgentsSchema(event, 'agents.AgentSessionEvent'), JSON.stringify(event)).toEqual({ success: true });
  }
  return result;
};

describe('OAI streaming content_index, reconciliation, and error/cancel cleanup', () => {
  it('propagates delta.index into content_index and merges interleaved items without mixing text', () => {
    const streamed = apply(
      [
        { id: 'run', type: 'session.status_running' },
        { id: 'req_1', type: 'span.model_request_start' },
        { type: 'event_start', event: { id: 'msg_a', type: 'agent.message' } },
        { type: 'event_start', event: { id: 'msg_b', type: 'agent.message' } },
        { type: 'event_delta', event_id: 'msg_a', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'A0-' } } },
        { type: 'event_delta', event_id: 'msg_b', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'B0-' } } },
        { type: 'event_delta', event_id: 'msg_a', delta: { type: 'content_delta', index: 1, content: { type: 'text', text: 'A1-' } } },
        { type: 'event_delta', event_id: 'msg_a', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'end' } } },
        { type: 'event_delta', event_id: 'msg_b', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'end' } } },
        { type: 'event_delta', event_id: 'msg_a', delta: { type: 'content_delta', index: 1, content: { type: 'text', text: 'end' } } },
      ],
      fresh(),
      { batchId: 'live_1' },
    );

    const textDeltas = streamed.events.filter((e: any) => e.type === 'agent.session.turn.output_text.delta') as any[];
    expect(textDeltas.map((d) => [d.item_id, d.output_index, d.content_index, d.delta])).toEqual([
      ['msg_a', 0, 0, 'A0-'],
      ['msg_b', 1, 0, 'B0-'],
      ['msg_a', 0, 1, 'A1-'],
      ['msg_a', 0, 0, 'end'],
      ['msg_b', 1, 0, 'end'],
      ['msg_a', 0, 1, 'end'],
    ]);

    const partAdded = streamed.events.filter((e: any) => e.type === 'agent.session.turn.content_part.added') as any[];
    expect(partAdded.map((p) => [p.item_id, p.output_index, p.content_index])).toEqual([
      ['msg_a', 0, 0],
      ['msg_b', 1, 0],
      ['msg_a', 0, 1],
    ]);

    expect(streamed.state.items.msg_a).toMatchObject({
      type: 'message',
      status: 'in_progress',
      content: [
        { type: 'output_text', text: 'A0-end' },
        { type: 'output_text', text: 'A1-end' },
      ],
    });
    expect(streamed.state.items.msg_b).toMatchObject({
      type: 'message',
      status: 'in_progress',
      content: [{ type: 'output_text', text: 'B0-end' }],
    });
  });

  it('reconciles preview items with canonical agent.message without duplicating text and ignores late deltas', () => {
    const live = apply(
      [
        { id: 'run', type: 'session.status_running' },
        { id: 'req_1', type: 'span.model_request_start' },
        { type: 'event_start', event: { id: 'msg_1', type: 'agent.message' } },
        { type: 'event_delta', event_id: 'msg_1', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Hel' } } },
        { type: 'event_delta', event_id: 'msg_1', delta: { type: 'content_delta', index: 1, content: { type: 'text', text: 'Wor' } } },
      ],
      fresh(),
      { batchId: 'b1' },
    );

    const reconciled = apply(
      [
        {
          id: 'msg_1',
          type: 'agent.message',
          content: [
            { type: 'text', text: 'Hello' },
            { type: 'text', text: 'World' },
          ],
        },
        // Late delta and duplicate start after canonical reconciliation must be ignored.
        { type: 'event_delta', event_id: 'msg_1', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'LATE' } } },
        { type: 'event_start', event: { id: 'msg_1', type: 'agent.message' } },
        { id: 'end_1', type: 'span.model_request_end', model_request_start_id: 'req_1', is_error: false },
        { id: 'idle_1', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ],
      live.state,
      { batchId: 'b2' },
    );

    expect(reconciled.events.filter((e: any) => e.type === 'agent.session.turn.output_text.delta')).toEqual([]);
    const doneTexts = reconciled.events.filter((e: any) => e.type === 'agent.session.turn.output_text.done') as any[];
    expect(doneTexts.map((d) => [d.item_id, d.content_index, d.text])).toEqual([
      ['msg_1', 0, 'Hello'],
      ['msg_1', 1, 'World'],
    ]);
    expect(reconciled.state.items.msg_1).toMatchObject({
      status: 'completed',
      content: [
        { type: 'output_text', text: 'Hello' },
        { type: 'output_text', text: 'World' },
      ],
    });
    expect(reconciled.events.filter((e: any) => e.type === 'agent.session.turn.item.done')).toHaveLength(1);
    expect(reconciled.events.filter((e: any) => e.type === 'agent.session.turn.completed')).toHaveLength(1);

    // Late delta even after turn completion must never mutate or emit.
    const afterDone = apply(
      [{ type: 'event_delta', event_id: 'msg_1', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'ZOMBIE' } } }],
      reconciled.state,
      { batchId: 'b3' },
    );
    expect(afterDone.events).toEqual([]);
    expect(afterDone.state.items.msg_1).toEqual(reconciled.state.items.msg_1);
  });

  it('closes unbuffered preview as incomplete on span.model_request_end failure so a succeeding retry never promotes attempt 1 to completed', () => {
    const attempt1 = apply(
      [
        { id: 'run_1', type: 'session.status_running' },
        { id: 'req_1', type: 'span.model_request_start' },
        { type: 'event_start', event: { id: 'msg_attempt_1', type: 'agent.message' } },
        { type: 'event_delta', event_id: 'msg_attempt_1', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Partial before failure' } } },
        // Mid-stream failure: CMA emits span.model_request_end(is_error: true) and NO buffered agent.message.
        { id: 'end_1', type: 'span.model_request_end', model_request_start_id: 'req_1', is_error: true },
        { id: 'err_1', type: 'session.error', error: { type: 'model_rate_limited_error', message: '429', retry_status: { type: 'retrying' } } },
        { id: 'resched_1', type: 'session.status_rescheduled' },
      ],
      fresh(),
      { batchId: 'retry_1' },
    );

    expect(attempt1.state.items.msg_attempt_1).toMatchObject({ status: 'incomplete' });
    expect(attempt1.events.filter((e: any) => e.type === 'agent.session.turn.item.done')).toMatchObject([
      { item: { id: 'msg_attempt_1', status: 'incomplete' } },
    ]);
    expect(attempt1.events.filter((e: any) => e.type === 'agent.session.turn.completed')).toEqual([]);
    expect(attempt1.events.filter((e: any) => e.type === 'agent.session.turn.failed')).toEqual([]);

    // Attempt 2 succeeds on the same logical turn; attempt 1 must stay incomplete.
    const attempt2 = apply(
      [
        // Late delta for attempt 1 ignored.
        { type: 'event_delta', event_id: 'msg_attempt_1', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: ' stale' } } },
        { id: 'run_2', type: 'session.status_running' },
        { id: 'req_2', type: 'span.model_request_start' },
        { type: 'event_start', event: { id: 'msg_attempt_2', type: 'agent.message' } },
        { type: 'event_delta', event_id: 'msg_attempt_2', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Recovered final' } } },
        { id: 'msg_attempt_2', type: 'agent.message', content: [{ type: 'text', text: 'Recovered final' }] },
        { id: 'end_2', type: 'span.model_request_end', model_request_start_id: 'req_2', is_error: false },
        { id: 'idle_2', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ],
      attempt1.state,
      { batchId: 'retry_2' },
    );

    expect(attempt2.state.turnOrder).toHaveLength(1);
    expect(attempt2.state.turns[attempt2.state.turnOrder[0]!].status).toBe('completed');
    expect(attempt2.state.items.msg_attempt_1).toMatchObject({
      status: 'incomplete',
      content: [{ type: 'output_text', text: 'Partial before failure' }],
    });
    expect(attempt2.state.items.msg_attempt_2).toMatchObject({
      status: 'completed',
      content: [{ type: 'output_text', text: 'Recovered final' }],
    });
    const completedDoneItems = attempt2.events.filter((e: any) => e.type === 'agent.session.turn.item.done') as any[];
    expect(completedDoneItems).toHaveLength(1);
    expect(completedDoneItems[0].item).toMatchObject({ id: 'msg_attempt_2', status: 'completed' });
  });

  it('closes only the failing request/thread preview on span.model_request_end without affecting concurrent requests or sibling threads', () => {
    const running = apply(
      [
        { id: 'root_run', type: 'session.status_running' },
        { id: 'req_root_1', type: 'span.model_request_start' },
        { type: 'event_start', event: { id: 'msg_root_1', type: 'agent.message' } },
        { type: 'event_delta', event_id: 'msg_root_1', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Root 1' } } },
        { id: 'req_root_2', type: 'span.model_request_start' },
        { type: 'event_start', event: { id: 'msg_root_2', type: 'agent.message' } },
        { type: 'event_delta', event_id: 'msg_root_2', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Root 2' } } },
        { id: 'child_open', type: 'session.thread_created', session_thread_id: 'sthr_child' },
        { id: 'child_run', type: 'session.thread_status_running', session_thread_id: 'sthr_child' },
        { id: 'req_child', type: 'span.model_request_start', session_thread_id: 'sthr_child' },
        { type: 'event_start', session_thread_id: 'sthr_child', event: { id: 'msg_child', type: 'agent.message' } },
        { type: 'event_delta', session_thread_id: 'sthr_child', event_id: 'msg_child', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Child partial' } } },
      ],
      fresh(),
      { batchId: 'concurrent_1' },
    );

    // Child fails; root_1 fails; root_2 stays open and completes.
    const partialFail = apply(
      [
        { id: 'end_child', type: 'span.model_request_end', session_thread_id: 'sthr_child', model_request_start_id: 'req_child', is_error: true },
        { id: 'end_root_1', type: 'span.model_request_end', model_request_start_id: 'req_root_1', is_error: true },
      ],
      running.state,
      { batchId: 'concurrent_2' },
    );

    expect(partialFail.state.items.msg_child).toMatchObject({ status: 'incomplete' });
    expect(partialFail.state.items.msg_root_1).toMatchObject({ status: 'incomplete' });
    expect(partialFail.state.items.msg_root_2).toMatchObject({ status: 'in_progress' });

    const rootFinish = apply(
      [
        { id: 'msg_root_2', type: 'agent.message', content: [{ type: 'text', text: 'Root 2 complete' }] },
        { id: 'end_root_2', type: 'span.model_request_end', model_request_start_id: 'req_root_2', is_error: false },
        { id: 'root_idle', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ],
      partialFail.state,
      { batchId: 'concurrent_3' },
    );
    expect(rootFinish.state.items.msg_root_2).toMatchObject({ status: 'completed', content: [{ type: 'output_text', text: 'Root 2 complete' }] });
    expect(rootFinish.state.items.msg_root_1).toMatchObject({ status: 'incomplete' });
  });

  it('marks legacy errored/failed message_stream_end as incomplete rather than completed, and reconciles thinking summaries', () => {
    const res = apply(
      [
        { id: 'run', type: 'session.status_running' },
        { type: 'agent.message_stream_start', message_id: 'm_err' },
        { type: 'agent.message_chunk', message_id: 'm_err', delta: 'Cutoff' },
        { type: 'agent.message_stream_end', message_id: 'm_err', status: 'error' },
        { type: 'event_start', event: { id: 't1', type: 'agent.thinking' } },
        { type: 'event_delta', event_id: 't1', delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Step 1' } } },
        { type: 'event_delta', event_id: 't1', delta: { type: 'content_delta', index: 1, content: { type: 'text', text: 'Step 2' } } },
        { id: 't1', type: 'agent.thinking', content: [{ type: 'text', text: 'Canonical Step 1' }, { type: 'text', text: 'Canonical Step 2' }] },
        { id: 'idle', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ],
      fresh(),
      { batchId: 'legacy_and_think' },
    );

    expect(res.state.items.m_err).toMatchObject({ status: 'incomplete' });
    expect(res.state.items.t1).toMatchObject({
      type: 'reasoning',
      status: 'completed',
      summary: [
        { type: 'summary_text', text: 'Canonical Step 1' },
        { type: 'summary_text', text: 'Canonical Step 2' },
      ],
    });
  });

  it('streams multi-index deltas, retry recovery, and failure/cancellation through the official openai@7.15.0 SDK', async () => {
    const native: any = {
      id: 'sess_sdk',
      agent: { id: 'agent_1' },
      createdAt: new Date(100_000).toISOString(),
      updatedAt: new Date(101_000).toISOString(),
      metadata: {},
    };
    const facts: any[] = [
      { id: 'prev_out', type: 'agent.message', content: [{ type: 'text', text: 'Initial' }] },
      { id: 'prev_idle', type: 'session.status_idle', stopReason: { type: 'end_turn' } },
    ];
    let revision = 1;

    const deps: SessionSemanticDependencies = {
      workspaceId: 'ws_1',
      sessions: {
        createSession: async () => ({ type: 'created', session: native }),
        retrieveSession: async ({ sessionId }) => (sessionId === native.id ? { type: 'found', session: native } : { type: 'not_found' }),
        updateSession: async () => ({ type: 'updated', session: native }),
        listSessions: async () => ({ type: 'page', page: { sessions: [native], nextCursor: null, previousCursor: null } }),
        deleteSession: async ({ sessionId }) => ({ type: 'deleted', sessionId }),
        archiveSession: async () => ({ type: 'not_found' }),
      },
      sessionEvents: {
        sendSessionEvents: async (command) => {
          revision += 1;
          const input = command.events[0]!;
          const inputId = `in_${revision}`;
          const text = 'content' in input ? input.content?.map((c: any) => c.text ?? '').join('') : '';
          facts.push({ ...input, id: inputId, processedAt: new Date(102_000).toISOString() });
          if (text === 'retry-then-succeed') {
            facts.push(
              { id: `run_${revision}_1`, type: 'session.status_running' },
              { id: `req_${revision}_1`, type: 'span.model_request_start' },
              { type: 'event_start', event: { id: `m_${revision}_fail`, type: 'agent.message' } },
              { type: 'event_delta', event_id: `m_${revision}_fail`, delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Aborted draft' } } },
              { id: `end_${revision}_1`, type: 'span.model_request_end', model_request_start_id: `req_${revision}_1`, is_error: true },
              { id: `err_${revision}_1`, type: 'session.error', error: { type: 'model_overloaded_error', message: 'Overloaded', retry_status: { type: 'retrying' } } },
              { id: `resched_${revision}_1`, type: 'session.status_rescheduled' },
              { id: `run_${revision}_2`, type: 'session.status_running' },
              { id: `req_${revision}_2`, type: 'span.model_request_start' },
              { type: 'event_start', event: { id: `m_${revision}_ok`, type: 'agent.message' } },
              { type: 'event_delta', event_id: `m_${revision}_ok`, delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Part 0 ' } } },
              { type: 'event_delta', event_id: `m_${revision}_ok`, delta: { type: 'content_delta', index: 1, content: { type: 'text', text: 'Part 1' } } },
              { id: `m_${revision}_ok`, type: 'agent.message', content: [{ type: 'text', text: 'Part 0 final ' }, { type: 'text', text: 'Part 1 final' }] },
              { id: `end_${revision}_2`, type: 'span.model_request_end', model_request_start_id: `req_${revision}_2`, is_error: false },
              { id: `idle_${revision}`, type: 'session.status_idle', stopReason: { type: 'end_turn' } },
            );
          } else if (text === 'exhaust-turn') {
            facts.push(
              { id: `run_${revision}`, type: 'session.status_running' },
              { id: `req_${revision}`, type: 'span.model_request_start' },
              { type: 'event_start', event: { id: `m_${revision}_ex`, type: 'agent.message' } },
              { type: 'event_delta', event_id: `m_${revision}_ex`, delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Partial before exhaust' } } },
              { id: `end_${revision}`, type: 'span.model_request_end', model_request_start_id: `req_${revision}`, is_error: true },
              { id: `err_${revision}`, type: 'session.error', error: { type: 'model_overloaded_error', message: 'Still overloaded', retry_status: { type: 'exhausted' } } },
              { id: `idle_${revision}`, type: 'session.status_idle', stopReason: { type: 'retries_exhausted' } },
            );
          } else if (text === 'cancel-turn') {
            facts.push(
              { id: `run_${revision}`, type: 'session.status_running' },
              { id: `req_${revision}`, type: 'span.model_request_start' },
              { type: 'event_start', event: { id: `m_${revision}_cancel`, type: 'agent.message' } },
              { type: 'event_delta', event_id: `m_${revision}_cancel`, delta: { type: 'content_delta', index: 0, content: { type: 'text', text: 'Interrupted partial' } } },
              { id: `end_${revision}`, type: 'span.model_request_end', model_request_start_id: `req_${revision}`, is_error: false },
              { id: `int_${revision}`, type: 'user.interrupt' },
              { id: `idle_${revision}`, type: 'session.status_idle', stopReason: { type: 'end_turn' } },
            );
          } else if (text === 'after-cancel') {
            facts.push(
              { id: `run_${revision}`, type: 'session.status_running' },
              { id: `m_${revision}_fresh`, type: 'agent.message', content: [{ type: 'text', text: 'Fresh turn clean' }] },
              { id: `idle_${revision}`, type: 'session.status_idle', stopReason: { type: 'end_turn' } },
            );
          }
          return { type: 'accepted', events: [] };
        },
        listSessionEvents: async () => ({ type: 'not_found' }),
        streamSessionEvents: async () => ({ type: 'not_found' }),
      },
      history: {
        loadSessionRuntimeHistory: async () => ({
          type: 'found',
          revision,
          initialEvents: [{ type: 'user.message', content: [{ type: 'text', text: 'Hello' }] }],
          events: facts,
          orderedEvents: facts.map((event, index) => ({ event, position: { revision: 1, index } })),
        }),
      },
      mapping: {
        prepareCreate: async () => ({ agent: { type: 'latest', agentId: 'agent_1' }, environmentId: 'env_1' }),
        sessionView: async (s) => {
          const { metadata: _m, ...agent } = normalizeAgentConfig({ model: 'test', name: 'Agent' });
          return {
            id: s.id,
            object: 'agent.session',
            created_at: 100,
            last_active_at: 101,
            agent: { ...agent, id: 'agent_1' },
            environment: { type: 'none' },
            status: 'idle',
            error: null,
            metadata: s.metadata,
            required_actions: [],
            usage: null,
            vault_ids: [],
          } as any;
        },
        prepareMetadata: async () => ({}),
      },
      pollMs: 1,
    };

    const app = buildOpenAIAgentsProtocolApi(createSessionsHandler(deps));
    const sdk = new OpenAI({
      apiKey: 'local',
      baseURL: 'http://localhost/v1',
      maxRetries: 0,
      fetch: async (input, init) => app.fetch(new Request(input, init)),
    });

    // 1. Official SDK helper (TurnState) consumes retrying -> rescheduled -> multi-index recovery turn.
    const retryEvents: any[] = [];
    for await (const event of sdk.beta.agents.sessions.stream('sess_sdk', { input: 'retry-then-succeed' })) {
      retryEvents.push(event);
    }

    const deltas = retryEvents.filter((e) => e.type === 'agent.session.turn.output_text.delta');
    expect(deltas.map((d) => [d.item_id, d.content_index, d.delta])).toEqual([
      ['m_2_fail', 0, 'Aborted draft'],
      ['m_2_ok', 0, 'Part 0 '],
      ['m_2_ok', 1, 'Part 1'],
    ]);
    const doneItems = retryEvents.filter((e) => e.type === 'agent.session.turn.item.done');
    expect(doneItems.map((e) => [e.item.id, e.item.status])).toEqual([
      ['m_2_fail', 'incomplete'],
      ['m_2_ok', 'completed'],
    ]);
    expect(outputText(doneItems[1]!.item)).toBe('Part 0 final Part 1 final');
    expect(retryEvents.filter((e) => e.type === 'agent.session.turn.completed')).toHaveLength(1);
    expect(retryEvents.at(-1)?.type).toBe('agent.session.idle');

    // 2. Official SDK helper consumes retrying -> exhausted failure cleanly.
    const exhaustEvents: any[] = [];
    for await (const event of sdk.beta.agents.sessions.stream('sess_sdk', { input: 'exhaust-turn' })) {
      exhaustEvents.push(event);
    }
    const exhaustDone = exhaustEvents.filter((e) => e.type === 'agent.session.turn.item.done');
    expect(exhaustDone).toHaveLength(1);
    expect(exhaustDone[0].item).toMatchObject({ id: 'm_3_ex', status: 'incomplete' });
    const failedTurn = exhaustEvents.find((e) => e.type === 'agent.session.turn.failed');
    expect(failedTurn?.turn).toMatchObject({
      status: 'failed',
      error: { code: 'server_overloaded', message: 'Still overloaded' },
    });
    expect(exhaustEvents.filter((e) => e.type === 'agent.session.turn.completed')).toEqual([]);

    // 3. Official SDK helper consumes mid-stream interrupt -> cancelled, and a subsequent turn has zero ghost leakage.
    const cancelEvents: any[] = [];
    for await (const event of sdk.beta.agents.sessions.stream('sess_sdk', { input: 'cancel-turn' })) {
      cancelEvents.push(event);
    }
    const cancelDone = cancelEvents.filter((e) => e.type === 'agent.session.turn.item.done');
    expect(cancelDone).toHaveLength(1);
    expect(cancelDone[0].item).toMatchObject({ id: 'm_4_cancel', status: 'incomplete' });
    expect(cancelEvents.filter((e) => e.type === 'agent.session.turn.cancelled')).toHaveLength(1);
    expect(cancelEvents.filter((e) => e.type === 'agent.session.turn.completed')).toEqual([]);

    const freshEvents: any[] = [];
    for await (const event of sdk.beta.agents.sessions.stream('sess_sdk', { input: 'after-cancel' })) {
      freshEvents.push(event);
    }
    const freshDone = freshEvents.filter((e) => e.type === 'agent.session.turn.item.done');
    expect(freshDone).toHaveLength(1);
    expect(freshDone[0].item).toMatchObject({
      id: 'm_5_fresh',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Fresh turn clean' }],
    });
  });
});

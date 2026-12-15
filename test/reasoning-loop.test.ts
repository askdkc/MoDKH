import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { runAgentLoop } from '../src/agent/loop.ts';
import { requestSummary } from '../src/agent/compaction.ts';
import { savedText } from '../src/agent/saved-results.ts';
import type { AgentMessage, ModelEvent, ModelRequest } from '../src/agent/types.ts';
import { AiSdkModel } from '../src/model/ai-sdk.ts';
import { resolveModel } from '../src/model/factory.ts';
import { FixedModel, type FixedStep } from '../src/model/fixed.ts';
import { ToolRegistry } from '../src/tools/registry.ts';

const loop: ModelEvent = { type: 'reasoning-delta', text: ' and `A`'.repeat(500) };
const stop: ModelEvent = { type: 'finish', stopReason: 'stop' };
const done: FixedStep = [{ type: 'text-delta', text: 'done' }, stop];
const action = (id: string): ModelEvent => ({ type: 'tool-call', call: { id, name: 'increment', args: {} } });
const toolsDone: ModelEvent = { type: 'finish', stopReason: 'tool-calls' };
function setup() {
  let count = 0;
  return {
    journal: [{ role: 'user', content: 'Increment once.' }] as AgentMessage[],
    opts: { registry: new ToolRegistry([{ name: 'increment', description: 'add one', parameters: { type: 'object' },
      execute: async () => String(++count) }]), root: process.cwd(), skills: false,
      approval: { approve: async () => true }, signal: new AbortController().signal },
    count: () => count,
  };
}

test('a looping SSE is aborted upstream and recovery gets a new instruction without leaked reasoning', async () => {
  const requests: { body: string; signal: AbortSignal }[] = [];
  let readPastLoop = false;
  const frame = (delta: object, finish_reason: string | null = null) =>
    'data: ' + JSON.stringify({ id: 'fixture', created: 1, model: 'local/test', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
  const provider = createOpenAICompatible({ name: 'compatible', baseURL: 'http://fixture.invalid/v1',
    fetch: async (_url, init) => {
      requests.push({ body: String(init!.body), signal: init!.signal! });
      const chunks = requests.length === 1
        ? [frame({ role: 'assistant', content: '' }), frame({ reasoning_content: 'repeat-me.'.repeat(60) }),
          frame({ reasoning_content: 'repeat-me.'.repeat(60) })]
        : [frame({ content: 'done' }), frame({}, 'stop'), 'data: [DONE]\n\n'];
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          if (requests.length > 1) { controller.close(); return; }
          const timer = setTimeout(() => { readPastLoop = true; controller.close(); }, 1500);
          init!.signal!.addEventListener('abort', () => { clearTimeout(timer); controller.close(); }, { once: true });
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    } });
  const model = new AiSdkModel({ id: 'compatible/local/test', languageModel: provider('local/test') });
  const { opts, journal } = setup();
  assert.deepEqual(await runAgentLoop(journal, { ...opts, model }), { outcome: 'complete' });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].signal.aborted, false);
  assert.equal(opts.signal.aborted, false);
  assert.equal(readPastLoop, false);
  assert.notEqual(requests[0].body, requests[1].body);
  assert.doesNotMatch(requests[1].body + JSON.stringify(journal), /repeat-me/);
  assert.equal(journal.at(-1)?.role, 'assistant');
});

test('OpenCode Go reasoning EOF retries only the interrupted step and protects the completed effect', async t => {
  const requests: string[] = [];
  const call = (id: string) => ({ tool_calls: [{ index: 0, id, type: 'function',
    function: { name: 'increment', arguments: '{}' } }] });
  const replies = [
    [call('old'), 'tool_calls'],
    [{ reasoning_content: 'PRIVATE_INTERRUPTED' }, null],
    [call('new'), 'tool_calls'],
    [{ content: 'done' }, 'stop'],
  ] as const;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const [delta, finish_reason] = replies[requests.length];
    requests.push(String(init.body));
    const chunk = { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4.1-flash',
      choices: [{ index: 0, delta, finish_reason }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\n' + (finish_reason ? 'data: [DONE]\n\n' : ''),
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const model = resolveModel({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', apiKey: 'fixture' });
  const { opts, journal, count } = setup();
  const delays: number[] = [];
  const result = await runAgentLoop(journal, { ...opts, model, maxTurns: 3, hooks: {
    onReconnect: delay => delays.push(delay),
  } });
  assert.deepEqual(result, { outcome: 'complete' });
  assert.deepEqual(delays, [1000]);
  assert.equal(requests.length, 4);
  assert.equal(requests[1], requests[2]);
  assert.doesNotMatch(requests.join('') + JSON.stringify(journal), /PRIVATE_INTERRUPTED/);
  assert.equal(count(), 1);
  assert.deepEqual(journal.at(-1), { role: 'assistant', content: 'done' });
});

test('recovery preserves completed work and skips an identical effect with a new call ID', async () => {
  const { opts, journal, count } = setup();
  const model = new FixedModel([[action('old'), toolsDone], [loop, stop], [action('new'), toolsDone], done]);
  assert.deepEqual(await runAgentLoop(journal, { ...opts, model }), { outcome: 'complete' });
  assert.equal(count(), 1);
  const receipts = journal.flatMap(m => m.role === 'tool' ? m.results : []);
  assert.deepEqual(receipts.map(r => [r.callId, r.status]), [['old', 'ok'], ['new', 'not-executed']]);
  assert.ok(model.requests[2].messages.some(m => m.role === 'tool' && m.results[0].callId === 'old'));
});

test('a second loop stops with a specific cause and cannot spend a third request', async () => {
  const { opts, journal } = setup();
  const model = new FixedModel([[loop, stop], [loop, stop], done]);
  const result = await runAgentLoop(journal, { ...opts, model });
  assert.equal(result.outcome, 'error');
  assert.match(result.errorMessage ?? '', /推論.*反復/);
  assert.equal(model.requests.length, 2);
});

test('long changing reasoning, visible repeated data, and repetitive tool arguments reach completion', async () => {
  const { opts, journal, count } = setup();
  const longReasoning = Array.from({ length: 5000 }, (_, i) => `Step ${i}: compare the next input.\n`).join('');
  const data = '0123456789abcdef'.repeat(3000);
  const model = new FixedModel([[
    { type: 'reasoning-delta', text: longReasoning }, { type: 'text-delta', text: data },
    { type: 'activity', stage: 'tool-input' },
    { type: 'tool-call', call: { id: 'a', name: 'increment', args: { data } } }, toolsDone,
  ], done]);
  assert.equal((await runAgentLoop(journal, { ...opts, model })).outcome, 'complete');
  assert.equal(count(), 1);
  assert.equal(model.requests.length, 2);
  assert.ok(journal[1].role === 'assistant' && journal[1].content === data);
});

for (const partial of [
  { type: 'text-delta', text: 'partial' }, { type: 'activity', stage: 'tool-input' }, action('pending'),
] as ModelEvent[]) test(`a loop after ${partial.type} preserves partial evidence and never dispatches or retries`, async () => {
  const { opts, journal, count } = setup();
  const model = new FixedModel([[partial, loop, toolsDone], done]);
  const result = await runAgentLoop(journal, { ...opts, model });
  assert.match(result.errorMessage ?? '', /推論.*反復/);
  assert.equal(count(), 0);
  assert.equal(model.requests.length, 1);
  if (partial.type === 'text-delta') assert.ok(journal[1].role === 'assistant' && journal[1].content === 'partial');
  if (partial.type === 'tool-call') assert.ok(journal[2].role === 'tool' && journal[2].results[0].status === 'not-executed');
});

test('transport reconnects and reasoning sections start independent detection windows', async () => {
  const { opts, journal } = setup();
  const half: ModelEvent = { type: 'reasoning-delta', text: '同'.repeat(650) };
  const model = new FixedModel([[half, { type: 'finish', stopReason: 'error', connectionLost: true }],
    [half, { type: 'text-delta', text: 'first answer' }, half, ...done]]);
  let reconnects = 0;
  assert.equal((await runAgentLoop(journal, { ...opts, model, hooks: {
    onReconnect: () => { reconnects++; }, onReasoningLoopRetry: () => assert.fail('independent runs were joined'),
  } })).outcome, 'complete');
  assert.equal(reconnects, 1);
});

test('split Unicode repetition is caught even when its period does not divide a window', async () => {
  const { opts, journal } = setup();
  const text = 'arbitrary prefix. ' + '次の入力をもう一度確認する🐟'.repeat(260);
  const fragments: FixedStep = text.match(/[\s\S]{1,47}/g)!.map(text => ({ type: 'reasoning-delta', text }));
  const model = new FixedModel([[...fragments, stop], done]);
  let recoveries = 0;
  assert.equal((await runAgentLoop(journal, { ...opts, model, hooks: { onReasoningLoopRetry: () => recoveries++ } })).outcome, 'complete');
  assert.equal(recoveries, 1);
});

test('repeated whole paragraphs are detected while similar paragraphs with changing evidence pass', async () => {
  const { opts } = setup();
  const sentence = 'Check the next input, observe its value, and compare it with the previous one. ';
  const paragraph = sentence.repeat(4) + 'The observations agree. ';
  const changing = Array.from({ length: 90 }, (_, i) => paragraph + 'Value = ' + i + '\n').join('');
  for (const [reasoning, expected] of [[paragraph.repeat(42), 1], [changing, 0]] as const) {
    let retries = 0;
    const model = new FixedModel([[{ type: 'reasoning-delta', text: reasoning }, ...done], done]);
    assert.equal((await runAgentLoop(setup().journal, { ...opts, model, hooks: { onReasoningLoopRetry: () => retries++ } })).outcome, 'complete');
    assert.equal(retries, expected);
  }
});

test('user cancellation takes precedence and a terminal workflow cannot be widened', async () => {
  const { opts, journal } = setup();
  const ac = new AbortController();
  const cancelled = new FixedModel([[{ type: 'reasoning-delta', text: 'first' }, loop], done]);
  assert.deepEqual(await runAgentLoop(journal, { ...opts, model: cancelled, signal: ac.signal,
    hooks: { onReasoning: () => ac.abort() } }), { outcome: 'interrupted' });
  assert.equal(cancelled.requests.length, 1);
  const limited = new FixedModel([[loop, stop], done]);
  assert.deepEqual(await runAgentLoop(journal, { ...opts, model: limited, terminalToolBlock: () => 'workflow ended' }),
    { outcome: 'error', errorMessage: 'workflow ended' });
  assert.equal(limited.requests.length, 1);
});

test('loop detection respects a temporary tool scope, the model request budget and remote-agent effects', async () => {
  const { opts } = setup();
  const scoped = new FixedModel([[{ type: 'finish', stopReason: 'length' }], [loop, stop], done]);
  assert.equal((await runAgentLoop(setup().journal, { ...opts, model: scoped,
    recoverOutputLimit: () => ({ instruction: 'Only inspect', scope: { system: 'Scoped', tool: 'inspect', accepts: () => false } }),
  })).outcome, 'error');
  assert.equal(scoped.requests.length, 2);
  assert.equal(scoped.requests[1].system, 'Scoped');
  const budget = new FixedModel([[loop, stop], done]);
  assert.equal((await runAgentLoop(setup().journal, { ...opts, model: budget, maxTurns: 1 })).outcome, 'error');
  assert.equal(budget.requests.length, 1);
  const remote = new FixedModel([[loop, stop], done]);
  assert.equal((await runAgentLoop(setup().journal, { ...opts, model: { id: 'hermes/test', stream: remote.stream.bind(remote) } })).outcome, 'error');
  assert.equal(remote.requests.length, 1);
});

test('a checkpointed retry survives restart, and a new real user request receives a fresh retry', async () => {
  const { opts, journal, count } = setup();
  const ac = new AbortController();
  const first = new FixedModel([[action('old'), toolsDone], [loop, stop]]);
  await runAgentLoop(journal, { ...opts, model: first, signal: ac.signal, hooks: { onReasoningLoopRetry: () => ac.abort() } });
  const resumed = new FixedModel([[action('new'), toolsDone], [loop, stop], done]);
  assert.equal((await runAgentLoop(journal, { ...opts, model: resumed, taskStart: 0 })).outcome, 'error');
  assert.equal(resumed.requests.length, 2);
  assert.equal(count(), 1);
  journal.push({ role: 'user', content: 'Increment again.' });
  const next = new FixedModel([[loop, stop], [action('again'), toolsDone], done]);
  assert.equal((await runAgentLoop(journal, { ...opts, model: next })).outcome, 'complete');
  assert.equal(count(), 2);
});

test('saved reports retry with a changed wire prompt, while a failed summary leaves the source intact', async () => {
  const { opts, journal } = setup();
  const base: ModelRequest = { messages: journal, tools: [] };
  const report = new FixedModel([[loop, stop], done]);
  assert.equal(await savedText(report, () => base, opts.signal, () => {}), 'done');
  assert.notDeepEqual(report.requests[1].messages, report.requests[0].messages);
  assert.equal(base.messages.length, 1);
  const compact = new FixedModel([[loop, stop], done]);
  const result = await requestSummary(compact, 'Summarize the work', opts.signal);
  assert.equal(result.ok, false);
  assert.match(result.errorMessage ?? '', /推論.*反復/);
  assert.equal(compact.requests.length, 1);
});

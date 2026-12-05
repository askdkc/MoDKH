import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runAgentLoop } from '../src/agent/loop.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { compactToolWork } from '../src/agent/compaction.ts';
import { resolveModel } from '../src/model/factory.ts';
import type { ToolRecording } from '../src/agent/tool-recording.ts';
import type { AgentMessage, ToolCall } from '../src/agent/types.ts';

// Run c2293b44400d, chronological /tools 171–188. Commands are replay data only.
const rows: { number: number; id: string; args: { command: string }; output: string }[] =
  JSON.parse(readFileSync(new URL('./fixtures/inkling-click-replay.json', import.meta.url), 'utf8'));
const recovery = JSON.parse(readFileSync(new URL('./fixtures/inkling-click-recovery.json', import.meta.url), 'utf8'));
const corrected: ToolCall = { id: recovery.id, name: 'run_command', args: recovery.args };
const success: string = recovery.output;

test('Inkling changes tactics after repeated click receipts and retains the coordinate diagnosis through compaction', async t => {
  const messages: AgentMessage[] = [{ role: 'user', content: 'Verify scoring.' }];
  const executed: string[] = [];
  let cursor = 0;
  let blocked = '';
  let compacted = false;
  let handedOff = '';
  const wireReceipts: string[] = [];
  const records: Parameters<ToolRecording['write']>[0][] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const last = body.messages.at(-1);
    const receipt = last.role === 'tool' ? last : undefined;
    if (receipt) {
      wireReceipts.push(receipt.tool_call_id);
      const data = JSON.parse(receipt.content);
      if (data.status === 'ok') {
        assert.equal(data.output, receipt.tool_call_id === corrected.id ? success
          : rows.find(row => row.id === receipt.tool_call_id)?.output);
      } else {
        assert.equal(data.status, 'not-executed');
        assert.match(data.output, /\[STALLED_CHECK\]/);
      }
    }
    if (receipt?.content.includes('[STALLED_CHECK]')) {
      blocked = receipt.tool_call_id;
      cursor = 17; // Request the recorded coordinate diagnostic.
    }
    let call: ToolCall | undefined;
    if (cursor < rows.length) {
      const row = rows[cursor++]!;
      call = { id: row.id, args: row.args, name: 'run_command' };
    } else if (compacted && !receipt) {
      handedOff = JSON.stringify(body.messages);
      if (handedOff.includes('NaN') && handedOff.includes('mouse.down') && handedOff.includes('non-finite')) call = corrected;
    }
    const delta = call ? { tool_calls: [{ index: 0, id: call.id, type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { content: receipt && JSON.parse(receipt.content).output === success ? 'Verified one hit.' : 'Missing evidence.' };
    const frames = [[delta, null], [{}, call ? 'tool_calls' : 'stop']].map(([delta, finish_reason]) =>
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    return new Response(frames.join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const model = resolveModel({ provider: 'compatible', model: 'inkling-2-mini', baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture' });
  const result = await runAgentLoop(messages, { model, skills: false, root: process.cwd(),
    signal: new AbortController().signal, approval: { approve: async () => true },
    toolRecording: { session: 'click-replay', write: row => records.push(row) },
    async autoCompact() {
      if (cursor === rows.length && !compacted) {
        compacted = true;
        return compactToolWork(messages, undefined, 0);
      }
    },
    registry: new ToolRegistry([{ name: 'run_command', description: '', parameters: {}, async execute(args, ctx) {
      executed.push(ctx.callId!);
      if (args.command === corrected.args.command) return success;
      return rows.find(row => row.args.command === args.command)!.output;
    } }]),
  });
  assert.ok(blocked, 'no intervention across ' + executed.length + ' executions');
  assert.equal(blocked, rows[13]!.id); // /tools 184, third equivalent click on the same selection.
  assert.deepEqual(executed, [...rows.slice(0, 13), rows[17]!].map(row => row.id).concat(corrected.id));
  assert.deepEqual(wireReceipts, rows.slice(0, 14).map(row => row.id).concat(corrected.id));
  assert.deepEqual(records.filter(row => row.state === 'not-executed').map(row => row.callId), [blocked]);
  assert.ok(handedOff.includes(rows[17]!.id), 'coordinate finding retains the diagnostic receipt ID');
  assert.match(handedOff, /dy/);
  assert.match(handedOff, /NaN/);
  assert.match(handedOff, /non-finite/);
  assert.match(handedOff, /mouse.down/);
  assert.equal(executed.at(-1), corrected.id);
  assert.equal(result.outcome, 'complete');
  assert.deepEqual(messages.at(-1), { role: 'assistant', content: 'Verified one hit.' });
});

test('resume with the original 18 receipts retains both failed input methods and the NaN finding', async () => {
  const messages: AgentMessage[] = [{ role: 'user', content: 'Verify the interaction.' }];
  for (const row of rows) {
    messages.push({ role: 'assistant', content: '', toolCalls: [{ name: 'run_command', id: row.id, args: row.args }] },
      { role: 'tool', results: [{ name: 'run_command', callId: row.id, status: 'ok', output: row.output }] });
  }
  const state = compactToolWork(messages, undefined, 0);
  assert.ok(state);
  let projection = '';
  await runAgentLoop(messages, { root: process.cwd(), skills: false, compaction: state,
    approval: { approve: async () => false }, registry: new ToolRegistry([]), signal: new AbortController().signal,
    model: { id: 'local-llm/inkling', async *stream(req) {
      projection = req.messages.map(m => m.role === 'user' ? m.content : '').join('\n');
      yield { type: 'text-delta', text: 'Reviewing the failed checks.' };
      yield { type: 'finish', stopReason: 'stop' };
    } },
  });
  for (const finding of ['mouse.click: score=0', 'elementFromPoint', 'non-finite', 'args: number undefined', 'mouse.down()', 'dispatchEvent: before = after', '"dy":"NaN"']) {
    assert.ok(projection.includes(finding), finding);
  }
});

for (const finalScore of [0, 1]) test('a native snapshot after a redirected click with score ' + finalScore, async () => {
  const messages: AgentMessage[] = [{ role: 'user', content: 'Verify scoring.' }];
  const checks = [...rows.slice(0, 14).map(row => ({ id: row.id, name: 'run_command', args: row.args })),
    { id: 'click', name: 'browse', args: { action: 'click', tab: 932786451, x: 100, y: 200 } },
    { id: 'snapshot', name: 'browse', args: { action: 'snapshot', tab: 932786451 } }];
  if (finalScore === 0) checks.push({ id: 'still-stuck', name: 'run_command', args: rows[13]!.args });
  const result = await runAgentLoop(messages, { root: process.cwd(), skills: false,
    approval: { approve: async () => true }, signal: new AbortController().signal,
    model: { id: 'local-llm/inkling', async *stream() {
      const call = checks.shift();
      if (call) yield { type: 'tool-call', call };
      else yield { type: 'text-delta', text: 'Done' };
      yield { type: 'finish', stopReason: call ? 'tool-calls' : 'stop' };
    } },
    registry: new ToolRegistry([
      { name: 'run_command', description: '', parameters: {}, async execute(args) {
        return rows.find(row => row.args.command === args.command)!.output;
      } },
      { name: 'browse', description: '', parameters: {}, async execute() { return JSON.stringify({ score: finalScore }); } },
    ]),
  });
  assert.equal(result.outcome, finalScore === 0 ? 'interrupted' : 'complete');
  if (finalScore === 0) {
    const last = messages.at(-1);
    assert.ok(last?.role === 'tool');
    assert.equal(last.results[0]?.callId, 'still-stuck');
    assert.equal(last.results[0]?.status, 'not-executed');
  }
});

// Offline CPU and byte measurements. Run on the same machine and Node version at both revisions.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { renderDiff } from '../src/tools/diff.ts';
import { toolContext } from '../src/model/context.ts';
import { toResponsesInput } from '../src/model/chatgpt/responses.ts';
import { estimateRequestBytes } from '../src/agent/compaction.ts';

function medianMs(fn, iterations = 1) {
  fn();
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    for (let j = 0; j < iterations; j++) fn();
    samples.push((performance.now() - start) / iterations);
  }
  return Number(samples.sort((a, b) => a - b)[3].toFixed(4));
}

const lines = Array.from({ length: 5000 }, (_, i) => 'export const value' + i + ' = ' + i + ';');
const before = lines.join('\n');
const after = before.replace('value2500 = 2500', 'value2500 = 42');
const render = () => renderDiff('values.ts', before, after);
const preview = render();
assert.match(preview, /- export const value2500 = 2500;/);
assert.match(preview, /\+ export const value2500 = 42;/);

const messages = [{ role: 'user', content: 'Fix failing tests' }];
for (let i = 0; i < 40; i++) {
  const id = 'test-' + i;
  const rows = Array.from({ length: 1100 }, (_, n) => 'ok ' + n + ' - validates example ' + i + '-' + n);
  rows[550] = 'not ok 550 - regression ' + i;
  messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'run_command', args: { command: 'test ' + i } }] },
    { role: 'tool', results: [{ callId: id, name: 'run_command', status: 'ok', output: '[exit code: 1]\n' + rows.join('\n') }] });
}
const prepare = () => JSON.stringify(toResponsesInput(messages));
const wire = prepare();
// Give each trial new receipts, as on resume. Cloning the small wrappers
// preserves string contents without measuring JSON parsing or disk I/O.
const fresh = () => messages.map(m => m.role === 'tool' ? { ...m, results: m.results.map(r => ({ ...r })) } : m);
function growingHistory() {
  const history = fresh();
  for (let end = 3; end <= history.length; end += 2) {
    const request = history.slice(0, end);
    estimateRequestBytes(request);
    JSON.stringify(toResponsesInput(request));
  }
}
console.log(JSON.stringify({
  node: process.version,
  singleLineEdit5000: { medianMs: medianMs(render), previewBytes: Buffer.byteLength(preview) },
  history40: {
    freshProjectionMs: medianMs(() => toolContext(fresh())),
    growingEstimateAndSerializeMs: medianMs(growingHistory),
    warmProjectionMs: medianMs(() => toolContext(messages), 20),
    estimateMs: medianMs(() => estimateRequestBytes(messages), 10),
    responsesJsonMs: medianMs(prepare, 5),
    wireBytes: Buffer.byteLength(wire),
    visibleFailures: (wire.match(/not ok 550 - regression /g) ?? []).length,
  },
}, null, 2));

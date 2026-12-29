import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SelfReview } from '../src/agent/self-review.ts';
import { runAgentLoop } from '../src/agent/loop.ts';
import type { AgentMessage, ModelEvent, ModelRequest } from '../src/agent/types.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { createFileTool, editFileTool } from '../src/tools/edit.ts';
import { runCommandTool } from '../src/tools/run.ts';

for (const mode of ['pass', 'fix', 'tool', 'abort', 'throw', 'malformed', 'disabled']) {
  test('fresh-context review: ' + mode, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-review-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const messages: AgentMessage[] = [
      { role: 'user', content: 'previous private conversation' },
      { role: 'assistant', content: 'old reply' },
      { role: 'user', content: 'Write good in example.txt' },
    ];
    const controller = new AbortController();
    const reviews: ModelRequest[] = [];
    const statuses: string[] = [];
    let answers = '', turns = 0, usage = 0;
    const result = await runAgentLoop(messages, {
      root, signal: controller.signal, skills: false, modulator: true, selfReview: mode !== 'disabled',
      system: 'private parent context', promptCacheKey: 'parent-only',
      registry: new ToolRegistry([createFileTool, editFileTool, runCommandTool]),
      approval: { async approve(req) { return req.kind === 'edit'; } },
      hooks: { onText(text) { answers += text; }, onUsage(u) { usage += u.output ?? 0; },
        onSelfReview(s) { statuses.push(s); } },
      model: { id: 'fixture/review', async *stream(req): AsyncGenerator<ModelEvent> {
        if (!req.tools.length) {
          reviews.push(req);
          yield { type: 'usage', output: 10 };
          if (mode === 'abort') controller.abort();
          if (mode === 'throw') throw Error('unavailable');
          if (mode === 'tool') yield { type: 'tool-call', call: { id: 'illegal', name: 'create_file', args: { path: 'illegal', content: 'bad' } } };
          yield { type: 'text-delta', text: mode === 'fix' && reviews.length === 1 ? 'FIX: bad instead of good'
            : mode === 'malformed' ? 'I am not sure' : 'PASS' };
          yield { type: 'finish', stopReason: 'stop' };
          return;
        }
        turns++;
        if (turns === 1 || turns === 3) {
          if (turns === 3) assert.match(JSON.stringify(req.messages.at(-1)), /bad instead of good/);
          yield { type: 'tool-call', call: turns === 1
            ? { id: 'c', name: 'create_file', args: { path: 'example.txt', content: 'bad' } }
            : { id: 'e', name: 'edit_file', args: { path: 'example.txt', old_string: 'bad', new_string: 'good' } } };
          yield { type: 'finish', stopReason: 'tool-calls' };
          return;
        }
        yield { type: 'text-delta', text: turns === 2 ? 'first answer' : 'corrected' };
        yield { type: 'finish', stopReason: 'stop' };
      } },
    });
    assert.equal(result.outcome, mode === 'abort' ? 'interrupted' : 'complete');
    assert.equal(answers, mode === 'abort' ? '' : mode === 'fix' ? 'corrected' : 'first answer');
    assert.equal(reviews.length, mode === 'disabled' ? 0 : mode === 'fix' ? 2 : 1);
    assert.equal(usage, 10 * reviews.length);
    assert.equal(fs.existsSync(path.join(root, 'illegal')), false);
    for (const request of reviews) {
      assert.equal(request.messages.length, 1);
      assert.equal(request.continuation, undefined);
      assert.equal(request.promptCacheKey, undefined);
      assert.doesNotMatch(JSON.stringify(request), /private|first answer|old reply|parent-only/);
      assert.match(JSON.stringify(request.messages), /Write good in example.txt/);
    }
    if (mode === 'fix') {
      assert.deepEqual(statuses, ['started', 'fix', 'started', 'pass']);
      assert.equal(fs.readFileSync(path.join(root, 'example.txt'), 'utf8'), 'good');
    }
    if (['throw', 'tool', 'malformed'].includes(mode)) assert.equal(statuses.at(-1), 'unavailable');
  });
}

test('exclude secrets, failed writes and oversized changes', () => {
  for (const [file, content, status] of [['.env','x','ok'], ['x.js','sk-123456789012345678','ok'],
    ['x.js','x'.repeat(25000),'ok'], ['x.js','a','error']] as const) {
    const review = new SelfReview('update files');
    review.observe({ id: 'c', name: 'create_file', args: { path: file, content } },
      { name: 'create_file', callId: 'c', status, fileDigest: 'a'.repeat(64), output: '' });
    assert.equal(review.pending(), false);
  }
});

test('Ollama review validates the structured verdict and stops after two revisions', async () => {
  const review = new SelfReview('Write an integer.');
  for (let i = 0; i < 3; i++) {
    review.observe({ id: String(i), name: 'create_file', args: { path: i + '.txt', content: 'x' } },
      { callId: String(i), name: 'create_file', status: 'ok', output: '', fileDigest: '1'.repeat(64) });
    assert.equal(review.pending(), i < 2);
    if (i === 2) break;
    const verdict = await review.run({ signal: new AbortController().signal,
      model: { id: 'ollama/fixture', async *stream(req): AsyncGenerator<ModelEvent> {
        assert.ok(req.ollamaResponseSchema);
        yield { type: 'text-delta', text: JSON.stringify({ verdict: 'FIX', finding: i ? '' : 'x is not an integer' }) };
        yield { type: 'finish', stopReason: 'stop' };
      } },
    });
    assert.equal(verdict.status, i ? 'unavailable' : 'fix');
    assert.equal(review.pending(), false);
  }
});

test('adaptive uses a current host exit only, never a transcript or an arbitrary shell success', () => {
  const review = new SelfReview('update files');
  function edit(path: string) {
    review.observe({ id: 'c', name: 'edit_file', args: { path, old_string: 'a', new_string: 'b' } },
      { callId: 'c', name: 'edit_file', status: 'ok', output: '', fileDigest: 'a'.repeat(64) });
  }
  function command(exit?: number | null, args = {}, status: 'ok' | 'error' = 'ok') {
    review.observe({ id: 't', name: 'run_command', args: { command: 'npm test', ...args } },
      { callId: 't', name: 'run_command', status, output: '[exit code: 0]' }, exit);
    return review.decision();
  }
  command(0);
  edit('app.ts');
  assert.equal(review.decision(), 'review');
  assert.equal(command(0), 'suite');
  edit('app.ts');
  assert.equal(review.decision(), 'review');
  for (const exit of [1, null, undefined]) assert.equal(command(exit), 'review');
  assert.equal(command(0, {}, 'error'), 'review');
  for (const args of [{ run_in_background: true }, { cwd: 'elsewhere' }, { command: 'npm test || true' }]) {
    assert.equal(command(0, args), 'review');
  }
  assert.equal(command(0, { command: 'node --test' }), 'suite');
  edit('other.ts');
  assert.equal(command(0), 'review');
});

for (const suite of [true, false]) {
  test('adaptive loop skips only the expected review, suite=' + suite, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-adaptive-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const skipped: string[] = [];
    let turns = 0, reviews = 0;
    const result = await runAgentLoop([{ role: 'user', content: 'create example.json' }], {
      root, signal: new AbortController().signal, skills: false, modulator: true, selfReview: 'adaptive',
      registry: new ToolRegistry([createFileTool, editFileTool, runCommandTool]),
      approval: { async approve() { return true; } },
      hooks: { onSelfReviewSkipped(reason) { skipped.push(reason); } },
      model: { id: 'fixture/adaptive', async *stream(req): AsyncGenerator<ModelEvent> {
        if (!req.tools.length) {
          reviews++;
          yield { type: 'text-delta', text: 'FIX: wrong value' };
        } else if (++turns === 1) {
          yield { type: 'tool-call', call: { id: 'c', name: 'create_file', args: { path: 'example.json', content: '1' } } };
          if (suite) yield { type: 'tool-call', call: { id: 't', name: 'run_command', args: { command: 'node --test' } } };
          yield { type: 'finish', stopReason: 'tool-calls' };
          return;
        } else if (turns === 3) {
          yield { type: 'tool-call', call: { id: 'e', name: 'edit_file', args: { path: 'example.json', old_string: '1', new_string: '2' } } };
          yield { type: 'finish', stopReason: 'tool-calls' };
          return;
        } else yield { type: 'text-delta', text: 'done' };
        yield { type: 'finish', stopReason: 'stop' };
      } },
    });
    assert.equal(result.outcome, 'complete');
    assert.deepEqual(skipped, [suite ? 'suite' : 'syntax']);
    assert.equal(reviews, suite ? 0 : 1);
  });
}

test('secret task or later excluded edit blocks even a direct review request', async () => {
  for (const task of ['sk-123456789012345678', 'update files']) {
    const review = new SelfReview(task);
    for (const path of task === 'update files' ? ['a.txt', '.env'] : ['a.txt']) {
      review.observe({ id: path, name: 'create_file', args: { path, content: 'x' } },
        { callId: path, name: 'create_file', status: 'ok', output: '', fileDigest: 'a'.repeat(64) });
    }
    let called = false;
    assert.equal(review.pending(), false);
    await review.run({ signal: new AbortController().signal,
      model: { id: 'fixture/private', async *stream() { called = true; } } });
    assert.equal(called, false);
  }
});

test('syntax shortcut requires a finding and a complete, valid replacement', async () => {
  const review = new SelfReview('change config');
  function edit(source: string, written = source) {
    review.observe({ id: 'e', name: 'edit_file', args: { path: 'config.json', old_string: '1', new_string: source } },
      { callId: 'e', name: 'edit_file', status: 'ok', output: '', fileDigest: createHash('sha256').update(written).digest('hex') });
  }
  edit('1');
  assert.equal(review.decision(), 'review');
  await review.run({ signal: new AbortController().signal,
    model: { id: 'fixture/json', async *stream(): AsyncGenerator<ModelEvent> {
      yield { type: 'text-delta', text: 'FIX: wrong value' };
      yield { type: 'finish', stopReason: 'stop' };
    } } });
  edit('2', '[2]');
  assert.equal(review.decision(), 'review');
  edit('[');
  assert.equal(review.decision(), 'review');
  edit('[2]');
  assert.equal(review.decision(), 'syntax');
  review.observe({ id: 't', name: 'run_command', args: { command: 'npm test' } },
    { callId: 't', name: 'run_command', status: 'ok', output: '' }, 1);
  assert.equal(review.decision(), 'review');
});

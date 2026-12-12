import assert from 'node:assert/strict';
import test from 'node:test';
import { RepairAttempts } from '../src/agent/repair-attempts.ts';
import { runAgentLoop } from '../src/agent/loop.ts';
import { FixedModel } from '../src/model/fixed.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { JobRegistry } from '../src/tools/jobs.ts';
import { jobTools } from '../src/tools/job-tools.ts';
import { pstackFormalChecks } from '../src/cli/head-checks.ts';
import { subagentTools, type SubagentService } from '../src/subagents/service.ts';
import { ToolDisplay } from '../src/cli/tool-display.ts';

test('only repeated failures hold edits, including compound commands', () => {
  for (const [command, code, block] of [
    ['git diff --quiet', 1, false],
    ['git diff --exit-code -- x', 1, false],
    ['grep -q TODO x', 1, false],
    ['rg TODO x', 1, false],
    ['rg TODO x', 2, true],
    ['git diff --quiet && npm test', 1, true],
    ['npm test', 1, true],
  ] as const) {
    const attempts = new RepairAttempts();
    const edit = { name: 'edit_file', args: { path: 'x' }, id: 'edit' };
    for (let i = 0; i < 3; i++) {
      attempts.observe(edit, { callId: 'edit', name: edit.name, status: 'ok', output: 'saved' });
      attempts.observe(
        { id: 'c', name: 'run_command', args: { command } },
        { callId: 'c', name: 'run_command', status: 'ok', output: '[exit code: ' + code + ']\nFAIL' }
      );
    }
    assert.equal(Boolean(attempts.questionBefore(edit)), block, command);
  }
});

test('invalid control requests allow correction before dispatch', async () => {
  const root = process.cwd();
  const registry = new ToolRegistry([
    ...jobTools(new JobRegistry()),
    ...subagentTools({ list: () => [] } as unknown as SubagentService),
    pstackFormalChecks(root, undefined, { model: 'Model.json', lean: 'Proof.lean' }).tool,
  ]);
  for (const [name, args] of [
    ['job_kill', { job_id: 'stale' }],
    ['cancel_subagent', {}],
    ['require_formal_checks', { model: 'wrong.json', lean: 'Proof.lean' }],
  ] as const) {
    const model = new FixedModel([
      [
        { type: 'tool-call', call: { name, args, id: 'a' } },
        { type: 'finish', stopReason: 'tool-calls' },
      ],
      [
        { type: 'text-delta', text: 'correcting' },
        { type: 'finish', stopReason: 'stop' },
      ],
    ]);
    const result = await runAgentLoop([{ role: 'user', content: 'check' }], {
      model,
      registry,
      root,
      skills: false,
      approval: { approve: async () => false },
      signal: new AbortController().signal,
    });
    assert.equal(result.outcome, 'complete', name);
    assert.match(JSON.stringify(model.requests[1].messages), /INVALID_ARGS|NOT_FOUND/);
  }
});

test('tool history and live output agree on process and child failures', () => {
  for (const [name, output, expected] of [
    ['job_output', '[status: completed] [exit code: 4] 3秒\n--- stderr ---\nFAIL xyz', /失敗.*exit 4/],
    ['subagent_output', JSON.stringify({ status: 'error', diagnostic: 'no input' }), /失敗/],
    ['run_command', '[exit code: 1]\n(出力なし)', /差分あり/],
  ] as const) {
    const view = new ToolDisplay();
    view.call({ id: 'a', name, args: { command: 'git diff --quiet' } });
    const summary = view.result({ name, callId: 'a', output, status: 'ok' });
    assert.match(summary, expected);
    assert.match(view.details(''), expected);
    if (name === 'job_output') assert.match(summary, /FAIL xyz/);
    if (name === 'subagent_output') assert.match(summary, /no input/);
  }
});

test('empty replies never repeat a saved effect or retry a rejected or incomplete action', async () => {
  for (const mode of ['denied', 'saved', 'partial', 'hermes', 'cancelled']) {
    let effects = 0;
    const registry = new ToolRegistry([
      {
        name: 'write',
        description: 'fixture',
        parameters: {},
        async execute() {
          effects++;
          return mode === 'denied' ? { status: 'error', output: '[DENIED] cancelled' } : 'saved';
        },
      },
    ]);
    const first = { id: 'first', name: 'write', args: {} };
    const fixed = new FixedModel([
      [
        { type: 'tool-call', call: first },
        { type: 'finish', stopReason: 'tool-calls' },
      ],
      mode === 'partial'
        ? [
            { type: 'activity', stage: 'tool-input' },
            { type: 'finish', stopReason: 'length' },
          ]
        : [{ type: 'finish', stopReason: mode === 'cancelled' ? 'aborted' : 'stop' }],
      [
        { type: 'tool-call', call: { ...first, id: 'repeat' } },
        { type: 'finish', stopReason: 'tool-calls' },
      ],
      [
        { type: 'text-delta', text: 'done' },
        { type: 'finish', stopReason: 'stop' },
      ],
    ]);
    const result = await runAgentLoop([{ role: 'user', content: 'write' }], {
      model: mode === 'hermes' ? { id: 'hermes/fixture', stream: fixed.stream.bind(fixed) } : fixed,
      registry,
      root: process.cwd(),
      skills: false,
      approval: { approve: async () => false },
      signal: new AbortController().signal,
      requireVisibleAnswer: true,
      recoverOutputLimit: () => ({ instruction: 'retry' }),
    });
    assert.equal(effects, 1, mode);
    assert.equal(fixed.requests.length, mode === 'saved' ? 4 : 2, mode);
    assert.equal(result.outcome, mode === 'saved' ? 'complete' : mode === 'cancelled' ? 'interrupted' : 'error', mode);
  }
});

test('discarded calls do not shift history, diagnostics survive truncation and secrets stay out of summaries', () => {
  for (const compact of [true, false]) {
    const view = new ToolDisplay();
    view.call({ id: 'discard', name: 'edit_file', args: { path: 'discarded' } });
    assert.equal(view.discardPending(), 1);
    const call = { id: '1', name: 'run_command', args: { command: 'npm test' } };
    const output =
      '[exit code: 1]\nAPI_KEY=hide-this\n' +
      'ok\n'.repeat(30) + 'x'.repeat(50000) + '\n' +
      '\x1b[31mFAIL cart.ts:42:7\x1b[0m\n' +
      'ok\n'.repeat(30) +
      '1 failed';
    view.call(call);
    const summary = view.result({ callId: '1', name: call.name, status: 'ok', output }, compact);
    assert.match(summary, /FAIL cart.ts:42:7/);
    assert.match(summary, /1 failed/);
    assert.doesNotMatch(summary, /hide-this|\x1b/);
    assert.match(view.details(''), /^1\. コマンド · npm test · 失敗 · exit 1/);
    assert.match(view.details('1'), /API_KEY=hide-this/);
  }
});

test('a failure after a cancellation was sent still stops the batch', async () => {
  let stops = 0;
  const service = {
    async cancel() { stops++; throw new Error('failed to confirm cancellation'); },
    list: () => [],
  } as unknown as SubagentService;
  const model = new FixedModel([[
    { type: 'tool-call', call: { id: 'stop', name: 'cancel_subagent', args: { runId: 'owned' } } },
    { type: 'tool-call', call: { id: 'later', name: 'job_list', args: {} } },
    { type: 'finish', stopReason: 'tool-calls' },
  ]]);
  const statuses: string[] = [];
  const result = await runAgentLoop([{ role: 'user', content: 'cancel' }], {
    model, registry: new ToolRegistry([...jobTools(new JobRegistry()), ...subagentTools(service)]),
    root: process.cwd(), skills: false, approval: { approve: async () => true }, signal: new AbortController().signal,
    hooks: { onToolResult: r => statuses.push(r.status) },
  });
  assert.equal(stops, 1);
  assert.equal(result.outcome, 'interrupted');
  assert.deepEqual(statuses, ['unknown', 'not-executed']);
});

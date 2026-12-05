import assert from 'node:assert/strict';
import test from 'node:test';
import { runAgentLoop } from '../src/agent/loop.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { FixedModel } from '../src/model/fixed.ts';
import type { AgentMessage, Tool, ToolCall } from '../src/agent/types.ts';

async function scenario(calls: ToolCall[], tools: Tool[], modelId = 'local-llm/inkling') {
  const messages: AgentMessage[] = [{ role: 'user', content: 'Complete and verify the work.' }];
  const model = new FixedModel([
    ...calls.map((call) => [
      { type: 'tool-call' as const, call },
      { type: 'finish' as const, stopReason: 'tool-calls' as const },
    ]),
    [{ type: 'finish', stopReason: 'stop' }],
  ]);
  const result = await runAgentLoop(messages, {
    model: { id: modelId, stream: model.stream.bind(model) },
    registry: new ToolRegistry(tools),
    root: process.cwd(),
    approval: { approve: async () => true },
    signal: new AbortController().signal,
    skills: false,
  });
  return { result, receipts: messages.flatMap((m) => (m.role === 'tool' ? m.results : [])) };
}

function shell(id: string, command: string): ToolCall {
  return { id, name: 'run_command', args: { command } };
}

const failed = '[exit code: 1]\n--- stderr ---\nassertion failed';
test('alternating failed checks redirect once and interrupt when the other half returns', async () => {
  const calls = ['npm test', 'cargo test', 'npm test', 'cargo test', 'npm test', 'cargo test'].map((c, i) =>
    shell(String(i), c),
  );
  const executed: string[] = [];
  const { result, receipts } = await scenario(calls, [
    {
      name: 'run_command',
      description: '',
      parameters: {},
      async execute(args) {
        executed.push(String(args.command));
        return failed;
      },
    },
  ]);
  assert.equal(result.outcome, 'interrupted');
  assert.deepEqual(executed, ['npm test', 'cargo test', 'npm test', 'cargo test']);
  assert.deepEqual(
    receipts.slice(-2).map((r) => [r.callId, r.status]),
    [
      ['4', 'not-executed'],
      ['5', 'not-executed'],
    ],
  );
});

test('a successful edit allows the same test on the next revision', async () => {
  let edited = false;
  const { receipts } = await scenario(
    [
      shell('a', 'npm test'),
      shell('b', 'npm test'),
      { id: 'edit', name: 'edit_file', args: { path: 'index.html' } },
      shell('c', 'npm test'),
    ],
    [
      {
        name: 'run_command',
        description: '',
        parameters: {},
        async execute() {
          return edited ? '[exit code: 0]' : failed;
        },
      },
      {
        name: 'edit_file',
        description: '',
        parameters: {},
        async execute() {
          edited = true;
          return 'saved';
        },
      },
    ],
  );
  assert.equal(receipts.at(-1)?.output, '[exit code: 0]');
});

test('new read results, changing snapshots, and explicit job polling keep reaching their tools', async () => {
  const tools = ['read_file', 'browse', 'job_output'].map((name) => ({
    name,
    description: '',
    parameters: {},
    async execute(_args: unknown, ctx: { callId?: string }) {
      return name === 'job_output' ? 'running' : String(ctx.callId);
    },
  }));
  const calls = Array.from({ length: 4 }, (_, i) => [
    { id: 'read' + i, name: 'read_file', args: { path: 'index.html' } },
    { id: 'view' + i, name: 'browse', args: { action: 'snapshot', tab: 1 } },
    { id: 'poll' + i, name: 'job_output', args: { job_id: 'job', wait: true } },
  ]).flat();
  const { receipts } = await scenario(calls, tools);
  assert.deepEqual(
    receipts.map((r) => r.output),
    calls.map((c) => (c.name === 'job_output' ? 'running' : c.id)),
  );
});

test('saved Browse probes preserve payload identity across CRLF and JSON key order', async () => {
  const probe = (extra: string, crlf: boolean, tab = 932786425) => {
    const code =
      'await page.reload(); return await page.evaluate(() => { ' +
      extra +
      'return typeof window.__debugFish; });';
    const json = crlf ? { timeoutMs: 60000, code } : { code, timeoutMs: 60000 };
    const command =
      "cat > /tmp/inkabi-req.json <<'EOF'\n" +
      JSON.stringify(json) +
      '\nEOF\nbrowse execute --tab ' +
      tab +
      ' --json "$(cat /tmp/inkabi-req.json)"';
    return crlf ? command.replaceAll('\n', '\r\n') : command;
  };
  const calls = [
    probe('', false),
    probe('const d = document.querySelector("script"); ', false),
    probe('', true),
    probe('', false, 2),
  ].map((c, i) => shell(String(i), c));
  const { receipts } = await scenario(calls, [
    {
      name: 'run_command',
      description: '',
      parameters: {},
      async execute() {
        return '[exit code: 0]\n--- stdout ---\ntab: 932786425\n\nfunction\n\nPage: 1 navigation';
      },
    },
  ]);
  assert.deepEqual(
    receipts.map((r) => r.status),
    ['ok', 'ok', 'not-executed', 'ok'],
  );
});

test('an unrelated read and a final answer cannot turn a stalled check into verified work', async () => {
  const { result, receipts } = await scenario(
    [
      shell('a', 'npm test'),
      shell('b', 'npm test'),
      shell('c', 'npm test'),
      { id: 'other', name: 'read_file', args: { path: 'notes.md' } },
    ],
    [
      {
        name: 'run_command',
        description: '',
        parameters: {},
        async execute() {
          return failed;
        },
      },
      {
        name: 'read_file',
        description: '',
        parameters: {},
        async execute() {
          return 'unrelated notes';
        },
      },
    ],
  );
  assert.equal(receipts.at(-2)?.status, 'not-executed');
  assert.equal(result.outcome, 'interrupted');
  assert.match(result.errorMessage ?? '', /npm test/);
});

test('different failure evidence for the same test permits another attempt', async () => {
  const outputs = [failed, failed + ' on case B', '[exit code: 0]'];
  const { result, receipts } = await scenario(
    ['a', 'b', 'c'].map((id) => shell(id, 'npm test')),
    [
      {
        name: 'run_command',
        description: '',
        parameters: {},
        async execute() {
          return outputs.shift()!;
        },
      },
    ],
  );
  assert.equal(result.outcome, 'complete');
  assert.equal(receipts.at(-1)?.output, '[exit code: 0]');
});

test('an unrelated model keeps its existing execution policy', async () => {
  const { receipts } = await scenario(
    ['a', 'b', 'c'].map((id) => shell(id, 'npm test')),
    [
      {
        name: 'run_command',
        description: '',
        parameters: {},
        async execute() {
          return failed;
        },
      },
    ],
    'compatible/example',
  );
  assert.deepEqual(
    receipts.map((r) => r.status),
    ['ok', 'ok', 'ok'],
  );
});

test('parser diagnostics generalize across CLIs while preserving the input path', async () => {
  const calls = ['lint source/a --level 1', 'lint source/a --level 2',
    'lint source/a --level 3', 'lint source/b --level 3'].map((command, index) => shell(String(index), command));
  const { receipts } = await scenario(calls, [{ name: 'run_command', description: '', parameters: {},
    async execute() { return '[exit code: 2]\n--- stderr ---\nlint: --level requires an argument'; } }]);
  assert.deepEqual(receipts.map(receipt => receipt.status), ['ok', 'ok', 'not-executed', 'ok']);
});

// Compare the requested target and the observed page state, including intervening reads.
test('a changed browser reading or different target permits another click', async () => {
  const wrapper = (code: string) => "cat > /tmp/probe.json <<'EOF'\n" + JSON.stringify({ code })
    + '\nEOF\nbrowse execute --tab 7 --json "$(cat /tmp/probe.json)"';
  const read = "return await page.evaluate(() => ({count: document.getElementById('total').textContent}));";
  const click = (index: number) => wrapper('const points = await page.evaluate(() => window.positions()); '
    + 'const p = points[' + index + ']; await page.mouse.click(p.x, p.y); ' + read);
  const commands = [click(0), click(0), click(1), wrapper(read), click(0), click(0), click(0), click(0)];
  const values = ['0', '0', '0', '1', '1', '1'];
  const { result, receipts } = await scenario(commands.map((c, i) => shell(String(i), c)), [{
    name: 'run_command', parameters: {}, description: '', async execute() {
      return '[exit code: 0]\n--- stdout ---\ntab: 7\n\n' + JSON.stringify({ count: values.shift() });
    },
  }]);
  assert.deepEqual(receipts.map(r => r.status), [...Array(6).fill('ok'), 'not-executed', 'not-executed']);
  assert.equal(result.outcome, 'interrupted');
});

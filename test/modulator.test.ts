import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Modulator } from '../src/agent/modulator.ts';
import { runAgentLoop } from '../src/agent/loop.ts';
import type { AgentMessage, ModelEvent, ToolResult } from '../src/agent/types.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { createFileTool, editFileTool } from '../src/tools/edit.ts';
import { runCommandTool } from '../src/tools/run.ts';

test('Modulator distinguishes inspections, denied commands and fresh check attempts', () => {
  const m = new Modulator();
  function observe(name: string, args: Record<string, string>, status: ToolResult['status'] = 'ok') {
    m.observe({ id: 'id', name, args }, { callId: 'id', name, status, output: '[exit code: 1]' });
  }
  observe('edit_file', { path: 'app.ts' }, 'error');
  observe('create_file', { path: 'README.md' });
  assert.equal(m.needsCheck(), false);
  observe('edit_file', { path: 'app.ts' });
  observe('run_command', { command: 'git diff' });
  observe('run_command', { command: 'npm test' }, 'error');
  assert.equal(m.needsCheck(), true);
  observe('run_command', { command: 'npm test' });
  assert.equal(m.needsCheck(), false);
  observe('create_file', { path: 'app.test.ts' });
  assert.equal(m.needsCheck(), true);
});

test('Modulator suggests native tools once after a successful shell rewrite', () => {
  const m = new Modulator();
  for (const [index, code] of [1, 0, 0].entries()) {
    m.observe({ id: 's', name: 'run_command', args: { command: 'echo ok > app.ts' } },
      { callId: 's', name: 'run_command', status: 'ok', output: '[exit code: ' + code + ']' });
    if (index !== 1) assert.equal(m.takeReminder(), undefined);
    else assert.match(m.takeReminder() ?? '', /edit_file/);
  }
});

for (const mode of ['enabled', 'disabled', 'last turn', 'denied']) {
  test('Modulator finish gate: ' + mode, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-modulator-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const messages: AgentMessage[] = [{ role: 'user', content: 'Create app.ts' }];
    let requests = 0;
    let shown = '';
    const result = await runAgentLoop(messages, {
      registry: new ToolRegistry([createFileTool, editFileTool, runCommandTool]),
      root, signal: new AbortController().signal, skills: false, modulator: mode !== 'disabled',
      maxTurns: mode === 'last turn' ? 2 : 5,
      approval: { async approve() { return mode !== 'denied'; } },
      hooks: { onText(delta) { shown += delta; } },
      model: { id: 'fixture/modulator', async *stream(req): AsyncGenerator<ModelEvent> {
        if (++requests === 1) {
          yield { type: 'tool-call', call: { id: 'create', name: 'create_file', args: { path: 'app.ts', content: 'export {};' } } };
          yield { type: 'finish', stopReason: 'tool-calls' };
          return;
        }
        if (requests === 3) assert.match(JSON.stringify(req.messages.at(-1)), /Run a relevant check/);
        yield { type: 'text-delta', text: requests === 2 ? 'first' : 'unverified' };
        yield { type: 'finish', stopReason: 'stop' };
      } },
    });
    assert.equal(result.outcome, 'complete');
    assert.equal(requests, mode === 'enabled' ? 3 : 2);
    assert.equal(shown, mode === 'enabled' ? 'unverified' : 'first');
  });
}

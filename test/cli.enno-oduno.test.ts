import { mountTestLean } from './lean-runtime.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ModelRequest } from '../src/agent/types.ts';

const chat = process.env.MODKH_TEST_CHAT ?? new URL('../src/cli/chat.ts', import.meta.url).href;
const fixed = process.env.MODKH_TEST_FIXED ?? new URL('../src/model/fixed.ts', import.meta.url).href;
const stateright = fileURLToPath(new URL('../native/stateright/target/debug/modkh-stateright', import.meta.url));
const proof = 'theorem goal (n : Nat) : n + 0 = n := rfl\n';
const call = (id: string, name: string, args: object) => ({ type: 'tool-call', call: { id, name, args } });
const batch = (...calls: object[]) => [...calls, { type: 'finish', stopReason: 'tool-calls' }];
const end = [{ type: 'text-delta', text: 'Done' }, { type: 'finish', stopReason: 'stop' }];

test('/enno-oduno is discoverable in the command menu', async () => {
  const terminal: typeof import('../src/cli/terminal.ts') = await import(process.env.MODKH_TEST_TERMINAL ?? '../src/cli/terminal.ts');
  assert.ok(terminal.COMMANDS.some(c => c.value === '/enno-oduno'));
  assert.ok(terminal.COMMANDS.some(c => c.value === '/lean' && c.detail?.includes('/lean install')));
});

for (const mode of ['unverified', 'passed', 'rejected', 'counterexample', 'denied', 'stale', 'collision'] as const) test('/enno-oduno generates inputs before verification: ' + mode,
  t => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-enno-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const fixture = mode === 'counterexample' ? 'bad' : 'good';
    const model = fs.readFileSync(new URL('./fixtures/formal/' + fixture + '.json', import.meta.url), 'utf8');
    const { schemaVersion: _version, ...modelFields } = JSON.parse(model);
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ permissions: mode === 'denied' ? 'none' : 'all', language: { autoInstall: false } }));
    const expected = mode === 'rejected' ? 'True' : '∀ n : Nat, n + 0 = n';
    fs.writeFileSync(path.join(root, 'Expected.lean'), 'def modkhExpected : Prop := ' + expected);
    const bound = mode === 'passed' || mode === 'rejected' || mode === 'counterexample';
    mountTestLean(root);
    const args = { cwd: root, model: 'fixed/scripted', stateright, ...(bound && { 'lean-contract': 'Expected.lean', 'lean-theorem': 'goal' }),
      ...(mode === 'collision' && { 'lean-contract': 'Proof.lean', 'lean-theorem': 'goal' }) };
    if (mode === 'stale') {
      fs.writeFileSync(path.join(root, 'Model.json'), model);
      fs.writeFileSync(path.join(root, 'Proof.lean'), proof);
    }
    if (mode === 'passed') fs.writeFileSync(path.join(root, 'Proof.lean'), '');
    const feature = 'export const addZero = n => n + 0;\n';
    const steps = mode === 'stale' ? [end, end] : [
      batch(call('early', 'create_file', { path: 'early.txt', content: 'wrong stage' })),
      ...(mode === 'unverified' ? [
        batch(call('invalid', 'write_stateright_model', { ...modelFields, path: 'other.json' })),
        batch(call('scalar', 'write_stateright_model', { ...modelFields, initial: 'on' })),
      ] : []),
      batch(call('model', 'write_stateright_model', modelFields)),
      batch(call('proof', 'write_lean_proof', { source: proof })),
      batch(call('feature', 'create_file', { path: 'counter.mjs', content: feature })),
      batch(call('check', 'run_command', { command: 'node --input-type=module -e "import {addZero} from \'./counter.mjs\'; if(addZero(3) !== 3) process.exit(1)"' })),
      end,
    ];
    const script = `import {runChat} from ${JSON.stringify(chat)}; import {FixedModel} from ${JSON.stringify(fixed)};
      import fs from 'node:fs'; const parent=new FixedModel(${JSON.stringify(steps)});
      await runChat({args:${JSON.stringify(args)},modelFactory:()=>parent});
      fs.writeFileSync('requests.json',JSON.stringify(parent.requests));`;
    const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root, env: { ...process.env, MODKH_HOME: root, MODKH_PLAIN: '1', MODKH_AGENTICREPLAY: '0' },
      input: '/enno-oduno\n/enno-oduno カウンターにゼロを足しても値を保つ機能\n' + (mode === 'denied' ? 'n\n' : '') + '/exit\n',
      timeout: 100000, encoding: 'utf8',
    });
    assert.equal(proc.status, 0, proc.stderr + proc.stdout);
    assert.match(proc.stdout, /使い方: \/enno-oduno/);
    assert.ok(!fs.existsSync(path.join(root, 'early.txt')));
    assert.ok(!fs.existsSync(path.join(root, 'other.json')));
    assert.equal(fs.existsSync(path.join(root, 'counter.mjs')), mode === 'passed');
    const sessions = fs.readdirSync(path.join(root, 'sessions')).map(f => fs.readFileSync(path.join(root, 'sessions', f), 'utf8').trim().split('\n').map(s => JSON.parse(s)));
    const parent = sessions.find(s => !s[0].parentSessionId)!;
    const runs = parent.filter(e => e.type === 'delegation' && e.record.state === 'finished').map(e => e.record);
    const requests: ModelRequest[] = JSON.parse(fs.readFileSync(path.join(root, 'requests.json'), 'utf8'));
    if (mode === 'collision') {
      assert.match(proc.stdout, /期待命題には生成先と別のファイル/);
      assert.equal(requests.length, 0);
    } else {
      assert.match(requests[0].system ?? '', /Model.json/);
      assert.ok(requests[0].messages.some(m => m.role === 'user' && m.content.includes('カウンターにゼロ')));
      assert.deepEqual(requests[0].tools.map(tool => tool.name).sort(), ['list_files', 'read_file', 'search_files', 'write_lean_proof', 'write_stateright_model']);
    }
    if (mode === 'stale') {
      assert.equal(runs.length, 0);
      assert.match(proc.stdout, /準備が未完了/);
      return;
    }
    if (mode === 'denied' || mode === 'collision') {
      assert.equal(runs.length, 0);
      assert.ok(!fs.existsSync(path.join(root, 'Model.json')));
      assert.ok(!fs.existsSync(path.join(root, 'Proof.lean')));
      return;
    }
    assert.equal(fs.readFileSync(path.join(root, 'Model.json'), 'utf8'), model);
    assert.equal(fs.readFileSync(path.join(root, 'Proof.lean'), 'utf8'), proof);
    assert.deepEqual(runs.map(r => r.pluginId), ['modkh-micro-zenki', 'modkh-micro-goki']);
    const front = JSON.parse(runs[0].result.formalEvidence[0].output);
    if (mode === 'counterexample') {
      assert.equal(front.status, 'failed');
      assert.deepEqual(front.result.counterexample, ['0', '1', '2']);
      assert.match(proc.stdout, /前鬼 failed/);
      return;
    }
    assert.equal(front.status, 'passed');
    if (mode === 'passed') {
      assert.equal(fs.readFileSync(path.join(root, 'counter.mjs'), 'utf8'), feature);
      const receipts = requests.at(-1)!.messages.flatMap(m => m.role === 'tool' ? m.results : []);
      assert.deepEqual(receipts.filter(r => r.name === 'run_subagent' || r.callId === 'feature' || r.callId === 'check').map(r => [r.name, r.status]),
        [['run_subagent', 'ok'], ['run_subagent', 'ok'], ['create_file', 'ok'], ['run_command', 'ok']]);
      assert.match(proc.stdout, /形式検証は合格/);
      assert.equal(JSON.parse(runs[1].result.formalEvidence[0].output).proofStatus, 'proved');
    } else if (mode === 'rejected') {
      assert.match(proc.stdout, /形式検証は不合格/);
      assert.equal(JSON.parse(runs[1].result.formalEvidence[0].output).proofStatus, 'rejected');
    } else {
      assert.match(proc.stdout, /未検証/);
      assert.doesNotMatch(proc.stdout, /形式検証は合格/);
      assert.match(proc.stdout, /未知の引数: path/);
      assert.match(proc.stdout, /初期状態を配列で/);
    }
  });

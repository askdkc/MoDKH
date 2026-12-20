import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgentLoop } from '../src/agent/loop.ts';
import { prepareSkillContext } from '../src/agent/skills.ts';
import type { AgentMessage } from '../src/agent/types.ts';
import { FixedModel } from '../src/model/fixed.ts';
import { SessionStore } from '../src/session/store.ts';
import { ToolRegistry, defaultTools } from '../src/tools/registry.ts';
import { runShellProcess, TextSink } from '../src/tools/shell-process.ts';
import { APICallError } from 'ai';
import { providerErrorMessage } from '../src/model/ai-sdk.ts';
import { outputBudget } from '../src/model/context-window.ts';
import { projectRecall } from '../src/memory/context.ts';
import { collectWorkProgress } from '../src/agent/work-progress.ts';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { reviewDiff } from '../src/cli/diff-review.ts';
import { diagnoseReplay } from '../src/replay/diagnose.ts';
import { learnFromTurn, lookupLessons, manageLessons } from '../src/memory/lessons.ts';
import { openKiokukoMemory } from '../src/memory/kiokuko.ts';

function workspace(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-port-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('coding automatically includes the short pstack loop and leaves full pstack opt-in', t => {
  const skills = prepareSkillContext('実装を修正する', workspace(t));
  assert.ok(skills.selected.includes('kiokuko-pstack'));
  assert.ok(!skills.selected.includes('pstack'));
  assert.match(skills.text, /remote run exists for the exact revision/);
});

test('resume and list reject a history belonging to another session without deleting the file', t => {
  const root = workspace(t);
  const store = new SessionStore(root);
  const session = store.create(root, 'fixed/test');
  const file = path.join(root, 'duplicate.jsonl');
  fs.copyFileSync(path.join(root, session.id + '.jsonl'), file);
  assert.throws(() => store.load('duplicate'), /ID/);
  assert.deepEqual(store.list().map(row => row.id), [session.id]);
  assert.ok(fs.existsSync(file));
});

test('an approved edit cannot change another name hard-linked to the original inode', async t => {
  const root = workspace(t);
  const target = path.join(root, 'file');
  fs.writeFileSync(target, 'before', { mode: 0o750 });
  fs.linkSync(target, path.join(root, 'other'));
  const result = await new ToolRegistry(defaultTools()).executeOne({
    id: 'x', name: 'edit_file', args: { path: 'file', old_string: 'before', new_string: 'after' },
  }, { root, approval: { approve: async () => true } });
  assert.equal(result.status, 'ok', result.output);
  assert.equal(fs.readFileSync(target, 'utf8'), 'after');
  assert.equal(fs.readFileSync(path.join(root, 'other'), 'utf8'), 'before');
  assert.equal(fs.statSync(target).mode & 0o777, 0o750);
});

test('command output keeps split UTF-8 and exact-fit head and tail without gaps', async t => {
  const result = await runShellProcess("printf '\\360\\237'; sleep 0.08; printf '\\230\\200'", workspace(t));
  assert.equal(result.stdout, '😀');
  const sink = new TextSink(8);
  sink.push('abc'); sink.push('defgh');
  assert.equal(sink.text(), 'abcdefgh');
  sink.push('𠮷'.repeat(100));
  assert.ok(sink.retainedLength <= 8);
  assert.ok(!/[\uD800-\uDFFF]/u.test(sink.read(0).text + sink.text()));
});

test('text continuations retain the visible ending, are bounded and never replay a partial tool', async t => {
  const model = new FixedModel(['first', 'second', 'third', 'fourth', 'unexpected'].map(text =>
    [{ type: 'text-delta', text }, { type: 'finish', stopReason: 'length' }]));
  const messages: AgentMessage[] = [{ role: 'user', content: 'Explain the output' }];
  const result = await runAgentLoop(messages, {
    root: workspace(t), model, registry: new ToolRegistry([]), signal: new AbortController().signal,
    approval: { approve: async () => false }, continueText: true,
  });
  assert.equal(result.outcome, 'error');
  assert.equal(model.requests.length, 4);
  assert.match(JSON.stringify(model.requests[1].messages.at(-1)), /first/);
});

test('output defaults leave at least one quarter for input with a strict boundary', () => {
  assert.deepEqual(outputBudget(10000, 7500), { inputThreshold: 2500, maxOutputTokens: undefined });
  assert.deepEqual(outputBudget(10000, 7501), { inputThreshold: 7500, maxOutputTokens: 2500 });
  assert.equal(outputBudget(200000, 200000).maxOutputTokens, 32768);
  assert.equal(outputBudget(10000).inputThreshold, 7500);
});

test('a long OpenCode rejection is classified before display truncation, only on capacity errors', () => {
  const rejection = (statusCode: number, suffix: string) => new APICallError({
    message: 'x'.repeat(400), url: 'https://example.invalid', requestBodyValues: {},
    statusCode, responseBody: JSON.stringify({ error: { message: 'y'.repeat(600) + suffix } }),
  });
  for (const status of [400, 413]) {
    assert.equal(providerErrorMessage(rejection(status, ' context_window_exceeded')), 'context_length_exceeded');
  }
  assert.equal(providerErrorMessage(rejection(401, ' context_window_exceeded')), 'x'.repeat(300));
  assert.equal(providerErrorMessage(rejection(400, ' too many output tokens')), 'x'.repeat(300));
});

test('bounded memory delivery retains contradictions and reports omissions', () => {
  const edges = Array.from({ length: 600 }, () => ({ type: 'supports', from: 'a', to: 'b' }));
  edges.push({ type: 'contradicts', from: 'b', to: 'a' });
  const projection = projectRecall(JSON.stringify({ items: [{ entryId: 'a' }, { entryId: 'b' }],
    relationDelivery: { status: 'complete', edges } }));
  assert.ok(projection.partial);
  assert.ok(Buffer.byteLength(projection.text!) <= 65536);
  assert.equal(JSON.parse(projection.text!).relations[0].type, 'contradicts');
  assert.equal(projectRecall('{"items":[]}').omitted, 'empty');
  assert.equal(projectRecall('{"memoryPolicy":{"contextWithheld":true}}').omitted, 'withheld');
});

test('long verification runs retain the earlier failure and first recovery', () => {
  const messages: AgentMessage[] = [];
  for (let index = 0; index < 100; index++) {
    const id = String(index);
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'run_command', args: { command: 'npm test' } }] },
      { role: 'tool', results: [{ callId: id, name: 'run_command', status: 'ok', output: '[exit code: ' + (index === 10 ? 1 : 0) + ']\nrun ' + id }] });
  }
  const results = collectWorkProgress(messages, 0).observations;
  assert.deepEqual(results.map(r => r.id), ['10', '11', '96', '97', '98', '99']);
});

test('Git review suppresses both sides of a sensitive rename and sends only selected untracked files without tools', async t => {
  const root = workspace(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  fs.writeFileSync(path.join(root, '.env'), 'ORIGINAL_PRIVATE_VALUE');
  fs.writeFileSync(path.join(root, 'public.txt'), 'before');
  git('add', '-f', '.env', 'public.txt');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial');
  git('mv', '.env', 'renamed.txt');
  fs.writeFileSync(path.join(root, 'public.txt'), 'ordinary change');
  fs.writeFileSync(path.join(root, 'untracked.txt'), 'only if selected');
  const model = new FixedModel([[{ type: 'text-delta', text: 'reviewed' }, { type: 'finish', stopReason: 'stop' }]]);
  let output = '';
  await reviewDiff('/diff review', root, model, new AbortController().signal, text => { output += text; }, () => {});
  assert.equal(model.requests.length, 1, output);
  assert.deepEqual(model.requests[0].tools, []);
  assert.match(output, /reviewed/);
  assert.match(JSON.stringify(model.requests[0]), /ordinary change/);
  assert.doesNotMatch(output + JSON.stringify(model.requests[0]), /ORIGINAL_PRIVATE_VALUE|\.env|renamed.txt|only if selected/);
  await reviewDiff('/diff -- untracked.txt', root, null, new AbortController().signal, text => { output += text; }, () => {});
  assert.match(output, /only if selected/);
});

test('diagnose a sealed delta recording and distinguish damaged or interrupted evidence without exposing content', async t => {
  const root = workspace(t);
  const dir = path.join(root, '.agenticreplay', 'runs', 'run_ab1234');
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const write = (file: string, value: string | Buffer) => {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, value, { mode: 0o600 });
  };
  const blob = (id: string) => 'blobs/' + id.slice(0, 2) + '/' + id;
  const base = 'abcOLDxyz', final = 'abcNEWxyz';
  const header = Buffer.alloc(41);
  header.write(digest(base), 'hex');
  header.writeUInt32BE(3, 32); header.writeUInt32BE(3, 36); header[40] = 1;
  write(blob(digest(base)) + '.gz', gzipSync(base));
  write(blob(digest(final)) + '.delta', Buffer.concat([header, gzipSync('NEW')]));
  const line = JSON.stringify({ seq: 0, type: 'request', actor: 'model', payload: { $blob: 'sha256:' + digest(final), bytes: final.length } }) + '\n';
  const run = () => diagnoseReplay(root, 'run_ab1234', new AbortController().signal);
  write('events.jsonl', line);
  assert.equal((await run()).status, 'unfinished');
  write('manifest.json', JSON.stringify({ run_id: 'run_ab1234', cwd: root, ended_at: 'now', counts: { events: 1 },
    integrity: { events_sha256: digest(line) }, capture: { status: 'complete' } }));
  assert.deepEqual(await run(), { status: 'checked', events: 1, blobs: 1 });
  write('events.jsonl', line + '{');
  assert.equal((await run()).status, 'torn_tail');
  write('events.jsonl', line.replace('"seq":0', '"seq":2'));
  assert.equal((await run()).status, 'sequence_gap');
  write('events.jsonl', line);
  write(blob(digest(base)) + '.gz', gzipSync('not the base'));
  assert.equal((await run()).status, 'blob_mismatch');
});

test('current memory profile binds the policy and project, enforces native approval and honors decline', async t => {
  const server = String.raw`
    let capture;
    const write = value => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...value })+'\n');
    const result = (id, obj) => write({id,result:{content:[{type:'text',text:JSON.stringify(obj)}]}});
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const m = JSON.parse(line);
      if (m.id == null) return;
      if (m.method === 'initialize') {
        if (!m.params.capabilities.elicitation.form) process.exit(2);
        return write({id:m.id,result:{}});
      }
      if (m.id === 'ask') {
        const saved = m.result.action === 'accept' && m.result.content?.choice === 'save';
        return result(capture, {source:'kiokuko',scope:'global',enabled:true,
          review:{status:saved?'saved':'declined'},items:saved?[{workspace:'global',entryId:'abc'}]:[]});
      }
      const args = m.params.arguments;
      if (m.params.name === 'memory_policy') return result(m.id, {schemaVersion:1, scope:'global',
        access:'read-write', policyVersion:'v1', policyDigest:'a'.repeat(64),instructions:'Read only allowed projects.',
        projects:[{repositoryId:'repo_a',displayName:'A',access:'read'}]});
      if (args.policy.version !== 'v1' || args.policy.digest !== 'a'.repeat(64) || !args.policy.read) process.exit(3);
      if (m.params.name === 'memory_recall') return result(m.id, {schemaVersion:1,source:'kiokuko',
        scope:'project',project:args.project,memoryPolicy:{policyVersion:'v1'},items:[{content:args.query}]});
      const row = args.memories[0];
      capture = m.id;
      write({id:'ask',method:'elicitation/create',params:{mode:'form',
        message:'1. '+row.title+'\nRemember: '+row.body+'\nUse in: All projects and conversations',
        requestedSchema:{properties:{choice:{enum:['save','decline']}}}}});
    });
  `;
  const memory = openKiokukoMemory(true, { command: process.execPath, args: ['-e', server] });
  t.after(() => memory.close());
  assert.equal(await memory.recall('testing', 'repo_b'), null);
  assert.match((await memory.recall('testing', 'repo_a'))!, /testing/);
  const item = { title: 'テスト', subject: 'テスト', body: '実行結果を表示する' };
  assert.equal(await memory.captureIfApproved(item, async display => {
    assert.match(display, /実行結果を表示する/);
    return false;
  }), 'declined');
  assert.equal(await memory.captureIfApproved(item, async () => true), 'saved');
  assert.equal(await memory.captureIfApproved({ title: 'answer', body: 'not a preference' }, async () => true), 'unavailable');
});

test('a session replaced after loading never receives another turn', t => {
  const root = workspace(t);
  const store = new SessionStore(root);
  const session = store.create(root, 'fixed/test');
  const another = store.create(root, 'fixed/test');
  const target = path.join(root, session.id + '.jsonl');
  fs.renameSync(path.join(root, another.id + '.jsonl'), target);
  assert.throws(() => session.append({ role: 'user', content: 'private question' }), /保存先が変更/);
  assert.doesNotMatch(fs.readFileSync(target, 'utf8'), /private question/);
});

test('continuation stops on repeated prose and on partial tool input', async t => {
  for (const partial of [true, false]) {
    const model = new FixedModel([0, 1, 2].map(() => [
      ...(partial ? [{ type: 'activity' as const, stage: 'tool-input' as const }] : []),
      { type: 'text-delta', text: 'same' }, { type: 'finish', stopReason: 'length' },
    ]));
    const result = await runAgentLoop([{ role: 'user', content: 'explain' }], {
      root: workspace(t), model, registry: new ToolRegistry([]), signal: new AbortController().signal,
      approval: { approve: async () => false }, continueText: true,
    });
    assert.equal(result.outcome, 'error');
    assert.equal(model.requests.length, partial ? 1 : 2);
  }
});

test('repository lessons require reviewed evidence, support bilingual recall and update by title in only one workspace', async t => {
  const home = workspace(t);
  const previous = process.env.MODKH_HOME;
  process.env.MODKH_HOME = home;
  t.after(() => { if (previous === undefined) delete process.env.MODKH_HOME; else process.env.MODKH_HOME = previous; });
  const root = workspace(t);
  const messages: AgentMessage[] = [{ role: 'user', content: 'Fix the compiler test' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'check', name: 'run_command', args: { command: 'npm test' } }] },
    { role: 'tool', results: [{ callId: 'check', name: 'run_command', status: 'ok', output: '[exit code: 0]\npassed' }] }];
  async function learn(body: string, approve: boolean, id = 'check') {
    const model = new FixedModel([[{ type: 'text-delta', text: JSON.stringify({ title: 'compiler',
      body, keywords: ['コンパイラ', 'compiler'], evidence: [id] }) }, { type: 'finish', stopReason: 'stop' }]]);
    await learnFromTurn(root, 'test', messages, model, async detail => {
      assert.equal(id, 'check');
      assert.ok(detail.includes(body));
      return approve;
    }, new AbortController().signal, () => {});
    assert.deepEqual(model.requests[0].tools, []);
  }
  await learn('invalid', true, 'missing');
  await learn('declined', false);
  assert.equal(await lookupLessons(root, 'compiler'), undefined);
  await learn('first version', true);
  assert.match((await lookupLessons(root, 'コンパイラ'))!, /first version/);
  await learn('second version', true);
  const items = JSON.parse((await lookupLessons(root, 'Compiler'))!);
  assert.equal(items.length, 1);
  assert.equal(items[0].body, 'second version');
  assert.equal(items[0].revision, 2);
  assert.equal(await lookupLessons(workspace(t), 'コンパイラ'), undefined);
  assert.equal(await lookupLessons(root, 'unrelated'), undefined);
  const signal = new AbortController().signal;
  assert.match(await manageLessons(root, '/learn list', async () => false, signal), /v2.*compiler/);
  const command = '/learn forget ' + items[0].id;
  await manageLessons(root, command, async () => false, signal);
  assert.ok(await lookupLessons(root, 'compiler'));
  await manageLessons(root, command, async () => { await learn('newer', true); return true; }, signal);
  assert.match((await lookupLessons(root, 'compiler'))!, /newer/);
  await manageLessons(root, command, async () => true, signal);
  assert.equal(await lookupLessons(root, 'compiler'), undefined);
});

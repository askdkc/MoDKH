import test from 'node:test';
import { BrowseTabs } from '../src/tools/browse.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SessionStore } from '../src/session/store.ts';
import { FixedModel } from '../src/model/fixed.ts';
import { ToolRegistry, defaultTools } from '../src/tools/registry.ts';
import { runAgentLoop } from '../src/agent/loop.ts';
import type { AgentMessage, ApprovalGate } from '../src/agent/types.ts';

function tmpHome(): { home: string; store: SessionStore } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-sess-'));
  return { home, store: new SessionStore(path.join(home, 'sessions')) };
}

const alwaysYes: ApprovalGate = { approve: async () => true };

test('セッションはJSONLへ追記保存され、読み込みで復元される', async () => {
  const { home, store } = tmpHome();
  try {
    const s = store.create('/tmp/proj', 'fixed/scripted');
    s.append({ role: 'user', content: '最初の依頼' });
    s.append({
      role: 'assistant',
      content: '調べます',
      toolCalls: [{ id: 't1', name: 'read_file', args: { path: 'a.txt' } }],
    });
    s.append({
      role: 'tool',
      results: [
        { callId: 't1', name: 'read_file', status: 'ok', output: '内容' },
        { callId: 't2', name: 'run_command', status: 'unknown', output: '中断により結果不明' },
      ],
    });
    s.setStatus('interrupted');

    const loaded = store.load(s.id);
    assert.equal(loaded.id, s.id);
    assert.equal(loaded.cwd, '/tmp/proj');
    assert.equal(loaded.model, 'fixed/scripted');
    assert.equal(loaded.status, 'interrupted');
    assert.equal(loaded.messages.length, 3);
    assert.equal(loaded.messages[0].role, 'user');
    const toolMsg = loaded.messages[2];
    assert.equal(toolMsg.role, 'tool');
    if (toolMsg.role === 'tool') {
      assert.equal(toolMsg.results[1].status, 'unknown');
    }
    assert.equal(loaded.unknownToolResults().length, 1);
    // 保存先にJSONLが1つある
    assert.equal(fs.readdirSync(path.join(home, 'sessions')).filter((f) => f.endsWith('.jsonl')).length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('再開後のモデル要求には結果不明ツールが渡り、自動再実行は起きない', async () => {
  const { home, store } = tmpHome();
  try {
    // セッション作成: 中断されて結果不明の run_command が1つ残る
    const s = store.create('/tmp/proj', 'fixed/scripted');
    s.append({ role: 'user', content: '実行して' });
    s.append({
      role: 'assistant',
      content: '実行します',
      toolCalls: [{ id: 'k1', name: 'run_command', args: { command: 'sleep 100' } }],
    });
    s.append({
      role: 'tool',
      results: [{ callId: 'k1', name: 'run_command', status: 'unknown', output: '中断により結果不明' }],
    });
    s.setStatus('interrupted');

    // 実行カウンタ付きレジストリ
    let executions = 0;
    const reg = new ToolRegistry([
      ...defaultTools().map((t) => ({
        ...t,
        execute: async (args: Record<string, unknown>, ctx: never) => {
          executions++;
          return t.execute(args, ctx);
        },
      })),
    ]);

    // 再開: モデルは不明結果を見て別の安全なツールを要求する
    const model = new FixedModel([
      [
        { type: 'tool-call', call: { id: 'k2', name: 'run_command', args: { command: 'echo done' } } },
        { type: 'finish', stopReason: 'tool-calls' },
      ],
      [{ type: 'text-delta', text: '完了しました' }, { type: 'finish', stopReason: 'stop' }],
    ]);
    const loaded = store.load(s.id);
    loaded.setStatus('active');
    const messages = loaded.messages;
    const r = await runAgentLoop(messages, {
      model,
      registry: reg,
      root: fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-resume-')),
      signal: new AbortController().signal,
      approval: alwaysYes,
    });
    assert.equal(r.outcome, 'complete');
    // 1回目の要求に不明結果が含まれる(モデルが状態を把握できる)
    const firstReq = model.requests[0];
    const toolMsg = firstReq.messages.find((m) => m.role === 'tool');
    assert.ok(toolMsg && toolMsg.role === 'tool');
    assert.equal(toolMsg.results[0].status, 'unknown');
    // 新しい呼び出し1件だけが実行された。結果不明だった k1 は再実行されていない
    assert.equal(executions, 1);
    // 中断の痕跡が続く会話にも残る
    assert.equal(loaded.messages.filter((m) => m.role === 'tool').length, 2);
    assert.equal(loaded.unknownToolResults().length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('resume distinguishes pre-dispatch Browse errors from clicks with an unknown outcome', t => {
  const { home, store } = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const session = store.create(home, 'compatible/qwen4-35b');
  const tab = 932788428;
  const click = { action: 'click', tab, ref: 'e1' };
  const hidden = 'Ref e1 (button "スタート") is hidden (waited 9999 ms for it to become visible)';
  const gone = `Tab ${tab} is gone (the tab was closed in the browser). Open another with navigate (without tab), or list the tabs you can use with tabs.`;
  function record(id: string, args: Record<string, unknown>, output: string) {
    session.append({ role: 'assistant', content: '', toolCalls: [{ id, name: 'browse', args }] });
    session.append({ role: 'tool', results: [{ callId: id, name: 'browse', status: 'unknown', output }] });
  }
  record('hidden', click, hidden + '\n');
  record('blocked', click, '前回要求(hidden)が結果不明で、同一操作または別操作と確認できない。新しいIDでも再送せず状態を確認する');
  const attachTimeout = 'Target.setAutoAttach did not answer within 10000 ms on tab 932788796';
  record('attach', { action: 'navigate', url: 'http://localhost:4173' }, attachTimeout);
  record('after-dispatch', { action: 'navigate', url: 'http://localhost:4173' }, 'Navigation dispatched to tab 42.\n' + attachTimeout);
  record('closed', { action: 'reload', tab }, gone);
  record('missing', click, 'Unknown snapshot ref: e1; call snapshot to get current refs');
  const covered = 'Can\'t reach button "ポーズ": <div class="overlay" id="screen-paused">…</div> is on top of it at (487, 33). Close or dismiss what covers it (for example press Escape, or click its close button), scroll, or pass force: true to send the input anyway.';
  record('covered', click, covered + '\n');
  record('blocked-force', { ...click, force: true }, '前回要求(covered)が結果不明で、同一操作または別操作と確認できない。新しいIDでも再送せず状態を確認する');
  record('forced', { ...click, force: true }, covered);
  record('fill', { ...click, action: 'fill', text: 'x' }, covered);
  record('partial', click, covered.split(' Close or dismiss')[0]);
  record('mixed', click, covered + '\nclick was dispatched before disconnect');
  record('different-ref', { ...click, ref: 'e2' }, hidden);
  record('different-tab', { action: 'reload', tab: 12 }, gone);
  record('post-click', click, hidden + '\nclick was dispatched before disconnect');
  record('disconnect', click, 'relay unreachable');
  record('read-disconnect', { action: 'snapshot', tab }, 'relay unreachable');
  session.append({ role: 'assistant', content: '', toolCalls: [{ id: 'lost-shot', name: 'browse', args: { action: 'screenshot', tab } }] });
  record('offscreen', { action: 'click', tab, x: 900, y: 80.5 }, 'x/y (900, 80.5) is outside the viewport (800×640 CSS pixels); x/y are viewport coordinates. Scroll first, or click a ref');
  record('other-point', { action: 'click', tab, x: 5, y: 2 }, 'x/y (900, 80.5) is outside the viewport (800×640 CSS pixels); x/y are viewport coordinates. Scroll first, or click a ref');
  record('disabled-field', { action: 'fill', tab, ref: 'e1', text: 'a' }, 'textbox "Name" is read-only; waited 10000 ms');
  record('partial-fill', { action: 'fill', tab, ref: 'e1', text: 'a' }, 'Clicking checkbox (e1) did not change its checked state');
  record('frame', { ...click, ref: 'f1a2' }, 'Aria ref f1a2 was captured in an iframe that is gone; call snapshot again');
  session.append({ role: 'assistant', content: '', toolCalls: [{ id: 'no-receipt', name: 'browse', args: click }] });
  const file = path.join(home, 'sessions', session.id + '.jsonl');
  const journal = fs.readFileSync(file, 'utf8');
  const loaded = store.load(session.id);
  assert.deepEqual(loaded.unknownToolResults().map(r => r.callId), ['after-dispatch', 'forced', 'fill', 'partial', 'mixed', 'different-ref', 'different-tab', 'post-click', 'disconnect', 'other-point', 'partial-fill', 'no-receipt']);
  const results = loaded.messages.flatMap(m => m.role === 'tool' ? m.results : []);
  assert.deepEqual(results.filter(r => r.status === 'not-executed').map(r => r.callId), ['hidden', 'blocked', 'attach', 'closed', 'missing', 'covered', 'blocked-force', 'offscreen', 'disabled-field', 'frame']);
  assert.equal(fs.readFileSync(file, 'utf8'), journal);
});

test('session list が一覧を返し、完了状態も区別する', async () => {
  const { home, store } = tmpHome();
  try {
    const a = store.create('/tmp/a', 'fixed/scripted');
    a.setStatus('complete');
    const b = store.create('/tmp/b', 'fixed/scripted');
    const listed = store.list();
    assert.equal(listed.length, 2);
    // 新しいものが先
    assert.equal(listed[0].id, b.id);
    const aRow = listed.find((x) => x.id === a.id);
    assert.ok(aRow);
    assert.equal(aRow.status, 'complete');
    assert.equal(listed.find((x) => x.id === b.id)?.status, 'active');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('存在しないIDの再開は明確なエラーになる', async () => {
  const { home, store } = tmpHome();
  try {
    assert.throws(() => store.load('no-such-session'), /見つからない/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a resumed preview offers the acknowledged entry URL only for its original tab', t => {
  const { home, store } = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const session = store.create(home, 'fixed/scripted');
  const entry = { action: 'navigate', url: 'https://example.com/preview', keepVisible: true };
  for (const [id, args, status, output] of [
    ['open', entry, 'ok', '{"tab":12}'],
    ['elsewhere', { action: 'navigate', url: 'https://example.com/other', tab: 97 }, 'ok', '{"tab":97}'],
    ['lost', { action: 'navigate', url: 'https://example.com/lost' }, 'unknown', 'lost response'],
  ] as const) {
    session.append({ role: 'assistant', content: '', toolCalls: [{ id, name: 'browse', args }] });
    session.append({ role: 'tool', results: [{ callId: id, name: 'browse', status, output }] });
  }
  const tabs = new BrowseTabs(store.load(session.id).messages);
  assert.deepEqual(tabs.previousNavigation(), entry);
  assert.deepEqual(tabs.previousNavigation('12'), entry);
  assert.equal(tabs.previousNavigation(97), undefined);
});

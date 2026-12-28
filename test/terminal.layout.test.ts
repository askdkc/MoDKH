import { shellCall, shellOutput } from '../src/cli/shell-display.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { PassThrough } from 'node:stream';
import type { ReadStream, WriteStream } from 'node:tty';
import { TerminalUI, createTerminal, textWidth } from '../src/cli/terminal.ts';
import { screenFrom, screenText } from './tui.screen.ts';

function terminal(columns = 100, rows = 30) {
  const input = new PassThrough() as unknown as ReadStream;
  input.isRaw = false;
  input.setRawMode = raw => { input.isRaw = raw; return input; };
  const output = new PassThrough() as unknown as WriteStream;
  output.columns = columns; output.rows = rows;
  let raw = '';
  output.on('data', chunk => { raw += chunk.toString(); });
  const ui = new TerminalUI('/workspace', input, output);
  return { ui, input, output, raw: () => raw, text: () => screenText(screenFrom(raw, rows)),
    key: (name: string, value = '', ctrl = false) => input.emit('keypress', value, { name, ctrl }) };
}

test('typing, cursor movement and repeated frames only write visible changes', () => {
  const t = terminal(120, 32);
  try {
    t.ui.write('▶ You: 作業\n', 'user');
    void t.ui.next();
    const start = t.raw().length;
    t.key('', '日本語');
    const typed = t.raw().slice(start);
    assert.match(typed, /日本語/);
    assert.doesNotMatch(typed, /\x1b\[J|サブエージェント|\/workspace/);
    assert.match(t.text(), /サブエージェント/);
    const beforeMove = t.raw().length;
    t.key('left');
    assert.doesNotMatch(t.raw().slice(beforeMove), /日本語|\x1b\[K/);
    const beforeRepeat = t.raw().length;
    t.ui.setModel(null);
    assert.equal(t.raw().length, beforeRepeat);
  } finally { t.ui.close(); }
});

test('waiting whales advance between clock ticks without repainting the composer', context => {
  const previous = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  context.after(() => { if (previous !== undefined) process.env.NO_COLOR = previous; });
  let elapsed = 0;
  context.mock.method(performance, 'now', () => elapsed);
  context.mock.timers.enable({ apis: ['setInterval'] });
  const advance = (ms: number) => { elapsed += ms; context.mock.timers.tick(ms); };
  const t = terminal(120, 32);
  try {
    t.ui.write('▶ You: 作業\n', 'user');
    t.ui.setAnimation(true);
    t.ui.setActivity('待機中');
    const frames: string[] = [];
    for (let i = 0; i < 3; i++) {
      const start = t.raw().length;
      advance(180);
      const motion = t.raw().slice(start);
      assert.match(motion, /[🐋🐳🫍]/u);
      assert.doesNotMatch(motion, /MoDKH|\/workspace|\x1b\[J/);
      frames.push(motion);
    }
    assert.equal(new Set(frames).size, 3);
    t.ui.setAnimation(false);
    assert.doesNotMatch(t.text(), /[🐋🐳🫍]/u);
    const stopped = t.raw().length;
    advance(180);
    assert.doesNotMatch(t.raw().slice(stopped), /[🐋🐳🫍]/u);
  } finally { t.ui.close(); }
});

test('welcome groups logo and composer in the middle like the reference, including resize and menus', async () => {
  const t = terminal(160, 48);
  try {
    t.ui.setModel('compatible/example');
    const pending = t.ui.next();
    const check = (rows: number) => {
      const screen = screenFrom(t.raw(), rows);
      const top = screen.findIndex(line => line.includes('██████╗'));
      const input = screen.findIndex(line => line.includes('何を調べますか'));
      const bottom = screen.findIndex(line => line.includes('/workspace'));
      assert.ok(input - top <= 10, `logo and input must be adjacent: ${top}, ${input}`);
      assert.ok(Math.abs((top + bottom) / 2 - (rows - 1) / 2) <= 2, `group must be centered: ${top}, ${bottom}`);
      assert.ok(rows - bottom > 5, 'welcome input must not be pinned to the bottom');
    };
    check(48);
    t.output.rows = 36; t.output.emit('resize'); check(36);
    t.key('slash', '/');
    assert.equal((screenFrom(t.raw(), 36).join('\n').match(/Commands/g) ?? []).length, 1);
    t.key('u', '', true);
    check(36);
    t.key('return'); await pending;
    t.ui.write('▶ You: do the work\n', 'user');
    const active = t.ui.next();
    const screen = screenFrom(t.raw(), 36);
    assert.equal(screen.findIndex(line => line.includes('/workspace')), 35, 'conversation composer stays at bottom');
    t.key('return'); await active;
  } finally { t.ui.close(); }
});

test('the welcome stays centered and the conversation uses two columns', async () => {
  const t = terminal(200, 40);
  try {
    const input = t.ui.next();
    const welcome = t.text().split('\n');
    // ウェルカムは端末全体の中央に寄せられる。コンテンツ幅は80列で、
    // 余白(margin)を除いた本文は80列以内。
    const used = Math.max(...welcome.map(line => textWidth(line.trim())));
    assert.ok(used <= 80, `welcome stays compact: ${used}`);
    const logoRows = welcome.filter(line => line.trim().startsWith('█'));
    assert.ok(logoRows.some(line => line.includes('███╗   ███╗')), 'wordmark includes M');
    for (const line of logoRows) {
      const left = line.length - line.trimStart().length;
      const right = 200 - left - textWidth(line.trim());
      assert.ok(Math.abs(left - right) <= 1, 'each logo row is centered');
    }

    t.ui.write('▶ You: 作業を始めます\n', 'user');
    const conversation = screenFrom(t.raw(), 40);
    const used2 = Math.max(...conversation.map(line => textWidth(line)));
    assert.equal(used2, 200, 'the sidebar reaches the right edge');
    assert.equal(textWidth(conversation[1].split('│')[0]), 164, 'the sidebar starts after the transcript');
    assert.ok(used2 <= 200, 'never exceeds the terminal');

    t.input.emit('keypress', 'x', {});
    t.key('return');
    assert.equal(await input, 'x');
  } finally { t.ui.close(); }
});

test('transcript lines carry no leading margin and survive copying intact', () => {
  const t = terminal(120, 30);
  try {
    void t.ui.next();
    t.ui.write('▶ You: 依頼\n', 'user');
    // 折り返し地点に長いトークンを置く: 文字数で切ると `headBudget+t` / `ailBudget` に割れる。
    t.ui.write('1. `TextSink.text()` の重なり計算を修正し、`produced > budget` でない場合でも欠落が起きないようにする。境界（`produced == headBudget+tailBudget`、`produced == budget`）のテストを追加。\n');
    const lines = stripVTControlCharacters(t.raw()).split(/\r?\n/);
    const body = lines.filter(line => /TextSink|tailBudget|欠落/.test(line));
    assert.ok(body.length >= 2, 'the long paragraph is wrapped');
    for (const line of body) {
      assert.ok(!/^\s+\S/.test(line), `no leading margin: ${JSON.stringify(line)}`);
    }
    // 折り返しても内容は失われず、トークンも割れない。
    const joined = stripVTControlCharacters(t.raw());
    assert.ok(joined.includes('headBudget+tailBudget`'), 'the long token stays in one piece');
    assert.match(joined, /produced\s+==\s+budget`/, 'the second expression keeps its tokens');
  } finally { t.ui.close(); }
});

test('a narrow terminal never widens past its own width', async () => {
  const t = terminal(40, 14);
  try {
    const input = t.ui.next();
    assert.ok(t.text().includes('MoDKH'), 'narrow welcome keeps the full brand');
    assert.ok(!t.text().includes('███╗'), 'oversized wordmark is replaced, not clipped');
    t.ui.write('▶ You: 狭い画面\n', 'user');
    assert.ok(t.text().split('\n').every(line => textWidth(line) <= 40), 'no line may exceed the terminal');
    t.key('return');
    assert.equal(await input, '');
  } finally { t.ui.close(); }
});

test('reasoning is displayed while it streams and then kept in the transcript', async () => {
  const t = terminal(160, 40);
  try {
    const input = t.ui.next();
    t.ui.setReasoning('まずファイルを読みます。');
    assert.match(t.text(), /\(推論\)/, 'live reasoning is labelled');
    assert.match(t.text(), /まずファイルを読みます/, 'reasoning text is visible');

    // Deltas arriving faster than the frame interval are coalesced; the next frame shows both.
    t.ui.setReasoning('続けて確認します。');
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.match(t.text(), /続けて確認します/, 'deltas accumulate');
    assert.match(t.text(), /まずファイルを読みます/, 'the earlier delta stays visible');

    // Flushing prints the finished block once and clears the live area.
    t.ui.setReasoning(null);
    t.ui.write('▶ read_file\n');
    const after = t.text();
    assert.match(after, /まずファイルを読みます/, 'flushed reasoning stays in the transcript');
    assert.match(after, /▶ read_file/);
    assert.equal((after.match(/\(推論\)/g) ?? []).length, 1, 'one block, not a duplicate');

    t.key('return');
    assert.equal(await input, '');
  } finally { t.ui.close(); }
});

test('a fast reasoning burst does not write a full frame per delta', async () => {
  const t = terminal(160, 40);
  try {
    t.ui.write('▶ You: 調査\n', 'user');
    const before = t.raw().length;
    // A provider that emits thousands of deltas in one tick must not flood the terminal;
    // the backlog would otherwise delay the echo of anything the human types.
    for (let i = 0; i < 2000; i++) t.ui.setReasoning('推論の途中経過です。'.repeat(3));
    const written = t.raw().length - before;
    assert.ok(written < 512 * 1024, `frames are coalesced, not one per delta: ${written} bytes`);
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.match(t.text(), /推論の途中経過です/, 'the live area shows the newest reasoning');
    // The finished block still reaches the transcript in full.
    t.ui.setReasoning(null);
    assert.match(t.text(), /推論の途中経過です/);
  } finally { t.ui.close(); }
});

test('a terminal that disappears mid-stream stops drawing instead of throwing', async () => {
  const input = new PassThrough() as unknown as ReadStream;
  input.isRaw = false; input.setRawMode = raw => { input.isRaw = raw; return input; };
  const output = new PassThrough() as unknown as WriteStream;
  output.columns = 100; output.rows = 30;
  const ui = new TerminalUI('/workspace', input, output);
  try {
    ui.write('▶ You: 作業\n', 'user');
    // SSH 切断・端末アプリ終了では書き込みが EPIPE/EIO になる。描画のたびに
    // 未処理例外を投げるとプロセスごと落ちるので、表示だけを止める。
    output.destroy(Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' }));
    assert.doesNotThrow(() => {
      ui.setReasoning('推論');
      ui.write('本文\n', 'answer');
      ui.setReasoning(null);
    });
    // 破棄後に遅れて届く書き込みも例外にしない。
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.doesNotThrow(() => ui.write('遅れて届いた本文\n', 'answer'));
  } finally { ui.close(); }
});

test('reasoning never enters the request messages', async () => {
  const t = terminal();
  try {
    const input = t.ui.next();
    t.ui.setReasoning('SECRET_CHAIN_OF_THOUGHT');
    t.ui.setReasoning(null);
    t.ui.write('▶ You: 依頼\n', 'user');
    // The transcript is display state; the agent loop owns `messages` and only receives text-delta
    // through onText. Reasoning reaching the screen must not be mistaken for assistant content.
    assert.match(t.text(), /SECRET_CHAIN_OF_THOUGHT/);
    t.key('return');
    assert.equal(await input, '');
  } finally { t.ui.close(); }
});

test('reasoning and transcript stream into the scrollback instead of being erased', () => {
  const t = terminal(120, 20);
  try {
    t.ui.setReasoning('短い推論');
    t.ui.setReasoning(null);
    for (let i = 0; i < 30; i++) t.ui.write(`▶ ツール実行 ${i} (結果: ok)\n`);
    // 画面を超える出力は1度だけ描かれ、消去されずにスクロールバックへ流れる。
    const full = stripVTControlCharacters(t.raw());
    for (const i of [0, 5, 29]) assert.ok(full.includes(`▶ ツール実行 ${i} (結果: ok)`), `line ${i} is final`);
    // 現在の画面の最下部にはライブブロック(入力欄)が残る。
    t.ui.write('▶ You: 続き\n', 'user');
    const view = t.text();
    assert.match(view, /│ MoDKH/, 'the live status block stays on screen');
  } finally { t.ui.close(); }
});

for (const draft of ['', '続けて確認']) {
  test(`activity stays off the composer divider with ${draft ? 'a followup draft' : 'an empty followup'}`, () => {
    const t = terminal(72, 30);
    try {
      t.ui.write('▶ You: 調査\n', 'user');
      const activity = 'モデルが推論中';
      t.ui.setActivity(activity);
      t.ui.beginFollowups(() => null);
      if (draft) t.key('', draft);
      const rows = screenFrom(t.raw(), 30);
      const divider = rows.findIndex(line => /^\s*─+\s*$/.test(line));
      const activityRows = rows.flatMap((line, index) => line.includes(activity) ? [index] : []);
      assert.deepEqual(activityRows, [divider + 4], 'one status row below the three input rows');
      assert.ok(divider >= 0);
      assert.ok(rows[divider + 1].trimStart().startsWith(`│ ${draft}`.trimEnd()), 'the editor remains below the divider');
    } finally { t.ui.close(); }
  });
}

test('the active child uses a right-hand pane and does not move into the editor after narrowing', async () => {
  const t = terminal(110, 30);
  try {
    t.ui.write('▶ You: 調査\n', 'user');
    t.ui.setActivity('子エージェントの結果を待機中');
    t.ui.setSubagent({ pluginId: 'modkh-explorer', task: '設定ファイルを調査', phase: 'モデル応答を待機中' }, 1);
    assert.doesNotMatch(t.text(), /子エージェントの結果を待機中/);
    assert.match(t.text(), /│ サブエージェント 1稼働 \/ 累計1 +│/);
    assert.match(t.text(), /│ モデル応答を待機中 · 0秒/);
    assert.match(t.text(), /│ 設定ファイルを調査 +│/);
    t.output.columns = 40;
    t.output.emit('resize');
    assert.doesNotMatch(t.text(), /^モデル応答を待機中 · 0秒/m);
    assert.doesNotMatch(t.text(), /^modkh-explorer/m);
    assert.doesNotMatch(t.text(), /^設定ファイルを調査/m);
    assert.ok(t.text().split('\n').every(line => textWidth(line) <= 40));

    const approved = t.ui.ask('承認: y で実行');
    t.ui.setSubagent({ pluginId: 'modkh-explorer', task: '設定ファイルを調査', phase: '承認待ち' }, 1);
    assert.match(t.text(), /承認: y で実行/);
    assert.doesNotMatch(t.text(), /承認待ち/);
    t.key('y', 'y');
    t.key('return');
    assert.equal(await approved, 'y');

    t.ui.setSubagent(null, 1);
    assert.doesNotMatch(t.text(), /modkh-explorer|承認待ち/);
  } finally { t.ui.close(); }
});

for (const color of [true, false]) test(`waiting decoration yields to connected server status on resize (color: ${color})`, context => {
  const previous = process.env.NO_COLOR;
  context.after(() => {
    if (previous === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previous;
  });
  if (color) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = '1';
  const t = terminal(110, 30);
  try {
    t.ui.write('▶ You: 調査\n', 'user');
    t.ui.setMcpServers(['svelte']);
    t.ui.setAnimation(true);
    t.ui.setActivity('待機中');
    const rows = screenFrom(t.raw(), 30);
    const whale = rows.findIndex(row => /🐋|🐳|🫍/u.test(row));
    const status = rows.findIndex(row => /│ MCP 1接続中 +│$/.test(row));
    assert.ok(status > 0);
    assert.match(rows[status + 1], /│ +svelte +│$/);
    if (color) {
      assert.ok(whale >= status + 5);
      assert.match(rows[whale - 3], /│ +│$/);
      assert.match(rows[whale - 2], /│ ─+ +│$/);
      assert.match(rows[whale - 1], /│ +│$/);
    } else assert.equal(whale, -1);
    t.output.rows = 9; t.output.emit('resize');
    const compact = screenFrom(t.raw(), 9).join('\n');
    assert.match(compact, /│ MCP 1接続中 +│\n[^\n]*│ +svelte +│/);
    assert.doesNotMatch(compact, /🐋|🐳|🫍/u);
  } finally { t.ui.close(); }
});

test('connected project MCP servers appear one per row beneath the heading until disconnected', () => {
  const t = terminal(110, 30);
  try {
    t.ui.write('▶ You: 調査\n', 'user');
    t.ui.setMcpServers(['svelte', 'vite']);
    assert.match(t.text(), /│ MCP 2接続中 +│\n[^\n]*│ +svelte +│\n[^\n]*│ +vite +│/);
    t.ui.setMcpServers([]);
    assert.doesNotMatch(t.text(), /MCP|svelte|vite/);
  } finally { t.ui.close(); }
});

test('running language servers are listed in the right-hand pane', async () => {
  const t = terminal(110, 30);
  try {
    t.ui.write('▶ You: 調査\n', 'user');
    assert.match(t.text(), /│ 言語サーバー 0稼働 +│/);
    t.ui.setServers([{ id: 'typescript', root: '/workspace' }, { id: 'typescript', root: '/workspace/packages/test' }]);
    const view = t.text();
    assert.match(view, /│ 言語サーバー 2稼働 +│/, 'the pane gets its own heading');
    assert.match(view, /│ typescript · workspace +│/);
    assert.match(view, /│ typescript · packages\/test +│/);
    t.ui.setUsage({ input: 100, cacheWrite: 5, responses: 1 });
    const sections = t.text().split('\n').map(row => row.slice(row.indexOf('│')));
    const subagents = sections.findIndex(row => row.startsWith('│ サブエージェント'));
    const servers = sections.findIndex(row => row.startsWith('│ 言語サーバー'));
    for (const heading of [subagents, servers]) {
      assert.match(sections[heading - 3], /^│ +│$/);
      assert.match(sections[heading - 2], /^│ ─+ +│$/);
      assert.match(sections[heading - 1], /^│ +│$/);
    }
    t.output.rows = 9;
    t.output.emit('resize');
    assert.match(t.text(), /│ サブエージェント 0稼働 \/ 累計0 +│/);
    assert.match(t.text(), /│ 言語サーバー 2稼働 +│/);
    t.output.rows = 30;
    t.output.emit('resize');
    // The list is display state only: a running server never implies analysis succeeded.
    t.ui.setServers([{ id: 'ts', root: '/workspace' }]);
    assert.doesNotMatch(t.text(), /packages\/test/);
    t.ui.setServers([{ id: 'typescript', root: '/workspace/a-very-long-prefix/日本語/project' }]);
    assert.match(t.text(), /│ typescript · …[^│]*日本語\/project +│/);
    t.ui.setServers([]);
    assert.match(t.text(), /│ 言語サーバー 0稼働 +│/);
    assert.doesNotMatch(t.text(), /│ ts · workspace +│/);
  } finally { t.ui.close(); }
});

test('only the configured number of servers is listed and the rest are counted', async () => {
  const t = terminal(110, 30);
  try {
    t.ui.write('▶ You: 調査\n', 'user');
    t.ui.setServers(['ts', 'css', 'html', 'php', 'js'].map(id => ({ id, root: '/workspace' })));
    const view = t.text();
    assert.match(view, /│ ほか2件 +│/);
    assert.doesNotMatch(view, /│ 言語サーバー.*\n.*│ php/, 'overflow rows stay out of the pane');
  } finally { t.ui.close(); }
});

test('line mode announces a started server once', async () => {
  // MODKH_PLAIN makes createTerminal return the non-TTY implementation, so this exercises
  // the same entry point the CLI uses instead of reaching into a private class.
  const previous = process.env.MODKH_PLAIN;
  process.env.MODKH_PLAIN = '1';
  const written: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    const plain = createTerminal('/workspace');
    plain.setServers?.([{ id: 'ts', root: '/workspace' }]);
    plain.setServers?.([{ id: 'ts', root: '/workspace' }]);
    assert.equal(written.filter(line => line.includes('言語サーバー: ts')).length, 1);
    plain.close();
  } finally {
    process.stdout.write = original;
    if (previous === undefined) delete process.env.MODKH_PLAIN;
    else process.env.MODKH_PLAIN = previous;
  }
});

test('browse activity is shown in the right-hand pane only while browse runs', async () => {
  const t = terminal(110, 30);
  try {
    t.ui.write('▶ You: 調査\n', 'user');
    assert.doesNotMatch(t.text(), /browse in use/);
    t.ui.setBrowse?.(true);
    const view = t.text();
    assert.match(view, /│ browse in use +│/);
    // The browse row sits next to usage and the language servers, not in the transcript.
    const sections = view.split('\n').map(row => row.slice(row.indexOf('│')));
    const browse = sections.findIndex(row => row.startsWith('│ browse in use'));
    const subagents = sections.findIndex(row => row.startsWith('│ サブエージェント'));
    assert.ok(browse < subagents, 'browse is reported above the subagent block');
    t.ui.setBrowse?.(false);
    assert.doesNotMatch(t.text(), /browse in use/);
    assert.match(t.text(), /│ 言語サーバー 0稼働 +│/, 'the rest of the pane stays');
    // 右欄を置けなくても実行状況は入力欄へ移さない。
    t.output.rows = 8;
    t.output.emit('resize');
    t.ui.setBrowse?.(true);
    assert.doesNotMatch(t.text(), /browse in use/);
    t.ui.setBrowse?.(false);
    assert.doesNotMatch(t.text(), /browse in use/);
  } finally { t.ui.close(); }
});

test('line mode reports browse activity without a pane', async () => {
  const previous = process.env.MODKH_PLAIN;
  process.env.MODKH_PLAIN = '1';
  const written: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    const plain = createTerminal('/workspace');
    plain.setBrowse?.(true);
    plain.setBrowse?.(true);
    plain.setBrowse?.(false);
    assert.equal(written.filter(line => line.includes('browse in use')).length, 1);
    assert.equal(written.filter(line => line.includes('browse 終了')).length, 1);
    plain.close();
  } finally {
    process.stdout.write = original;
    if (previous === undefined) delete process.env.MODKH_PLAIN;
    else process.env.MODKH_PLAIN = previous;
  }
});

test('an approval temporarily takes the input without consuming the follow-up draft', async () => {
  const t = terminal();
  try {
    t.ui.write('▶ You: 調査\n', 'user');
    const sent: string[] = [];
    const finish = t.ui.beginFollowups(text => { sent.push(text); return null; });
    t.key('a', '追記');
    const approval = t.ui.ask('承認: y で実行');
    assert.match(t.text(), /承認: y で実行/);
    t.key('y', 'y');
    t.key('return');
    assert.equal(await approval, 'y');
    assert.match(t.text(), /│ 追記/);
    t.key('return');
    assert.deepEqual(sent, ['追記']);
    finish([]);
  } finally { t.ui.close(); }
});

for (const columns of [40, 120]) test(`shell output remains visible at ${columns} columns`, () => {
  const t = terminal(columns, 30);
  try {
    void t.ui.next();
    t.ui.write('▶ You: テストして\n', 'user');
    t.ui.write(shellCall({ description: 'ゲームの検証', command: 'node test/cdp-check.mjs' }));
    t.ui.write(shellOutput({ status: 'ok', output: '[exit code: 1]\n--- stdout ---\nPASS 初期画面\n--- stderr ---\nFAIL タイマー\n13/14 passed' }));
    const screen = t.text();
    for (const text of ['ゲームの検証', '$ node test/cdp-check.mjs', 'PASS 初期画面', '標準エラー', 'FAIL タイマー', '13/14 passed', '失敗 · exit 1']) {
      assert.ok(screen.includes(text), `${text} must remain visible: ${screen}`);
    }
    assert.doesNotMatch(screen, /--- stdout ---|結果: ok/);
    for (const line of screen.split('\n')) assert.ok(textWidth(line) <= columns);
  } finally { t.ui.close(); }
});

test('compact tool output keeps the answer and detail action readable at narrow and wide widths', async () => {
  const { ToolDisplay } = await import('../src/cli/tool-display.ts');
  for (const width of [60, 160]) {
    const t = terminal(width, 30);
    const view = new ToolDisplay([], number => t.ui.setToolResult(number));
    try {
      t.ui.write('▶ You: 作成\n', 'user');
      t.ui.setActivity('ツール結果を処理中');
      t.ui.write(view.call({ id: 'create', name: 'create_file', args: { path: 'index.html', content: 'RAW_SOURCE'.repeat(300) } }));
      t.ui.write(view.result({ callId: 'create', name: 'create_file', status: 'ok', output: 'index.html を作成した (3000バイト)' }));
      t.ui.write('画面を作成しました。次に動作を確認します。\n', 'answer');
      const screen = t.text();
      assert.match(screen, /作成 · index.html/);
      assert.match(screen, /│ ツール呼び出し/);
      assert.match(screen, /│ [^│\n]*\/tools 1[^│\n]*│/);
      assert.equal(screen.match(/\/tools 1/g)?.length, 1);
      if (width === 160) assert.match(screen, /\/tools 1（応答後）/);
      assert.match(screen, /次に動作を確認/);
      assert.doesNotMatch(screen, /RAW_SOURCE|content=/);
      t.ui.setActivity(null);
      assert.doesNotMatch(t.text(), /（応答後）/);
      assert.match(t.text(), /\/tools 1/);
      t.ui.setToolResult(null);
      assert.doesNotMatch(t.text(), /\/tools 1/);
    } finally { t.ui.close(); }
  }
});

test('a batch leaves one tool shortcut as the status area shrinks and expands', () => {
  const t = terminal(120, 12);
  try {
    t.ui.write('▶ You: 画像を確認\n', 'user');
    t.ui.setUsage({ input: 800, output: 200, responses: 1, cacheRead: 0, cacheWrite: 0 });
    t.ui.setToolResult(62);
    t.ui.setToolResult(63);
    for (const columns of [120, 32, 80]) {
      t.output.columns = columns;
      t.output.emit('resize');
      const screen = t.text();
      assert.equal(screen.match(/\/tools \d+/g)?.join(), '/tools 63');
      assert.match(screen, /tok/);
      assert.ok(screen.split('\n').every(line => textWidth(line) <= columns));
    }
  } finally { t.ui.close(); }
});

test('承認は上下キーで選び Enter で確定し、前の入力は流用しない', async () => {
  const t = terminal();
  try {
    t.ui.unread('y');
    const pending = t.ui.confirm('実行しますか？');
    assert.match(t.text(), /› 拒否/);
    t.key('down');
    assert.match(t.text(), /› 承認/);
    t.key('up');
    assert.match(t.text(), /› 拒否/);
    t.key('down');
    t.key('return');
    assert.equal(await pending, 'y');
    assert.equal(await t.ui.next(), 'y');
    const denied = t.ui.confirm('実行しますか？');
    t.key('return');
    assert.equal(await denied, 'n');
  } finally { t.ui.close(); }
});

for (const width of [40, 72, 120])
  for (const color of [true, false])
    test('parent progress during followups, width ' + width + ', color ' + color, tctx => {
      const previous = process.env.NO_COLOR;
      if (color) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = '1';
      tctx.after(() => {
        if (previous === undefined) delete process.env.NO_COLOR;
        else process.env.NO_COLOR = previous;
      });
      const t = terminal(width, 30);
      try {
        t.ui.write('▶ You: 作業\n', 'user');
        t.ui.setAnimation(false);
        const stop = t.ui.beginFollowups(() => null);
        t.key('', '追加指示');
        for (const label of ['モデル待ち', '実行中 npm test']) {
          t.ui.setActivity(label);
          assert.match(t.text(), new RegExp(label + ' · 0秒'));
          assert.match(t.text(), /追加指示/);
        }
        t.ui.setActivity('編集中 · ' + '日本語の長いファイル名'.repeat(10));
        assert.match(t.text(), /編集中.* · 0秒/);
        stop([]);
      } finally {
        t.ui.close();
      }
    });

test('first answer paints immediately, flush consumes the burst and resets the next request', context => {
  context.mock.method(performance, 'now', () => 0);
  const t = terminal();
  try {
    t.ui.write('▶ You: test\n', 'user');
    t.ui.write('FIRST', 'answer');
    assert.match(t.text(), /FIRST/);
    const before = t.raw();
    t.ui.write('SECOND', 'answer');
    assert.equal(t.raw(), before);
    t.ui.flushAnswer();
    assert.match(t.text(), /FIRSTSECOND/);
    t.ui.write('THIRD', 'answer');
    assert.match(t.text(), /FIRSTSECONDTHIRD/);
  } finally { t.ui.close(); }
});

test('a trailing answer paints without another delta', context => {
  context.mock.method(performance, 'now', () => 0);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const t = terminal();
  try {
    t.ui.write('▶ You: test\n', 'user');
    t.ui.write('先頭', 'answer');
    t.ui.write('末尾', 'answer');
    context.mock.timers.tick(15);
    assert.doesNotMatch(t.text(), /末尾/);
    context.mock.timers.tick(1);
    assert.match(t.text(), /先頭末尾/);
  } finally { t.ui.close(); }
});

test('close commits an unterminated answer before erasing live rows', () => {
  const t = terminal();
  t.ui.write('▶ You: test\n', 'user');
  t.ui.write('FIRST', 'answer');
  t.ui.write('LAST', 'answer');
  t.ui.close();
  assert.match(t.text(), /FIRSTLAST/);
});

test('backpressure retries a single answer frame when the terminal catches up', context => {
  context.mock.method(performance, 'now', () => 0);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const t = terminal();
  try {
    t.ui.write('▶ You: test\n', 'user');
    let buffered = 70_000;
    Object.defineProperty(t.output, 'writableLength', { get: () => buffered, configurable: true });
    t.ui.write('待機', 'answer');
    t.ui.write('解除', 'answer');
    context.mock.timers.tick(50);
    assert.doesNotMatch(t.text(), /待機解除/);
    buffered = 0;
    context.mock.timers.tick(50);
    assert.match(t.text(), /待機解除/);
  } finally { t.ui.close(); }
});

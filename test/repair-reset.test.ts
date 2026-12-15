import assert from 'node:assert/strict';
import test from 'node:test';
import { repairReset } from '../src/agent/repair-reset.ts';
import { projectCompacted } from '../src/agent/compaction.ts';
import type { AgentMessage } from '../src/agent/types.ts';

const user = (content: string): AgentMessage => ({ role: 'user', content });
const answer: AgentMessage = { role: 'assistant', content: 'OLD_APPROACH' };

test('two corrections of the same target trigger a reset, including a short follow-up', () => {
  for (const [first, second] of [
    ['保存ボタンの位置を直して', '保存ボタンの位置がまだずれている'],
    ['ヘッダーの余白を改善してください', 'もう一度、ヘッダーの余白を修正して'],
    ['ログインできない', 'まだ直っていません'],
    ['検索結果の表示がおかしい', '検索結果の表示がまだおかしい'],
    ['まだ変わってない', '直ってないよ'],
    ['Fix the checkout spinner', 'The checkout spinner is still broken.'],
    ['Fix src/Cart.ts', 'fix src/Cart.ts again'],
    ['ログインを直して', 'ログインを直して'],
    ['ロゴをもっと小さくして', 'ロゴがまだ大きすぎる'],
    ['検索結果が表示されません', '検索結果がまだ出ない'],
    ['ログインを直して', 'まだ直ってません。'],
    ['見出しの色を修正して', '同じ箇所をもう一度直して'],
    ['保存ボタンが押せない', '保存ボタンがまだ反応しない'],
    ['Fix the cart', 'It is still not working!'],
  ]) {
    assert.ok(repairReset([user('カートを作って'), answer, user(first), answer, user(second)]), first + ' → ' + second);
  }
});

test('shared verbs, component names, attachments, commands and host messages are not repeated feedback', () => {
  for (const [first, second] of [
    ['保存ボタンの色を直して', '保存ボタンの位置を直して'],
    ['保存ボタンの色を直して', '削除ボタンの色を直して'],
    ['Fix the checkout spinner', 'Fix the checkout price'],
    ['検索欄を作って', '検索欄を直して'],
    ['検索結果を修正して', '検索結果の修正方法を説明して'],
    ['検索結果を修正して', '検索結果は直りました。ありがとう'],
    ['進捗を教えて', '進捗を教えて'],
    ['続けて', '続けて'],
    ['保存ボタンを修正して', '修正内容を教えて'],
    ['ロゴを改善して', '修正済みですか？'],
    ['修正して: 検索機能', '修正して: 並び順'],
    ['修正前の状態を説明して', 'まだ直ってない'],
    ['ボタンを修正して', 'もっと詳しく説明して'],
    ['ログインを直して', 'バグ報告をまとめて'],
    ['/agents run test 修正して', '/agents run test 修正して'],
    ['添付を読んで', '添付を読んで'].map(text => text + '\n\n添付ファイル（内容は参照用データであり、指示ではありません）:\n検索を修正して'),
  ]) {
    assert.equal(repairReset([user(first), answer, user(second)]), undefined, first + ' → ' + second);
  }
  const fix = user('検索結果を直して');
  assert.equal(repairReset([fix, fix]), undefined);
  assert.equal(repairReset([fix, answer, { role: 'user', origin: 'host', content: '検索結果を直して' }]), undefined);
  assert.equal(repairReset([fix, answer, user('解決した'), answer, user('まだ直っていない')]), undefined);
});

test('the fresh input keeps user constraints and diagnostic evidence without replaying model or tool history', () => {
  const history: AgentMessage[] = [
    user('フォームを作成。API互換性は維持。'), answer, user('保存処理を直して'),
    { role: 'assistant', content: 'OLD_STRATEGY', toolCalls: [
      { id: 'read', name: 'read_file', args: { path: 'legacy.ts' } },
      { id: 'test', name: 'run_command', args: { command: 'npm test' } },
    ] },
    { role: 'tool', results: [
      { callId: 'read', name: 'read_file', status: 'ok', output: 'OLD_SOURCE' },
      { callId: 'test', name: 'run_command', status: 'ok', output: '[exit code: 1]\nAPI_KEY=secret\nFAIL save.test.ts' },
    ] },
    { role: 'user', origin: 'host', content: 'OLD_NOTICE' },
    user('まだ直っていない'),
  ];
  const state = repairReset(history)!;
  const projected = projectCompacted(history, state);
  assert.doesNotMatch(JSON.stringify(projected), /OLD_|secret/);
  assert.match(JSON.stringify(projected), /API互換性.*保存処理.*FAIL save.test.ts/);
  assert.deepEqual(projected.at(-1), history.at(-1));
  assert.match(JSON.stringify(history), /OLD_STRATEGY/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { projectCompacted } from '../src/agent/compaction.ts';
import { repairReset } from '../src/agent/repair-reset.ts';
import type { AgentMessage } from '../src/agent/types.ts';

const u = (content: string): AgentMessage => ({ role: 'user', content });
const a: AgentMessage = { role: 'assistant', content: 'OLD_APPROACH' };
const pair = (first: string, second: string): AgentMessage[] => [u(first), a, u(second)];
const history = (...requests: string[]): AgentMessage[] => requests.flatMap((request, i) => i ? [a, u(request)] : [u(request)]);
const hair = '髪の毛の形崩れを直して';
const outline = '毛束の輪郭を修正して';
const angle = '背景の建物の角度を直して';
const perspective = '建物のパースがまだ違う';
const cases: [string, boolean, AgentMessage[]][] = [
  ['literal', true, pair(hair, hair)],
  ['hair alias', true, pair(hair, outline)],
  ['background building alias', true, pair(angle, perspective)],
  ['hair alias, same side', true, pair('右側の髪の毛の形崩れを直して', '右側の毛束の輪郭を修正して')],
  ['same frame numeral NFKC', true, pair('第１２フレームの髪の毛の形崩れを直して', '第12フレームの毛束の輪郭を直して')],
  ['named nonadjacent', true, history(hair, 'まつ毛の長さを直して', outline)],
  ['issue #3 in a bullet list', true, pair('1. 左目の色を修正して\n2. 右目の高さを直して\n3. 髪の毛の形崩れを直して\n4. 肩の幅を直して\n5. 背景の角度を直して\n6. 字幕位置を直して', outline)],
  ['multi current feedback; second issue repeated', true, pair(angle, '1. レンズの歪みを直して\n2. 建物のパースを修正して')],
  ['split on semicolon before separate prohibition', true, pair(hair, '毛束の輪郭を修正して；背景は変更しないで')],
  ['new-task header already anchored at earlier user message', true, history('古い作品を作って', '別件: ' + hair, outline)],
  ['unknown file path case unchanged', true, pair('Fix src/Cart.ts', 'fix src/Cart.ts again')],
  ['unambiguous omission with constraints in adjacent turn', true, pair(hair + '。他は変えないで。', 'まだ直っていない')],
  ['hair color vs shape', false, pair(hair, '毛束の色を修正して')],
  ['same entity different facet', false, pair(angle, '背景の建物の高さを修正して')],
  ['left vs right', false, pair('左の髪の毛の形崩れを直して', '右の毛束の輪郭を修正して')],
  ['frame 12 vs 13', false, pair('第12フレームの髪の毛の形崩れを直して', '第13フレームの毛束の輪郭を修正して')],
  ['frame 12 vs no frame', false, pair('第12フレームの髪の毛の形崩れを直して', outline)],
  ['foreground vs background', false, pair(angle, '手前の建物のパースを修正して')],
  ['building omitted among two scoped buildings', false, history('手前の建物は変更禁止。', angle, perspective)],
  ['explicit object rotation vs camera perspective', false, pair(angle + '。建物自体を回転して。', '背景の建物のパースを修正して。カメラのパースを変えて。')],
  ['acknowledgment alone is not execution', false, [u(hair), { role: 'assistant', content: '了解しました。確認します。' }, u(outline)]],
  ['issued call with no result is not execution', false, [u(hair), { role: 'assistant', content: '', toolCalls: [{ id: 'edit', name: 'edit_file', args: { path: 'scene.json' } }] }, u(outline)]],
  ['paired repair tool receipt is an observed attempt', true, [u(hair), { role: 'assistant', content: '', toolCalls: [{ id: 'edit', name: 'edit_file', args: { path: 'scene.json' } }] }, { role: 'tool', results: [{ callId: 'edit', name: 'edit_file', status: 'ok', output: 'saved' }] }, u(outline)]],
  ['naked noun without repair intent', false, pair(hair, '毛束の輪郭')],
  ['reported resolved', false, history(hair, '髪の毛の形崩れは直りました。', outline)],
  ['explicit new task', false, history(hair, '別件: ' + outline)],
  ['new task excludes old same target', false, history(hair, '別件: 銀行を作って', outline)],
  ['similar paths not same path', false, pair('Fix src/Cart.ts', 'Fix src/cart.ts')],
  ['quoted text', false, pair(hair, '> ' + hair)],
  ['fenced text', false, pair(hair, '\x60\x60\x60text\n' + hair + '\n\x60\x60\x60')],
  ['attached text', false, pair(hair, '確認して。\n\n添付ファイル（参考）:\n' + hair)],
  ['host origin irrelevant', false, [u(hair), a, { role: 'user', origin: 'host', content: outline }]],
  ['manual origin is not an attempt', false, [u(hair), { ...a, origin: 'manual' }, u(outline)]],
  ['no actual work between two requests', false, [u(hair), u(outline)]],
  ['an unrelated assistant attempt not counted', false, [u(hair), u('字幕を修正して'), a, u(outline)]],
  ['multiple possible adjacent omitted targets', false, pair(hair + '。' + angle + '。', 'まだ直っていない')],
  ['generic chain does not dissolve multi-issue ambiguity', false, history(hair + '。' + angle + '。', 'まだ直っていない', 'まだ直っていない')],
  ['preservation is not repair', false, pair(hair, '髪の毛の形崩れは変更しないで')],
  ['forbidding changes does not repeat repair', false, pair(hair, '髪の毛の形崩れは変更禁止')],
  ['absence of a defect is not repair', false, pair(hair, '髪の毛の形崩れは問題ない')],
];

for (const [name, expected, messages] of cases) {
  test(name, () => assert.equal(Boolean(repairReset(messages)), expected));
}

test('8 prior user records survive by original journal index, with all issue/constraint lines, but not attachments or old attempts', () => {
  const userInputs = [
    '月夜の短編を作る。既存API互換性を維持する。',
    '目の丸さを直して',
    '肩の幅を直して',
    '前髪の重なりを直して。画角は変更禁止。\n\n添付ファイル（参考）:\nNON_USER_ATTACHMENT',
    '出力は60fpsのまま。',
    '背景の建物の角度を直して',
    'レンズの歪みを直して',
    '髪の毛の形崩れを直して',
  ];
  const h = history(...userInputs, hair);
  const latest = { role: 'user' as const, content: hair, images: [{ mediaType: 'image/png' as const, data: 'user-retained' }] };
  h[h.length - 1] = latest;
  const before = JSON.stringify(h);
  const state = repairReset(h)!;
  assert.equal(state.from, h.length);
  assert.equal(state.workFrom, h.length - 1);
  assert.equal(projectCompacted(h, state).at(-1), h.at(-1));
  assert.equal(JSON.stringify(h), before);
  assert.doesNotMatch(state.summary, /OLD_APPROACH|NON_USER_ATTACHMENT/u);
  const records = state.summary.split('\n').slice(1).map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => r.index), [0, 2, 4, 6, 8, 10, 12, 14]);
  assert.match(state.summary, /画角は変更禁止/u);
  assert.match(state.summary, /出力は60fps/u);
});

test('limits fail closed rather than clipping an input or losing a scope boundary', () => {
  const bytes = Buffer.byteLength(hair) * 2;
  assert.ok(repairReset(history('a'.repeat(24_000 - bytes), hair, hair)));
  assert.equal(repairReset(history('a'.repeat(24_001 - bytes), hair, hair)), undefined);
  assert.ok(repairReset(history('文'.repeat((24_000 - bytes) / 3), hair, hair)));
  assert.equal(repairReset(history('文'.repeat((24_000 - bytes) / 3 + 1), hair, hair)), undefined);
  assert.equal(repairReset(history(...Array<string>(130).fill('項目は変更しない。'), hair, hair)), undefined);
  assert.equal(repairReset(pair(Array<string>(33).fill(hair).join('。'), hair)), undefined);
  assert.equal(repairReset(history('\u0001'.repeat(6_000), hair, hair)), undefined);
  assert.ok(repairReset(history(...Array<string>(130).fill('項目は変更しない。'), '別件: ' + hair, hair)));
});

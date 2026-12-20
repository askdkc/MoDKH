import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareSkillContext, mergeSkillContext, removeSkillSection, selectTaskSkills, SKILL_CONTEXT_BYTES } from '../src/agent/skills.ts';
import { runAgentLoop } from '../src/agent/loop.ts';
import { FixedModel } from '../src/model/fixed.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { AgentMessage } from '../src/agent/types.ts';

function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-skills-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.modkh'));
  return root;
}
const entry = (name: string, keywords: string[] = []) => ({ name, keywords, description: name, path: `${name}.md` });
const catalog = (root: string, items: unknown) => fs.writeFileSync(path.join(root, '.modkh/skills.json'), JSON.stringify(items));

const ui = 'kiokuko-ui-design-soul';

test('neutral tasks need no specialist, CI failures route to investigation, UI work keeps UI guidance', t => {
  const root = fixture(t);
  const neutral = prepareSkillContext('hello', root);
  assert.deepEqual(neutral.selected, []);
  assert.deepEqual(prepareSkillContext('ci fails. why?', root).selected, ['kiokuko-soul', 'kiokuko-investigate']);
  assert.ok(prepareSkillContext('fix the UI', root).selected.includes(ui));
  assert.deepEqual(prepareSkillContext('prefix fixture', root).selected, []);
});

test('explicit UI leaves all three optional slots available', t => {
  const root = fixture(t);
  const names = ['one', 'two', 'three'];
  catalog(root, names.map(name => entry(name)));
  for (const name of names) fs.writeFileSync(path.join(root, `${name}.md`), `Guidance for ${name}`);
  const context = prepareSkillContext(`$${ui} $one $two $three`, root);
  assert.deepEqual(context.selected.toSorted(), [ui, 'kiokuko-soul', ...names].sort());
});

test('matched tasks retain Japanese, English and explicit skill routing', t => {
  const root = fixture(t);
  const coding = ['kiokuko-soul', 'coding-ideal-routine-skill', 'one-shot-software-completion', 'kiokuko-single-purpose-functions', 'kiokuko-pstack'];
  assert.deepEqual(prepareSkillContext('バグを修正', root).selected.toSorted(), [...coding, 'natural-japanese-output'].sort());
  assert.deepEqual(prepareSkillContext('fix error', root).selected.toSorted(), coding.sort());
  assert.deepEqual(prepareSkillContext('こんにちは', root).selected.toSorted(), ['kiokuko-soul', 'natural-japanese-output'].sort());
  const skills = [entry('one'), entry('one-other'), entry('two'), entry('three'), entry('four')];
  assert.deepEqual(selectTaskSkills('$one-other', skills).map(s => s.name), ['one-other']);
  assert.equal(selectTaskSkills('$one $two $three $four', skills).length, 3);
});

test('local metadata selects only relevant bodies, exact duplicates are delivered once', t => {
  const root = fixture(t);
  catalog(root, [entry('php', ['PHP']), entry('unused'), entry('duplicate', ['PHP'])]);
  fs.writeFileSync(path.join(root, 'php.md'), 'SPECIALIZED_GUIDANCE');
  fs.writeFileSync(path.join(root, 'duplicate.md'), 'SPECIALIZED_GUIDANCE');
  const context = prepareSkillContext('PHP', root);
  assert.deepEqual(context.selected.toSorted(), ['kiokuko-soul', 'duplicate'].sort());
  assert.equal(context.warnings.length, 0); // missing unused.md was never read
  assert.equal(context.text.split('SPECIALIZED_GUIDANCE').length, 2);
  assert.ok(context.bytes <= SKILL_CONTEXT_BYTES);
});

test('invalid catalogs, escaping symlinks and oversized or empty bodies degrade without blocking', t => {
  const root = fixture(t), outside = fixture(t);
  fs.writeFileSync(path.join(outside, 'secret.md'), 'OUTSIDE_SECRET');
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'escape.md'));
  catalog(root, [entry('escape'), entry('large'), entry('empty')]);
  fs.writeFileSync(path.join(root, 'large.md'), 'x'.repeat(SKILL_CONTEXT_BYTES + 1));
  fs.writeFileSync(path.join(root, 'empty.md'), '');
  const context = prepareSkillContext('$escape $large $empty', root);
  assert.deepEqual(context.selected.toSorted(), ['kiokuko-soul'].sort());
  assert.doesNotMatch(context.text, /OUTSIDE_SECRET/);
  assert.equal(context.warnings.length, 3);
  catalog(root, [{ ...entry('invalid'), keywords: [null] }]);
  const fallback = prepareSkillContext('fix bug', root);
  assert.ok(fallback.selected.includes('coding-ideal-routine-skill'));
  assert.equal(fallback.warnings.length, 1);
});

test('budget never truncates skill instructions and changed files are refreshed next turn', t => {
  const root = fixture(t);
  catalog(root, [entry('custom')]);
  fs.writeFileSync(path.join(root, 'custom.md'), 'x'.repeat(SKILL_CONTEXT_BYTES));
  assert.ok(!prepareSkillContext('$custom', root).selected.includes('custom'));
  fs.writeFileSync(path.join(root, 'custom.md'), 'FIRST');
  assert.match(prepareSkillContext('$custom', root).text, /FIRST/);
  fs.writeFileSync(path.join(root, 'custom.md'), 'SECOND');
  assert.match(prepareSkillContext('$custom', root).text, /SECOND/);
});

test('mergeSkillContext appends new guidance and never rewrites the earlier prefix', t => {
  const root = fixture(t);
  const first = prepareSkillContext('fix the cache hit rate', root);
  catalog(root, [entry('custom')]);
  fs.writeFileSync(path.join(root, 'custom.md'), 'FIRST_LINE\n[section]\nKEEP_THIS_LINE');
  const second = prepareSkillContext('$custom コミットメッセージを書いて', root);
  assert.ok(first.text.length > 0 && second.text.length > 0, 'both turns select guidance');
  const merged = mergeSkillContext(first, second);
  assert.ok(merged.text.startsWith(first.text), 'previously sent bytes stay verbatim');
  assert.match(merged.text, /FIRST_LINE\n\[section\]\nKEEP_THIS_LINE/);
  // Re-merging already delivered guidance is a no-op, so a repeated topic cannot grow the prompt.
  assert.equal(mergeSkillContext(merged, second).text, merged.text);
  // An unrelated message must not shrink guidance the session already paid for.
  const unrelated = prepareSkillContext('what is this repo?', root);
  assert.equal(mergeSkillContext(merged, unrelated).text, merged.text);
  assert.equal(mergeSkillContext(undefined, second).text, second.text);
  t.diagnostic(`first=${first.bytes}B merged=${merged.bytes}B`);
});

test('real loop injects once per request, keeps stable tool-step prefix and never persists guidance', async t => {
  const root = fixture(t);
  const model = new FixedModel([
    [{ type: 'tool-call', call: { id: 'r', name: 'probe', args: {} } }, { type: 'finish', stopReason: 'tool-calls' }],
    [{ type: 'text-delta', text: 'done' }, { type: 'finish', stopReason: 'stop' }],
  ]);
  const registry = new ToolRegistry([{ name: 'probe', description: '', parameters: {}, readOnly: true, execute: async () => 'ok' }]);
  const messages: AgentMessage[] = [{ role: 'user', content: 'fix the bug' }];
  const opts = { model, registry, root, system: 'BASE_POLICY', signal: new AbortController().signal, approval: { approve: async () => false } };
  assert.equal((await runAgentLoop(messages, opts)).outcome, 'complete');
  assert.match(model.requests[0].system!, /^BASE_POLICY/);
  assert.match(model.requests[0].system!, /\[coding-ideal-routine-skill\]/);
  assert.equal(model.requests[0].system, model.requests[1].system);
  assert.doesNotMatch(JSON.stringify(messages), /\[coding-ideal-routine-skill\]/);
  messages.push({ role: 'user', content: 'review this change' });
  const next = new FixedModel([[{ type: 'finish', stopReason: 'stop' }]]);
  await runAgentLoop(messages, { ...opts, model: next });
  assert.match(next.requests[0].system!, /\[kiokuko-review\]/);
  assert.doesNotMatch(next.requests[0].system!, /\[coding-ideal-routine-skill\]/);
  const disabled = new FixedModel([[{ type: 'finish', stopReason: 'stop' }]]);
  await runAgentLoop(messages, { ...opts, model: disabled, skills: false });
  assert.equal(disabled.requests[0].system, 'BASE_POLICY');
});

test('an opt-in skill keeps its slot without keywords and can be removed again', t => {
  const root = fixture(t);
  const plain = prepareSkillContext('hello', root);
  assert.ok(!plain.selected.includes('pstack'));
  const forced = prepareSkillContext('hello', root, { include: ['pstack'] });
  assert.ok(forced.selected.includes('pstack'), 'opt-in beats keyword matching');
  // A forced skill takes its slot ahead of the optional three but never duplicates a section.
  assert.equal(forced.selected.filter(name => name === 'pstack').length, 1);
  assert.ok(forced.bytes > plain.bytes);
  // Coding stays selected alongside the opt-in, and the budget still holds.
  const coding = prepareSkillContext('バグを修正', root, { include: ['pstack'] });
  assert.ok(coding.selected.includes('pstack') && coding.selected.includes('coding-ideal-routine-skill'));
  assert.ok(coding.bytes <= SKILL_CONTEXT_BYTES);
  // Switching off drops exactly that section; the header and every other section stay byte-identical.
  const section = forced.sections.find(entry => entry.name === 'pstack')!;
  const removed = removeSkillSection(forced, 'pstack');
  assert.ok(removed && !removed.selected.includes('pstack'));
  assert.equal(removed!.text, forced.text.replace(section.text, ''));
  assert.ok(removed!.sections.every(entry => forced.text.includes(entry.text)));
  assert.equal(removed!.selected.length, forced.sections.length - 1);
  // Removing an absent name is a no-op, and removing the last section yields undefined.
  assert.equal(removeSkillSection(forced, 'absent'), forced);
  assert.equal(removeSkillSection({ ...forced, sections: [section], text: section.text, selected: ['pstack'] }, 'pstack'), undefined);
  // An unknown name is reported, not injected.
  const unknown = prepareSkillContext('hello', root, { include: ['not-installed'] });
  assert.ok(!unknown.selected.includes('not-installed'));
  assert.match(unknown.warnings.join('\n'), /not-installed/);
});

test('Japanese guidance is mandatory even when earlier turns have filled the skill budget', t => {
  const root = fixture(t);
  const names = ['one', 'two', 'three', 'four'];
  catalog(root, names.map(name => entry(name)));
  for (const name of names) fs.writeFileSync(path.join(root, name + '.md'), name.padEnd(10.5 * 1024, '.'));
  const first = prepareSkillContext('$one $two $three', root);
  const full = mergeSkillContext(first, prepareSkillContext('$four', root));
  assert.ok(names.every(name => full.selected.includes(name)));
  const next = prepareSkillContext('この処理を説明して', root);
  const merged = mergeSkillContext(full, next);
  assert.ok(merged.selected.includes('natural-japanese-output'));
  assert.match(merged.text, /中国語/);
  assert.ok(merged.bytes <= SKILL_CONTEXT_BYTES);
});

test('a Japanese follow-up during an English turn adds mandatory guidance once', async t => {
  const root = fixture(t);
  let waiting = false;
  const model = new FixedModel([
    [{ type: 'tool-call', call: { id: 'r', name: 'probe', args: {} } }, { type: 'finish', stopReason: 'tool-calls' }],
    [{ type: 'text-delta', text: '完了しました。' }, { type: 'finish', stopReason: 'stop' }],
  ]);
  const registry = new ToolRegistry([{ name: 'probe', description: '', parameters: {}, readOnly: true,
    execute: async () => { waiting = true; return 'ok'; } }]);
  const result = await runAgentLoop([{ role: 'user', content: 'check this' }], {
    model, registry, root, skills: 'preassembled', system: 'BASE_POLICY', signal: new AbortController().signal,
    approval: { approve: async () => true },
    takeFollowups() {
      if (!waiting) return [];
      waiting = false;
      return ['結果を教えて'];
    },
  });
  assert.equal(result.outcome, 'complete');
  assert.equal(model.requests[0].system, 'BASE_POLICY');
  assert.equal(model.requests[1].system?.split('[natural-japanese-output]').length, 2);
  assert.match(model.requests[1].system!, /中国語/);
});

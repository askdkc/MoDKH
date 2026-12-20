// A green node:test run can still contain skipped tests. Require the real kernel
// cases and both positive and negative verdicts on every dispatch path.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const required = [
  'real Lean transitive sorry remains unverified even when its consumer is accepted',
  ...['sorry', 'false theorem', 'custom axiom', 'generated axiom']
    .map(name => 'real Lean ' + name + ' cannot be certified by compiler acceptance'),
  'real Lean binds the named theorem to an independently selected proposition',
  'real Lean true theorem is accepted/unverified',
  ...['passed', 'rejected'].map(mode => '/enno-oduno generates inputs before verification: ' + mode),
  ...['proved', 'rejected'].map(mode => 'ordinary chat returns formal receipts to the Enno-Oduno MoA head: ' + mode),
  ...['proved', 'rejected', 'zenki-first', 'goki-first'].map(mode => 'pstack dispatches both formal roles: ' + mode),
];
const tap = readFileSync(process.argv[2], 'utf8');
const passed = new Set([...tap.matchAll(/^ok \d+ - (.+)$/gm)].map(match => match[1]));
assert.match(tap, /^# fail 0$/m);
for (const name of required) assert.ok(passed.has(name), 'Lean 実検証の未実行または失敗　' + name);
console.log('Lean 実検証 ' + required.length + ' 件合格');

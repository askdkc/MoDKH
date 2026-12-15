import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { diffLines, renderDiff } from '../src/tools/diff.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { editFileTool } from '../src/tools/edit.ts';
import type { ApprovalRequest, ToolResult } from '../src/agent/types.ts';
import { toolContext, TOOL_OUTPUT_BYTES } from '../src/model/context.ts';

test('approval previews show localized numbered hunks, no duplicated context, and final newline changes', () => {
  const lines = Array.from({ length: 200 }, (_, n) => 'line ' + n);
  const before = lines.join('\n') + '\n';
  const preview = renderDiff('a', before, before.replace('line 20\n', 'new\nextra\n').replace('line 180\n', 'last\n'));
  assert.match(preview, /@@ -19,5 \+19,6 @@/);
  assert.match(preview, /@@ -179,5 \+180,5 @@/);
  assert.equal(preview.match(/  line 19\n/g)?.length, 1);
  assert.doesNotMatch(preview, /line 100/);
  assert.match(preview, /- line 20\n\+ new\n\+ extra/);
  assert.match(preview, /- line 180\n\+ last/);
  assert.match(renderDiff('a', 'x', 'x\n'), /- x\n\\ No newline at end of file\n\+ x/);
  assert.match(renderDiff('a', '', 'x\ny\n'), /@@ -0,0 \+1,2 @@/);
  assert.match(renderDiff('a', 'x\n', ''), /@@ -1,1 \+0,0 @@/);
});

test('diff reconstructs both inputs across blank lines, repeated text and large rewrites', () => {
  const samples = ['', '\n', 'a\n', 'a\nb\na\n', 'a\na\nb\n', '\n🐈\r\n\n', 'old\n'.repeat(2200), 'new\n'.repeat(2200)];
  for (const a of samples) for (const b of samples) {
    const lines = diffLines(a, b);
    for (const [exclude, original] of [['add', a], ['del', b]]) {
      assert.equal(lines.filter(l => l.kind !== exclude).map(l => l.text + '\n').join(''), original);
    }
  }
});

test('model sees a failed check in the middle of a long log, even after a previous projection', () => {
  const log = (code: number) => '[exit code: ' + code + ']\n' +
    Array.from({ length: 1400 }, (_, i) => i === 700 ? 'not ok 701 - 例外🙂\n  expected: 42\n  actual: 0' : 'ok ' + i + ' - passes').join('\n');
  const result: ToolResult = { callId: 'x', name: 'run_command', status: 'ok', output: log(0) };
  const project = () => toolContext([{ role: 'tool', results: [result] }]).get('0:0')!;
  assert.doesNotMatch(project(), /not ok 701/);
  result.output = log(1);
  const body = project();
  assert.match(body, /exit code: 1/);
  assert.match(body, /not ok 701 - 例外🙂\n  expected: 42\n  actual: 0/);
  assert.match(body, /ok 1399 - passes$/);
  assert.doesNotMatch(body, /\uFFFD/);
  assert.ok(Buffer.byteLength(body) <= TOOL_OUTPUT_BYTES);
  assert.equal(project(), body);
  result.name = 'read_file';
  assert.doesNotMatch(project(), /not ok 701/);
});

test('reusing a receipt at a different batch position respects its current byte allowance', () => {
  const result: ToolResult = { callId: 'x', name: 'read_file', status: 'ok', output: 'HEADER' + 'あ'.repeat(9000) };
  const first = toolContext([{ role: 'tool', results: [result] }]).get('0:0');
  const many = toolContext([{ role: 'tool', results: Array(10).fill(result) }]);
  assert.match(first!, /HEADER/);
  assert.doesNotMatch(many.get('0:9')!, /HEADER/);
  assert.equal(toolContext([{ role: 'tool', results: [result] }]).get('0:0'), first);
});

test('edit_file plans disjoint changes against one snapshot, approves and analyzes once', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-batch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'a');
  const original = 'abc\ndef\nabc\nxyz\n';
  fs.writeFileSync(file, original);
  const requests: ApprovalRequest[] = [];
  let analyzed = 0;
  const registry = new ToolRegistry([editFileTool]);
  const run = (additional_edits: unknown, old_string = 'xyz') => registry.executeOne({
    id: 'e', name: 'edit_file', args: { path: 'a', old_string, new_string: 'def', additional_edits },
  }, { root, approval: { async approve(req) { requests.push(req); return true; } },
    async analyze() { analyzed++; return null; } });
  const replace = (old_string: string) => ({ old_string, new_string: 'new' });
  for (const invalid of [[replace('missing')], [replace('yz')], [replace('abc')], [replace('')], [null],
    [{ ...replace('def'), path: 'elsewhere' }], 'def', [replace('def'), replace('def')]]) {
    const bad = await run(invalid);
    assert.equal(bad.status, 'error', JSON.stringify(invalid));
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  }
  assert.match((await run([replace('abc')])).output, /1行目.*3行目/);
  assert.equal(requests.length, 0);
  const result = await run([replace('def')]);
  assert.equal(result.status, 'ok', result.output);
  const expected = 'abc\nnew\nabc\ndef\n';
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  assert.equal(result.fileDigest, createHash('sha256').update(expected).digest('hex'));
  assert.equal(analyzed, 1);
  assert.equal(requests.length, 1);
  assert.match(requests[0].detail, /\+ new/);
  assert.match(requests[0].detail, /- xyz/);
});

test('compiler diagnostics survive between Unicode log sections without folding successful command output', () => {
  const lines = Array.from({ length: 1500 }, (_, i) => '作業中🙂 ' + i);
  lines[780] = 'src/app.ts(4,7): error TS2322: expected string\n  received: 123';
  const result: ToolResult = { callId: 'tsc', name: 'run_command', status: 'ok', output: '[exit code: 2]\n' + lines.join('\n') };
  const body = toolContext([{ role: 'tool', results: [result] }]).get('0:0')!;
  assert.match(body, /src\/app.ts\(4,7\): error TS2322: expected string\n  received: 123/);
  assert.match(body, /作業中🙂 1499$/);
  assert.doesNotMatch(body, /\uFFFD/);
  assert.ok(Buffer.byteLength(body) <= TOOL_OUTPUT_BYTES);
  assert.equal(result.output, '[exit code: 2]\n' + lines.join('\n'));
});

test('TAP folding retains skip and TODO directives and separate failures', () => {
  const lines = Array.from({ length: 1300 }, (_, i) => 'ok ' + i + ' - validates value');
  lines[399] += ' # SKIP network';
  lines[501] = 'not ok 501 - first';
  lines[650] += ' # TODO issue';
  lines[752] = 'not ok 752 - second';
  const result: ToolResult = { callId: 't', name: 'run_command', status: 'ok', output: '[exit code: 1]\n' + lines.join('\n') };
  const body = toolContext([{ role: 'tool', results: [result] }]).get('0:0')!;
  assert.match(body, /# SKIP network.*not ok 501.*# TODO issue.*not ok 752/s);
  assert.ok(Buffer.byteLength(body) < 1024);
});

test('Node TAP timing blocks fold only for matching passing test names and ordinary metadata', () => {
  const rows = Array.from({ length: 260 }, (_, i) =>
    `# Subtest: case ${i}\nok ${i} - case ${i}\n  ---\n  duration_ms: 0.125\n  type: 'test'\n  ...`);
  rows[90] = rows[90].replace('ok 90', 'not ok 90').replace('  ...', '  error: mismatch\n  ...');
  rows[120] = rows[120].replace('  ...', '  custom: keep\n  ...');
  rows[140] = rows[140].replace('# Subtest: case 140', '# Subtest: other');
  const output = '[exit code: 1]\nTAP version 13\n' + rows.join('\n');
  const result: ToolResult = { callId: 't', name: 'run_command', status: 'ok', output };
  const body = toolContext([{ role: 'tool', results: [result] }]).get('0:0')!;
  assert.match(body, /not ok 90.*error: mismatch.*custom: keep.*# Subtest: other/s);
  assert.ok(Buffer.byteLength(body) < 1500);
});

test('grouped edits honor denial and recheck the whole file after approval', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-edit-approval-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'a');
  const original = 'alpha\nunchanged\nbeta\n';
  fs.writeFileSync(file, original);
  const registry = new ToolRegistry([editFileTool]);
  const run = (approve: () => Promise<boolean>) => registry.executeOne({
    id: 'e', name: 'edit_file', args: {
      path: 'a', old_string: 'alpha', new_string: 'A', additional_edits: [{ old_string: 'beta', new_string: 'B' }],
    },
  }, { root, approval: { approve } });
  assert.match((await run(async () => false)).output, /DENIED/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const external = original.replace('unchanged', 'concurrent change');
  assert.equal((await run(async () => { fs.writeFileSync(file, external); return true; })).status, 'not-executed');
  assert.equal(fs.readFileSync(file, 'utf8'), external);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseInvocation } from '../src/index.ts';
import { reviewDecision, turnDecision } from '../src/mac.ts';

test('Apple Silicon package runs the Lispect CLI, turn decisions and policies', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async () => {
  const mac = await import('../dist/mac.js');
  const cli = await import('../dist/index.js');
  assert.ok(mac.macDirectory);
  assert.deepEqual(mac.argumentRoles(['--apikey', 'secret', 'chat']), ['key', 'command']);
  for (const argv of [
    [], ['--version'], ['--install-lean', '-h'], ['--cwd', '作業\n場所', 'session', 'list'],
    ['chat', '--apikey=a=b', '--model', 'fixed/scripted'], ['--apikey', ' a=b ', '-v'],
    ['--resume', '--help', 'auth', 'login', 'chatgpt'], ['control', 'stop', '--cwd', ''],
    ['--', 'x', '--help', '--another', '-v'], ['--model', 'x', 'plugin', 'add', '📁'],
  ]) assert.deepEqual(cli.parseInvocation(argv), parseInvocation(argv));
  for (const argv of [['--apikey'], ['--apikey', '--cwd'], ['--apikey=  ']]) {
    assert.throws(() => cli.parseInvocation(argv), /--apikey/);
  }
  for (const finish of [undefined, 'stop', 'tool-calls', 'length', 'error', 'aborted']) {
    for (const cancelled of [false, true]) for (const calls of [0, 2]) for (const reporting of [false, true]) {
      assert.equal(mac.turnDecision(finish, cancelled, calls, reporting),
        turnDecision(finish, cancelled, calls, reporting));
    }
  }
  for (const single of [true, false]) for (const check of ['none', 'passed', 'uncertain']) {
    for (const checkedFix of [true, false]) {
      assert.equal(mac.reviewDecision(single, check, checkedFix), reviewDecision(single, check, checkedFix));
    }
  }
  const { policy } = await import('../dist/policy/engine.js');
  assert.equal(policy().decide('scheduler', 3, 5, 2, 4), 2);
  assert.equal(policy().decide('authorization', 1, 1, 1, 1, 1, 1), 0);
});

test('Mac build refuses mismatched executables before parsing or running tools', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async t => {
  const fs = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const root = fs.mkdtempSync(join(tmpdir(), 'modkh-mac-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(join(root, 'mac'));
  for (const file of ['mac.js', 'mac/manifest.json']) {
    fs.copyFileSync(new URL('../dist/' + file, import.meta.url), join(root, file));
  }
  for (const file of ['turn', 'invocation', 'self-review']) fs.writeFileSync(join(root, 'mac', file), 'changed');
  const mac = await import(pathToFileURL(join(root, 'mac.js')).href);
  assert.equal(mac.reviewDecision(true, 'passed', false), 'review');
  assert.throws(() => mac.argumentRoles([]), /変更されています: invocation/);
  assert.throws(() => mac.turnDecision('stop', false, 1, false), /変更されています: turn/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { parseInvocation } from '../src/index.ts';

test('引数なしは chat(対話ハーネス)になる', () => {
  const { cmd, args } = parseInvocation([]);
  assert.equal(cmd, 'chat');
  assert.equal(args['@positional'], '');
});

test('フラグのみでも chat になり、フラグはそのまま渡る', () => {
  const { cmd, args } = parseInvocation(['--model', 'fixed/scripted', '--cwd', '/tmp/x']);
  assert.equal(cmd, 'chat');
  assert.equal(args['model'], 'fixed/scripted');
  assert.equal(args['cwd'], '/tmp/x');
});

test('明示的なサブコマンドは従来どおり解釈される', () => {
  assert.equal(parseInvocation(['session', 'list']).cmd, 'session');
  assert.equal(parseInvocation(['session', 'list']).args['@positional'], 'list');
  assert.equal(parseInvocation(['auth', 'login', 'chatgpt']).cmd, 'auth');
  assert.equal(parseInvocation(['chat', '--resume', 'abc']).cmd, 'chat');
});

test('help / version はどの位置にあっても優先される', () => {
  assert.equal(parseInvocation(['--help']).args['help'], 'true');
  assert.equal(parseInvocation(['--cwd', '/tmp', '-h']).args['help'], 'true');
  assert.equal(parseInvocation(['--version']).args['version'], 'true');
  assert.equal(parseInvocation(['-v']).args['version'], 'true');
});

test('--apikey accepts separate and attached values and rejects missing keys', () => {
  assert.equal(parseInvocation(['--apikey', 'a=b']).args.apikey, 'a=b');
  assert.equal(parseInvocation(['chat', '--apikey=a=b']).args.apikey, 'a=b');
  for (const args of [['--apikey'], ['--apikey', '--model', 'local-llm/m'], ['--apikey=']]) {
    assert.throws(() => parseInvocation(args), /--apikey/);
  }
});

test('macOS holds an idle sleep assertion for the lifetime of a modkh session', { skip: process.platform !== 'darwin' }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'modkh-sleep-'));
  const entry = process.env.MODKH_TEST_ENTRY ?? new URL('../src/index.ts', import.meta.url).pathname;
  const cli = spawn(process.execPath, [entry, '--model', 'fixed/scripted'], {
    cwd: root, env: { ...process.env, MODKH_HOME: root, MODKH_PLAIN: '1', MODKH_AGENTICREPLAY: '0' },
    stdio: ['pipe', 'ignore', 'ignore'], timeout: 20_000,
  });
  const closed = once(cli, 'close');
  t.after(async () => {
    cli.kill('SIGKILL');
    await closed;
    rmSync(root, { recursive: true, force: true });
  });

  const assertion = new RegExp(`\\(caffeinate\\):[^\\n]*PreventUserIdleSystemSleep[^\\n]*\\n\\s*Details:[^\\n]*Process ID ${cli.pid}\\b`);
  const assertions = () => execFileSync('/usr/bin/pmset', ['-g', 'assertions'], { encoding: 'utf8' });
  await t.waitFor(() => assert.match(assertions(), assertion), { timeout: 8000 });
  cli.stdin.end('/exit\n');
  assert.equal((await closed)[0], 0);
  await t.waitFor(() => assert.doesNotMatch(assertions(), assertion), { timeout: 8000 });
});

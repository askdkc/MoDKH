import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mountTestLean } from './lean-runtime.ts';
import { elanHome, findLean } from '../src/tools/lean-runtime.ts';

const entry = process.env.MODKH_TEST_ENTRY ?? fileURLToPath(new URL('../src/index.ts', import.meta.url));
function workspace(t: test.TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'modkh lean test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function cli(root: string, args: string[], input = '/exit\n') {
  return spawnSync(process.execPath, [entry, ...args, '--cwd', root], {
    cwd: os.tmpdir(), input, timeout: 30000, encoding: 'utf8',
    env: { HOME: root, PATH: '/usr/bin:/bin', MODKH_HOME: path.join(root, 'config'), MODKH_PLAIN: '1',
      MODKH_AGENTICREPLAY: '0', ELAN_HOME: path.join(root, 'other'), ELAN_TOOLCHAIN: 'invalid' },
  });
}

test('Lean status is read-only, ignores legacy locations and never downloads in ordinary chat', t => {
  const root = workspace(t);
  const old = path.join(root, '.dkh', 'elan', 'bin');
  fs.mkdirSync(old, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(old, 'lean'));
  assert.equal(findLean(root), undefined);
  const probe = cli(root, ['lean', 'status']);
  assert.equal(probe.status, 1);
  assert.match(probe.stderr, /modkh lean install/);
  const chat = cli(root, ['--model', 'fixed/scripted']);
  assert.equal(chat.status, 0, chat.stderr);
  assert.equal(fs.existsSync(elanHome(root)), false);
});

test('auto-install reuses the workspace default across restarts without shell configuration', t => {
  const root = workspace(t);
  mountTestLean(root);
  const shim = path.join(root, '.modkh', 'elan', 'bin', 'lean');
  assert.equal(findLean(root)?.command, shim);
  assert.equal(findLean(root, process.execPath)?.command, process.execPath);
  assert.equal(findLean(root, path.join(root, 'missing')), undefined);
  for (const args of [['lean', 'install'], ['--install-lean', '--model', 'fixed/scripted'], ['lean', 'status']]) {
    const result = cli(root, args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Lean \(version 4\./);
    assert.ok(result.stdout.includes(shim), result.stdout);
    assert.doesNotMatch(result.stdout, /導入しています/);
  }
  assert.equal(fs.existsSync(path.join(root, '.elan')), false);
});

test('a missing toolchain is not a usable installation and status does not invoke its shim', t => {
  const root = workspace(t);
  const home = elanHome(root);
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.toml'), 'default_toolchain = "leanprover/lean4:v4.36.0"\n');
  fs.writeFileSync(path.join(home, 'bin', 'lean'), '#!/bin/sh\necho invoked > "$ELAN_HOME/invoked"\n', { mode: 0o700 });
  assert.equal(cli(root, ['lean', 'status']).status, 1);
  assert.equal(fs.existsSync(path.join(home, 'invoked')), false);
});

test('chat gives contextual Lean guidance before connecting and never sends slash commands to a model', t => {
  const root = workspace(t);
  const ordinary = cli(root, []);
  assert.doesNotMatch(ordinary.stdout, /\/lean install/);
  const formal = cli(root, ['--lean-contract', 'Expected.lean', '--lean-theorem', 'goal']);
  assert.match(formal.stdout, /未導入.*\/lean install/);
  for (const command of ['/lean', '/lean status', '/enno-oduno', '/enno-oduno 仕様の検証', '/agents', '/help']) {
    const result = cli(root, [], command + '\n/exit\n');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\/lean install/, command);
    assert.doesNotMatch(result.stdout, /接続先を選びます/);
  }
  assert.equal(fs.existsSync(elanHome(root)), false);
  assert.equal(fs.existsSync(path.join(root, 'Proof.lean')), false);
});

test('chat handles invalid Lean commands and installation failures without ending the session', t => {
  const root = workspace(t);
  fs.mkdirSync(elanHome(root), { recursive: true });
  fs.writeFileSync(path.join(elanHome(root), 'keep'), 'preserved');
  const result = cli(root, [], '/lean install extra\n/lean install\n/lean status\n/exit\n');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /使い方.*\/lean install/);
  assert.match(result.stdout, /既存の .modkh\/elan が不完全/);
  assert.match(result.stdout, /未導入.*\/lean install/);
  assert.equal(fs.readFileSync(path.join(elanHome(root), 'keep'), 'utf8'), 'preserved');
});

test('chat can check and reuse Lean in the current session without a model', t => {
  const root = workspace(t);
  mountTestLean(root);
  const result = cli(root, [], '/lean install\n/lean status\n/agents\n/exit\n');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/Lean \(version 4\./g)?.length, 2, result.stdout);
  assert.doesNotMatch(result.stdout, /導入しています|未導入|接続先を選びます/);
  assert.match(result.stdout, /後鬼/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Control } from '../src/policy/control.ts';
import { RunQueue } from '../src/scheduler/queue.ts';

test('SQLite queue fences takeover, reconciles uncertain effects and drains', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const a = new RunQueue(db), b = new RunQueue(db);
  const plan = 'a'.repeat(64);
  const low = a.submit('low', plan, 1);
  assert.equal(a.submit('low', plan, 2).priority, low.priority);
  assert.throws(() => b.submit('low', 'b'.repeat(64), 1));
  b.submit('high', plan, 10);
  const job = a.claim(plan)!;
  assert.equal(job.id, 'high');
  assert.equal(b.renew({...job, owner:'other'}), false);
  assert.equal(b.claim(plan)?.id, 'low');
  assert.equal(a.claim(plan), undefined);
  assert.equal(a.renew(job), true);
  assert.equal(a.finish(job, 'suspended', 'checkpoint').step, 1);
  assert.equal(b.resume(job.id).step, 1);
  const next = b.claim(plan)!;
  assert.notEqual(next.owner, job.owner);
  assert.equal(a.renew(job), false);
  assert.throws(() => a.finish(job, 'completed', 'stale'));
  assert.equal(b.finish(next, 'completed', 'done').phase, 'completed');
  db.exec("UPDATE modkh_queue SET expires=0 WHERE id='low'");
  const lost = b.recover()[0];
  assert.equal(lost.phase, 'unknown');
  assert.throws(() => b.resume(lost.id));
  assert.equal(a.claim(plan), undefined);
  assert.equal(a.halt().status, 'draining');
  assert.throws(() => b.restart());
  assert.throws(() => b.submit('stopped', plan, 1));
  assert.throws(() => b.reconcile('low', plan, 'wrong', 'no-effect'));
  assert.equal(b.reconcile('low', plan, 'low/0/' + lost.owner, 'no-effect').phase, 'retryable');
  assert.equal(b.restart().status, 'running');
  a.resume('low');
  const retry = a.claim(plan)!;
  assert.equal(b.halt().status, 'draining');
  assert.equal(a.renew(retry), false);
  assert.throws(() => a.finish(retry, 'completed', 'too late'));
  assert.equal(a.finish(retry,'cancelled','confirmed').phase, 'cancelled');
  assert.equal(b.status().status, 'stopped');
});

test('concurrent local processes can claim a persisted SQLite job only once', async t => {
  const home = mkdtempSync(join(tmpdir(), 'modkh-queue-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plan = 'd'.repeat(64);
  const control = new Control(home);
  try { new RunQueue(control.db).submit('race', plan, 50); }
  finally { control.db.close(); }

  const code = `import { Control } from './src/policy/control.ts';
    import { RunQueue } from './src/scheduler/queue.ts';
    const control = new Control(process.argv[1]);
    try { console.log(JSON.stringify(new RunQueue(control.db).claim(process.argv[2]) ?? null)); }
    finally { control.db.close(); }`;
  const execute = promisify(execFile);
  const workers = await Promise.all(Array.from({ length: 8 }, async () => {
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', code, home, plan], { timeout: 15000 });
    return JSON.parse(stdout);
  }));
  const winners = workers.filter(Boolean);
  assert.equal(winners.length, 1);
  assert.equal(winners[0].id, 'race');
  const reopened = new Control(home);
  try {
    const queue = new RunQueue(reopened.db);
    assert.equal(queue.finish(winners[0], 'completed', 'confirmed').phase, 'completed');
  } finally { reopened.db.close(); }
});

test('removed service options cannot accidentally stop the local queue or chat', t => {
  const home = mkdtempSync(join(tmpdir(), 'modkh-options-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const command of ['queue', 'control']) {
    for (const flags of [['--service', 'remote'], ['--service=remote']]) {
      const result = spawnSync(process.execPath, ['src/index.ts', command, 'stop', ...flags], {
        env: { HOME: home, MODKH_HOME: home, PATH: process.env.PATH }, encoding: 'utf8', timeout: 5000,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Unknown (queue|control) option/);
      assert.equal(existsSync(join(home, 'control.sqlite')), false);
    }
  }
});

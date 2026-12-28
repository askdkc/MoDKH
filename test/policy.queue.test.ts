import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sha256 } from '../src/lisp/runtime.ts';
import { Control } from '../src/policy/control.ts';
import { RunQueue } from '../src/scheduler/queue.ts';

test('SQLite queue fences takeover, reconciles uncertain effects and drains', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const a = new RunQueue(db, process.cwd()), b = new RunQueue(db, process.cwd());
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
  assert.deepEqual(a.history('high').map(e => e.phase), ['queued', 'running']);
  assert.throws(() => a.history(''), /requires --id/);
  assert.throws(() => a.history('missing'), /Unknown job/);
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
  assert.throws(() => b.reconcile('low', plan, 'wrong', 'no-effect', 1));
  const retried = b.reconcile('low', plan, 'low/0/' + lost.owner, 'no-effect', 1);
  assert.equal(retried.phase, 'retryable');
  assert.equal(retried.step, 0);
  assert.equal(b.restart().status, 'running');
  a.resume('low');
  const retry = a.claim(plan)!;
  assert.equal(retry.step, lost.step);
  assert.notEqual(retry.owner, lost.owner);
  assert.equal(b.halt().status, 'draining');
  assert.equal(a.renew(retry), false);
  assert.throws(() => a.finish(retry, 'completed', 'too late'));
  assert.equal(a.finish(retry,'cancelled','confirmed').phase, 'cancelled');
  assert.equal(b.status().status, 'stopped');
});

test('reconciliation advances only confirmed checkpoints and completes only at the last step', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queue = new RunQueue(db, process.cwd());
  const plan = 'c'.repeat(64);
  queue.submit('check', plan, 0);
  const first = queue.claim(plan)!;
  assert.equal(queue.finish(first, 'suspended', 'first receipt').step, 1);
  queue.resume(first.id);
  const second = queue.claim(plan)!;
  db.exec("UPDATE modkh_queue SET expires=unixepoch() WHERE id='check'");
  const [unknown] = queue.recover();
  const key = `${second.id}/${second.step}/${second.owner}`;
  assert.equal(unknown.phase, 'unknown');
  assert.equal(unknown.step, 1);
  assert.throws(() => queue.resume(second.id), /Not resumable/);
  assert.throws(() => queue.reconcile(second.id, 'b'.repeat(64), key, 'completed', 3), /key mismatch/);
  assert.throws(() => queue.reconcile(second.id, plan, `${second.id}/0/${second.owner}`, 'completed', 3), /key mismatch/);
  assert.throws(() => queue.reconcile(second.id, plan, key, 'retryable', 3), /Expected observed outcome/);
  assert.throws(() => queue.reconcile(second.id, plan, key, 'completed', 1), /Invalid checkpoint/);
  assert.deepEqual(queue.list(), [unknown]);

  const before = queue.history('check');
  assert.equal(before.at(-1)?.result, null);
  assert.equal(before.at(-1)?.owner, second.owner);
  db.exec(`CREATE TRIGGER interrupt_reconciliation BEFORE UPDATE OF step ON modkh_queue
    WHEN OLD.phase='unknown' AND NEW.phase='suspended'
    BEGIN SELECT RAISE(ABORT, 'fixture reconciliation failure'); END`);
  assert.throws(() => queue.reconcile(second.id, plan, key, 'completed', 3), /fixture reconciliation failure/);
  assert.deepEqual(queue.list(), [unknown]);
  assert.deepEqual(queue.history('check'), before);
  db.exec('DROP TRIGGER interrupt_reconciliation');

  const checkpoint = queue.reconcile(second.id, plan, key, 'completed', 3);
  assert.equal(checkpoint.phase, 'suspended');
  assert.equal(checkpoint.step, 2);
  assert.equal(checkpoint.result, 'operator:completed');
  assert.equal(checkpoint.expires, 0);
  assert.equal(queue.claim(plan), undefined);
  assert.throws(() => queue.reconcile(second.id, plan, key, 'completed', 3), /key mismatch/);
  queue.resume(second.id);
  const last = queue.claim(plan)!;
  assert.equal(last.step, 2);
  assert.notEqual(last.owner, second.owner);
  assert.throws(() => queue.finish(second, 'completed', 'stale'), /lease/);

  queue.finish(last, 'unknown', 'unconfirmed');
  // Older versions could persist this intermediate phase before recording the outcome.
  db.exec("UPDATE modkh_queue SET phase='reconciling' WHERE id='check'");
  const lastKey = `${last.id}/${last.step}/${last.owner}`;
  assert.throws(() => queue.reconcile(last.id, plan, key, 'completed', 3), /key mismatch/);
  const completed = queue.reconcile(last.id, plan, lastKey, 'completed', 3);
  assert.equal(completed.phase, 'completed');
  assert.equal(completed.step, 3);
  assert.throws(() => queue.reconcile(last.id, plan, lastKey, 'completed', 3), /key mismatch/);
  assert.throws(() => queue.resume(last.id), /Not resumable/);
  assert.equal(queue.claim(plan), undefined);
});

test('confirming an unknown single-step job records one completed step', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queue = new RunQueue(db, process.cwd());
  const plan = 'e'.repeat(64);
  queue.submit('single', plan, 0);
  const job = queue.claim(plan)!;
  const unknown = queue.finish(job, 'unknown', 'unconfirmed');
  assert.equal(unknown.step, 0);
  const completed = queue.reconcile(job.id, plan, `${job.id}/0/${job.owner}`, 'completed', 1);
  assert.equal(completed.phase, 'completed');
  assert.equal(completed.step, 1);
});

test('no-effect retries the same checkpoint and failed reconciliation ends the job', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queue = new RunQueue(db, process.cwd());
  const plan = 'f'.repeat(64);
  queue.submit('check', plan, 0);
  const first = queue.claim(plan)!;
  queue.finish(first, 'suspended', 'confirmed');
  queue.resume('check');
  const job = queue.claim(plan)!;
  queue.finish(job, 'unknown', 'unconfirmed');
  const key = `${job.id}/${job.step}/${job.owner}`;
  const retryable = queue.reconcile(job.id, plan, key, 'no-effect', 3);
  assert.equal(retryable.phase, 'retryable');
  assert.equal(retryable.step, 1);
  queue.resume(job.id);
  const retry = queue.claim(plan)!;
  assert.equal(retry.step, 1);
  assert.notEqual(retry.owner, job.owner);
  queue.finish(retry, 'unknown', 'unconfirmed');
  assert.throws(() => queue.reconcile(job.id, plan, key, 'completed', 3), /key mismatch/);
  const failed = queue.reconcile(retry.id, plan, `${retry.id}/${retry.step}/${retry.owner}`, 'failed', 3);
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.step, 1);
  assert.equal(failed.result, 'operator:failed');
  assert.deepEqual(queue.history('check').filter(e => e.result).map(e => [e.step, e.checkpoint, e.owner, e.result]), [
    [0, 1, first.owner, 'confirmed'],
    [1, 1, job.owner, 'unconfirmed'],
    [1, 1, job.owner, 'operator:no-effect'],
    [1, 1, retry.owner, 'unconfirmed'],
    [1, 1, retry.owner, 'operator:failed'],
  ]);
  assert.throws(() => queue.resume(job.id), /Not resumable/);
  assert.equal(queue.claim(plan), undefined);
});

test('concurrent local processes claim and reconcile a persisted SQLite attempt only once', async t => {
  const home = mkdtempSync(join(tmpdir(), 'modkh-queue-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const contents = JSON.stringify(['printf first', 'printf second']);
  const plan = sha256(contents);
  const planFile = join(home, 'plan.json');
  writeFileSync(planFile, contents);
  const control = new Control(home);
  try { new RunQueue(control.db, process.cwd()).submit('race', plan, 50); }
  finally { control.db.close(); }

  const code = `import { Control } from './src/policy/control.ts';
    import { RunQueue } from './src/scheduler/queue.ts';
    const control = new Control(process.argv[1]);
    try { console.log(JSON.stringify(new RunQueue(control.db, process.cwd()).claim(process.argv[2]) ?? null)); }
    finally { control.db.close(); }`;
  const execute = promisify(execFile);
  const workers = await Promise.all(Array.from({ length: 8 }, async () => {
    const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', code, home, plan], { timeout: 15000 });
    return JSON.parse(stdout);
  }));
  const winners = workers.filter(Boolean);
  assert.equal(winners.length, 1);
  const [job] = winners;
  assert.equal(job.id, 'race');
  const reopened = new Control(home);
  try {
    const queue = new RunQueue(reopened.db, process.cwd());
    reopened.db.exec("UPDATE modkh_queue SET expires=0 WHERE id='race'");
    const key = `${job.id}/${job.step}/${job.owner}`;
    const args = ['src/index.ts', 'queue', 'reconcile', '--id', job.id, '--plan', planFile, '--key', key, '--outcome', 'completed'];
    const outcomes = await Promise.allSettled(Array.from({ length: 4 }, () => execute(process.execPath, args, {
      env: { ...process.env, MODKH_HOME: home }, timeout: 15000,
    })));
    const confirmed = outcomes.flatMap(outcome => {
      if (outcome.status === 'fulfilled') return [JSON.parse(outcome.value.stdout)];
      assert.equal(outcome.reason.code, 1);
      assert.match(outcome.reason.stderr, /Reconciliation key mismatch|Concurrent reconciliation/);
      return [];
    });
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].phase, 'suspended');
    assert.equal(confirmed[0].step, 1);
    assert.equal(queue.resume(job.id).step, 1);
    const next = queue.claim(plan)!;
    assert.equal(next.step, 1);
    const done = queue.finish(next, 'completed', 'confirmed');
    assert.equal(done.phase, 'completed');
    assert.equal(done.step, 2);
    const { stdout } = await execute(process.execPath, ['src/index.ts', 'queue', 'history', '--id', 'race'], {
      env: { ...process.env, MODKH_HOME: home },
    });
    assert.deepEqual(JSON.parse(stdout), { id: 'race', events: queue.history('race').map(event => ({ ...event })) });
    assert.deepEqual(queue.history('race').map(e => e.phase),
      ['queued', 'running', 'unknown', 'suspended', 'queued', 'running', 'completed']);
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

test('same plan in two roots isolates selection, leases and recovery', t => {
  const dir = mkdtempSync(join(tmpdir(), 'queue-roots-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(dir, {recursive:true, force:true}); });
  mkdirSync(join(dir, 'a'));
  mkdirSync(join(dir, 'b'));
  symlinkSync(join(dir, 'a'), join(dir, 'alias'));
  const a = new RunQueue(db, join(dir, 'a')), b = new RunQueue(db, join(dir, 'b'));
  const alias = new RunQueue(db, join(dir, 'alias'));
  const plan = 'a'.repeat(64);
  a.submit('A', plan, 99);
  assert.equal(alias.submit('A', plan, 0).priority, 99);
  assert.throws(() => b.submit('A', plan, 99), /workspace/);
  assert.deepEqual(b.cancel('A'), []);
  assert.equal(b.claim(plan), undefined);
  b.submit('B', plan, 0);
  assert.equal(b.claim(plan, 'A'), undefined);
  assert.equal(b.claim(plan)?.id, 'B');
  const job = alias.claim(plan)!;
  assert.equal(b.renew(job), false);
  assert.throws(() => b.finish(job, 'completed', 'wrong'), /lease/);
  a.finish(job, 'unknown', 'uncertain');
  const key = 'A/0/' + job.owner;
  const before = a.history('A');
  assert.throws(() => b.reconcile('A', plan, key, 'completed', 2), /mismatch/);
  assert.throws(() => b.reconcile('A', plan, key, 'no-effect', 2), /mismatch/);
  assert.deepEqual(a.history('A'), before);
  a.reconcile('A', plan, key, 'completed', 2);
  assert.throws(() => b.resume('A'), /Not resumable/);
  assert.equal(alias.resume('A').step, 1);
  assert.ok(a.history('A').every(event => event.workspace === a.workspace));
});

test('legacy attempts remain unbound until explicit stopped migration, with history preserved', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const plan = 'c'.repeat(64);
  db.exec(`CREATE TABLE modkh_queue(id TEXT PRIMARY KEY, plan TEXT, priority INTEGER,
    phase TEXT, step INTEGER, owner TEXT, generation INTEGER, expires INTEGER, created INTEGER, result TEXT, stop INTEGER);
    CREATE TABLE modkh_queue_events(seq INTEGER PRIMARY KEY, job TEXT, at INTEGER DEFAULT (unixepoch()),
      previous TEXT, phase TEXT, step INTEGER, checkpoint INTEGER, owner TEXT, stop INTEGER, result TEXT);
    INSERT INTO modkh_queue VALUES ('old','${plan}',1,'running',1,'attempt',0,0,1,'',0),
      ('ready','${plan}',1,'queued',0,'',0,0,1,'',0);
    INSERT INTO modkh_queue_events VALUES (42,'old',1,'queued','running',1,1,'attempt',0,NULL);
    CREATE TRIGGER modkh_queue_changed AFTER UPDATE ON modkh_queue
      BEGIN SELECT RAISE(ABORT,'obsolete trigger'); END`);
  const q = new RunQueue(db, '.');
  assert.equal(q.claim(plan), undefined);
  assert.throws(() => q.submit('ready', plan, 1));
  assert.throws(() => q.reconcile('old', plan, 'old/1/attempt', 'completed', 2));
  assert.throws(() => q.bindLegacy('old', plan));
  assert.equal(q.halt().status, 'draining');
  assert.throws(() => q.bindLegacy('old', 'd'.repeat(64)));
  assert.equal(q.bindLegacy('old', plan).phase, 'unknown');
  assert.throws(() => q.bindLegacy('old', plan));
  assert.throws(() => db.exec("UPDATE modkh_queue SET workspace=NULL WHERE id='old'"));
  const reopened = new RunQueue(db, '.');
  assert.deepEqual(reopened.history('old').map(e => [e.seq,e.workspace,e.phase,e.result]), [
    [42,null,'running',null], [43,null,'unknown',null], [44,q.workspace,'unknown',null],
  ]);
  assert.throws(() => reopened.restart());
  assert.equal(reopened.reconcile('old', plan, 'old/1/attempt', 'completed', 2).step, 2);
  reopened.bindLegacy('ready', plan);
  reopened.restart();
  assert.equal(reopened.claim(plan)?.id, 'ready');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { RunQueue, postgres, sqlite, type Query } from '../src/scheduler/queue.ts';

function exercise(query: Query) {
  const a = new RunQueue(query), b = new RunQueue(query);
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
  query("UPDATE modkh_queue SET expires=0 WHERE id='low'");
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
}
test('SQLite queue fences takeover, reconciles uncertain effects and drains', () => {
  const db = new DatabaseSync(':memory:');
  try { exercise(sqlite(db)); } finally { db.close(); }
});
test('isolated PostgreSQL queue enforces the same protocol', {skip: !process.env.MODKH_PG_TEST}, () => {
  exercise(postgres('modkh_test'));
});

test('concurrent PostgreSQL workers cannot acquire the same plan twice', {skip: !process.env.MODKH_PG_TEST}, async () => {
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const plan = 'd'.repeat(64);
  const queue = new RunQueue(postgres('modkh_test'));
  if (queue.status().status === 'stopped') queue.restart();
  queue.submit('race',plan,50);
  const code = `import {RunQueue,postgres} from './src/scheduler/queue.ts';
    const queue = new RunQueue(postgres('modkh_test'));
    console.log(JSON.stringify(queue.claim(process.argv[1]) ?? null));`;
  const workers = await Promise.all(Array.from({length:8}, async () => {
    const {stdout} = await promisify(execFile)(process.execPath,['--input-type=module','-e',code,plan],{timeout:15000});
    return JSON.parse(stdout);
  }));
  const winners = workers.filter(Boolean);
  assert.equal(winners.length,1);
  assert.equal(winners[0].id,'race');
  assert.equal(queue.finish(winners[0],'completed','confirmed').phase,'completed');
});

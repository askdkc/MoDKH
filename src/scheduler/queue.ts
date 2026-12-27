import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { phases, policy, type Phase } from '../policy/engine.ts';

export interface Job {
  id: string; plan: string; phase: Phase; priority: number; step: number; owner: string;
  generation: number; expires: number; result: string; stop: number;
}

export interface QueueEvent {
  seq: number; at: number; previous: Phase | null; phase: Phase; step: number;
  checkpoint: number; owner: string; stop: number; result: string | null;
}

function transition(before: Phase, after: Phase) {
  if (!policy().decide('lifecycle', phases.indexOf(before), phases.indexOf(after))) throw Error('Forbidden job transition');
}

export function completedStepPhase(step: number, stepCount: number): 'suspended' | 'completed' {
  if (!Number.isSafeInteger(step) || !Number.isSafeInteger(stepCount) || step < 0 || step >= stepCount) {
    throw Error('Invalid checkpoint');
  }
  return step + 1 === stepCount ? 'completed' : 'suspended';
}

/** The database carries only plan digests. A worker must independently supply the exact approved plan. */
export class RunQueue {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS modkh_dispatch (
      id INTEGER PRIMARY KEY, stopped INTEGER NOT NULL, generation INTEGER NOT NULL);
      INSERT INTO modkh_dispatch VALUES (1,0,0) ON CONFLICT(id) DO NOTHING;
      CREATE TABLE IF NOT EXISTS modkh_queue (
      id TEXT PRIMARY KEY, plan TEXT NOT NULL, priority INTEGER NOT NULL, phase TEXT NOT NULL,
      step INTEGER NOT NULL DEFAULT 0, owner TEXT NOT NULL DEFAULT '', generation INTEGER NOT NULL DEFAULT 0,
      expires BIGINT NOT NULL DEFAULT 0, created BIGINT NOT NULL, result TEXT NOT NULL DEFAULT '', stop INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS modkh_queue_events (
        seq INTEGER PRIMARY KEY, job TEXT NOT NULL, at INTEGER NOT NULL DEFAULT (unixepoch()),
        previous TEXT, phase TEXT NOT NULL, step INTEGER NOT NULL, checkpoint INTEGER NOT NULL,
        owner TEXT NOT NULL, stop INTEGER NOT NULL, result TEXT);
      CREATE INDEX IF NOT EXISTS modkh_queue_history ON modkh_queue_events(job, seq);
      CREATE TRIGGER IF NOT EXISTS modkh_queue_submitted AFTER INSERT ON modkh_queue
      BEGIN
        INSERT INTO modkh_queue_events(job,phase,step,checkpoint,owner,stop)
        VALUES(NEW.id,NEW.phase,NEW.step,NEW.step,NEW.owner,NEW.stop);
      END;
      CREATE TRIGGER IF NOT EXISTS modkh_queue_changed AFTER UPDATE OF phase,stop ON modkh_queue
      WHEN OLD.phase <> NEW.phase OR OLD.stop <> NEW.stop
      BEGIN
        INSERT INTO modkh_queue_events(job,previous,phase,step,checkpoint,owner,stop,result)
        VALUES(NEW.id,OLD.phase,NEW.phase,OLD.step,NEW.step,NEW.owner,NEW.stop,
          -- Only finish and reconciliation publish receipts. An expired attempt has no receipt.
          CASE WHEN OLD.phase='running' AND NEW.phase<>'running' AND NEW.result<>''
                 OR OLD.phase IN ('unknown','reconciling') AND NEW.phase IN ('retryable','failed','completed','suspended')
               THEN NEW.result END);
      END`);
    this.recover();
  }
  private query<T>(sql: string, ...params: (number | string)[]) {
    return this.db.prepare(sql).all(...params) as T[];
  }

  recover() {
    transition('running','unknown');
    return this.query<Job>("UPDATE modkh_queue SET phase='unknown',result='' WHERE phase='running' AND expires<=unixepoch() RETURNING *");
  }
  list() { return this.query<Job>('SELECT * FROM modkh_queue ORDER BY created DESC,id LIMIT 1000'); }
  history(id: string) {
    if (!id) throw Error('Queue history requires --id');
    if (!this.db.prepare('SELECT 1 FROM modkh_queue WHERE id=?').get(id)) throw Error('Unknown job');
    return this.query<QueueEvent>(`SELECT seq,at,previous,phase,step,checkpoint,owner,stop,result
      FROM modkh_queue_events WHERE job=? ORDER BY seq`, id);
  }
  submit(id: string, plan: string, priority: number) {
    if (!/^[a-z0-9_-]{1,128}$/i.test(id) || !/^[0-9a-f]{64}$/.test(plan) ||
        !Number.isInteger(priority) || Math.abs(priority) > 1000) throw Error('Invalid submission');
    this.db.prepare(`INSERT INTO modkh_queue(id,plan,priority,phase,created)
      SELECT ?,?,?,'queued',unixepoch() WHERE EXISTS (SELECT 1 FROM modkh_dispatch WHERE stopped=0)
      ON CONFLICT(id) DO NOTHING`).run(id, plan, priority);
    const job = this.query<Job>('SELECT * FROM modkh_queue WHERE id=?', id)[0];
    if (!job || job.plan !== plan) throw Error('Queue stopped or idempotency key reused for another plan');
    return job;
  }
  claim(plan: string) {
    transition('queued','running');
    return this.query<Job>(`UPDATE modkh_queue SET phase='running',result='',owner=?,expires=unixepoch()+30,
      generation=(SELECT generation FROM modkh_dispatch WHERE id=1)
      WHERE id=(SELECT id FROM modkh_queue WHERE phase='queued' AND plan=? AND stop=0
        ORDER BY priority DESC,created,id LIMIT 1) AND phase='queued' AND stop=0
        AND EXISTS (SELECT 1 FROM modkh_dispatch WHERE stopped=0) RETURNING *`, randomUUID(), plan)[0];
  }
  renew(job: Job) {
    const row = this.query<Job>(`UPDATE modkh_queue SET expires=unixepoch()+30
      WHERE id=? AND phase='running' AND owner=? AND expires>unixepoch() AND stop=0
      AND generation=(SELECT generation FROM modkh_dispatch WHERE stopped=0) RETURNING *`, job.id, job.owner)[0];
    return !!row && Boolean(policy().decide('lease', Number(row.owner === job.owner), job.generation + 1, row.generation + 1, 0, 30));
  }
  finish(job: Job, next: 'suspended'|'completed'|'failed'|'unknown'|'cancelled', receipt: string) {
    transition('running', next);
    const success = next === 'completed' || next === 'suspended';
    const row = this.query<Job>(`UPDATE modkh_queue SET phase=?,step=step+?,result=?,expires=0
      WHERE id=? AND owner=? AND phase='running' AND expires>unixepoch()
      AND (?=0 OR (stop=0 AND generation=(SELECT generation FROM modkh_dispatch WHERE stopped=0))) RETURNING *`,
      next, Number(success), receipt, job.id, job.owner, Number(success))[0];
    if (!row) throw Error('Worker lease or stop state changed. Reconcile before retrying.');
    return row;
  }
  resume(id: string) {
    transition('suspended','queued');
    transition('retryable','queued');
    const job = this.query<Job>(`UPDATE modkh_queue SET phase='queued',owner='',stop=0
      WHERE id=? AND phase IN ('suspended','retryable') AND EXISTS (SELECT 1 FROM modkh_dispatch WHERE stopped=0)
      RETURNING *`, id)[0];
    if (!job) throw Error('Not resumable');
    return job;
  }
  reconcile(id: string, plan: string, key: string, outcome: string, stepCount: number) {
    if (outcome !== 'completed' && outcome !== 'failed' && outcome !== 'no-effect') throw Error('Expected observed outcome');
    const job = this.query<Job>(`SELECT * FROM modkh_queue WHERE id=? AND plan=?
      AND id || '/' || step || '/' || owner=? AND phase IN ('unknown','reconciling')`, id, plan, key)[0];
    if (!job) throw Error('Reconciliation key mismatch');
    const successPhase = completedStepPhase(job.step, stepCount);
    const next = outcome === 'no-effect' ? 'retryable' : outcome === 'completed' ? successPhase : 'failed';
    // Check both lifecycle edges before publishing the outcome. Older rows may already be reconciling.
    if (job.phase === 'unknown') transition('unknown','reconciling');
    transition('reconciling', next);
    // Reconciliation is tied to the matched attempt, and only no-effect can authorize retrying it.
    if (outcome === 'no-effect' && !policy().decide('recovery', phases.indexOf('reconciling'), 1, 1, 1)) throw Error('Unsafe retry');
    const changed = this.query<Job>(`UPDATE modkh_queue SET phase=?,step=step+?,result=?,expires=0
      WHERE id=? AND plan=? AND phase=? AND step=? AND owner=? RETURNING *`,
      next, Number(outcome === 'completed'), 'operator:' + outcome, id, plan, job.phase, job.step, job.owner)[0];
    if (!changed) throw Error('Concurrent reconciliation');
    return changed;
  }
  cancel(id: string) {
    transition('queued','cancelled');
    return this.query<Job>(`UPDATE modkh_queue SET stop=1,phase=CASE WHEN phase='queued' THEN 'cancelled' ELSE phase END
      WHERE id=? AND phase IN ('queued','running') RETURNING *`, id);
  }
  halt() {
    this.db.exec('UPDATE modkh_dispatch SET stopped=1,generation=generation+1 WHERE id=1 AND stopped=0');
    return this.status();
  }
  status() {
    const {stopped} = this.query<{stopped: number}>('SELECT stopped FROM modkh_dispatch WHERE id=1')[0];
    const pending = this.query<{id: string}>("SELECT id FROM modkh_queue WHERE phase IN ('running','unknown','reconciling')");
    return { status: stopped ? pending.length ? 'draining' : 'stopped' : 'running', pending: pending.map(r => r.id) };
  }
  restart() {
    const state = this.status();
    if (state.status !== 'stopped') throw Error('Workers or outcomes still unconfirmed');
    this.db.exec('UPDATE modkh_dispatch SET stopped=0 WHERE id=1');
    return this.status();
  }
}

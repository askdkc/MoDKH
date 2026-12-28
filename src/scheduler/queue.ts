import { realpathSync, statSync } from 'node:fs';
import { transaction } from '../policy/control.ts';
import { sha256 } from '../lisp/runtime.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { phases, policy, type Phase } from '../policy/engine.ts';

export interface Job {
  id: string; workspace: string | null; plan: string; phase: Phase; priority: number; step: number; owner: string;
  generation: number; expires: number; result: string; stop: number;
}

export interface QueueEvent {
  seq: number; workspace: string | null; at: number; previous: Phase | null; phase: Phase; step: number;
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

/** The database carries plan and workspace digests. A worker must independently supply the exact approved plan. */
export class RunQueue {
  private readonly db: DatabaseSync;

  readonly workspace: string;

  constructor(db: DatabaseSync, cwd: string) {
    this.db = db;
    const root = realpathSync(cwd);
    if (!statSync(root).isDirectory()) throw Error('Expected a workspace directory');
    this.workspace = sha256(JSON.stringify(['modkh.workspace.v1', root]));
    transaction(db, () => this.install());
    this.recover();
  }

  private install() {
    const db = this.db;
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
    `);
    // Serialize the schema check, both ALTERs and replacement of the old triggers.
    for (const table of ['modkh_queue', 'modkh_queue_events']) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='workspace'").get(table)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN workspace TEXT;
          DROP TRIGGER IF EXISTS modkh_queue_submitted;
          DROP TRIGGER IF EXISTS modkh_queue_changed`);
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS modkh_queue_ready
        ON modkh_queue(workspace,plan,priority DESC,created,id) WHERE phase='queued' AND stop=0;
      CREATE TRIGGER IF NOT EXISTS modkh_workspace_fixed BEFORE UPDATE OF workspace ON modkh_queue
      WHEN OLD.workspace IS NOT NULL AND NEW.workspace IS NOT OLD.workspace
      BEGIN SELECT RAISE(ABORT,'Workspace already bound'); END;
      CREATE TRIGGER IF NOT EXISTS modkh_queue_submitted AFTER INSERT ON modkh_queue
      BEGIN
        INSERT INTO modkh_queue_events(job,workspace,phase,step,checkpoint,owner,stop)
        VALUES(NEW.id,NEW.workspace,NEW.phase,NEW.step,NEW.step,NEW.owner,NEW.stop);
      END;
      CREATE TRIGGER IF NOT EXISTS modkh_queue_changed AFTER UPDATE OF phase,stop,workspace ON modkh_queue
      WHEN OLD.phase <> NEW.phase OR OLD.stop <> NEW.stop OR OLD.workspace IS NOT NEW.workspace
      BEGIN
        INSERT INTO modkh_queue_events(job,workspace,previous,phase,step,checkpoint,owner,stop,result)
        VALUES(NEW.id,NEW.workspace,OLD.phase,NEW.phase,OLD.step,NEW.step,NEW.owner,NEW.stop,
          -- Only finish and reconciliation publish receipts. An expired attempt has no receipt.
          CASE WHEN OLD.phase='running' AND NEW.phase<>'running' AND NEW.result<>''
                 OR OLD.phase IN ('unknown','reconciling') AND NEW.phase IN ('retryable','failed','completed','suspended')
               THEN NEW.result END);
      END`);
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
    return this.query<QueueEvent>(`SELECT seq,workspace,at,previous,phase,step,checkpoint,owner,stop,result
      FROM modkh_queue_events WHERE job=? ORDER BY seq`, id);
  }
  submit(id: string, plan: string, priority: number) {
    if (!/^[a-z0-9_-]{1,128}$/i.test(id) || !/^[0-9a-f]{64}$/.test(plan) ||
        !Number.isInteger(priority) || Math.abs(priority) > 1000) throw Error('Invalid submission');
    this.db.prepare(`INSERT INTO modkh_queue(id,workspace,plan,priority,phase,created)
      SELECT ?,?,?,?,'queued',unixepoch() WHERE EXISTS (SELECT 1 FROM modkh_dispatch WHERE stopped=0)
      ON CONFLICT(id) DO NOTHING`).run(id, this.workspace, plan, priority);
    const job = this.query<Job>('SELECT * FROM modkh_queue WHERE id=?', id)[0];
    if (!job || job.plan !== plan || job.workspace !== this.workspace) throw Error('Queue stopped or idempotency key reused for another plan or workspace');
    return job;
  }
  bindLegacy(id: string, plan: string) {
    const row = this.query<Job>(`UPDATE modkh_queue SET workspace=?
      WHERE id=? AND plan=? AND workspace IS NULL
      AND phase IN ('queued','suspended','retryable','unknown','reconciling')
      AND EXISTS (SELECT 1 FROM modkh_dispatch WHERE id=1 AND stopped=1)
      RETURNING *`, this.workspace, id, plan)[0];
    if (!row) throw Error('Expected a stopped dispatcher and matching unbound inactive job');
    return row;
  }
  claim(plan: string, id?: string) {
    transition('queued','running');
    return this.query<Job>(`UPDATE modkh_queue SET phase='running',result='',owner=?,expires=unixepoch()+30,
      generation=(SELECT generation FROM modkh_dispatch WHERE id=1)
      WHERE id=(SELECT id FROM modkh_queue WHERE phase='queued' AND plan=? AND workspace=? AND stop=0 AND (?=0 OR id=?)
        ORDER BY priority DESC,created,id LIMIT 1) AND phase='queued' AND stop=0
        AND EXISTS (SELECT 1 FROM modkh_dispatch WHERE stopped=0) RETURNING *`, randomUUID(), plan, this.workspace, Number(id !== undefined), id ?? '')[0];
  }
  renew(job: Job) {
    const row = this.query<Job>(`UPDATE modkh_queue SET expires=unixepoch()+30
      WHERE id=? AND workspace=? AND plan=? AND phase='running' AND owner=? AND expires>unixepoch() AND stop=0
      AND generation=(SELECT generation FROM modkh_dispatch WHERE stopped=0) RETURNING *`, job.id, this.workspace, job.plan, job.owner)[0];
    return !!row && Boolean(policy().decide('lease', Number(row.owner === job.owner), job.generation + 1, row.generation + 1, 0, 30));
  }
  finish(job: Job, next: 'suspended'|'completed'|'failed'|'unknown'|'cancelled', receipt: string) {
    transition('running', next);
    const success = next === 'completed' || next === 'suspended';
    const row = this.query<Job>(`UPDATE modkh_queue SET phase=?,step=step+?,result=?,expires=0
      WHERE id=? AND workspace=? AND plan=? AND owner=? AND phase='running' AND expires>unixepoch()
      AND (?=0 OR (stop=0 AND generation=(SELECT generation FROM modkh_dispatch WHERE stopped=0))) RETURNING *`,
      next, Number(success), receipt, job.id, this.workspace, job.plan, job.owner, Number(success))[0];
    if (!row) throw Error('Worker lease or stop state changed. Reconcile before retrying.');
    return row;
  }
  resume(id: string) {
    transition('suspended','queued');
    transition('retryable','queued');
    const job = this.query<Job>(`UPDATE modkh_queue SET phase='queued',owner='',stop=0
      WHERE id=? AND workspace=? AND phase IN ('suspended','retryable') AND EXISTS (SELECT 1 FROM modkh_dispatch WHERE stopped=0)
      RETURNING *`, id, this.workspace)[0];
    if (!job) throw Error('Not resumable');
    return job;
  }
  reconcile(id: string, plan: string, key: string, outcome: string, stepCount: number) {
    if (outcome !== 'completed' && outcome !== 'failed' && outcome !== 'no-effect') throw Error('Expected observed outcome');
    const job = this.query<Job>(`SELECT * FROM modkh_queue WHERE id=? AND workspace=? AND plan=?
      AND id || '/' || step || '/' || owner=? AND phase IN ('unknown','reconciling')`, id, this.workspace, plan, key)[0];
    if (!job) throw Error('Reconciliation key mismatch');
    const successPhase = completedStepPhase(job.step, stepCount);
    const next = outcome === 'no-effect' ? 'retryable' : outcome === 'completed' ? successPhase : 'failed';
    // Check both lifecycle edges before publishing the outcome. Older rows may already be reconciling.
    if (job.phase === 'unknown') transition('unknown','reconciling');
    transition('reconciling', next);
    // Reconciliation is tied to the matched attempt, and only no-effect can authorize retrying it.
    if (outcome === 'no-effect' && !policy().decide('recovery', phases.indexOf('reconciling'), 1, 1, 1)) throw Error('Unsafe retry');
    const changed = this.query<Job>(`UPDATE modkh_queue SET phase=?,step=step+?,result=?,expires=0
      WHERE id=? AND workspace=? AND plan=? AND phase=? AND step=? AND owner=? RETURNING *`,
      next, Number(outcome === 'completed'), 'operator:' + outcome, id, this.workspace, plan, job.phase, job.step, job.owner)[0];
    if (!changed) throw Error('Concurrent reconciliation');
    return changed;
  }
  cancel(id: string) {
    transition('queued','cancelled');
    return this.query<Job>(`UPDATE modkh_queue SET stop=1,phase=CASE WHEN phase='queued' THEN 'cancelled' ELSE phase END
      WHERE id=? AND workspace=? AND phase IN ('queued','running') RETURNING *`, id, this.workspace);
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

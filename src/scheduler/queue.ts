import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { phases, policy, type Phase } from '../policy/engine.ts';

export interface Job {
  id: string; plan: string; phase: Phase; priority: number; step: number; owner: string;
  generation: number; expires: number; result: string; stop: number;
}
type Param = number | string;
export type Query = <T>(sql: string, ...params: Param[]) => T[];

export function sqlite(db: DatabaseSync): Query {
  return <T>(sql: string, ...params: Param[]) =>
    db.prepare(sql.replaceAll('@now', "CAST(strftime('%s','now') AS INTEGER)")).all(...params) as T[];
}

/** Use libpq service configuration for authentication. No shell or raw parameter interpolation. */
export function postgres(service: string): Query {
  if (!/^[a-zA-Z0-9_-]+$/.test(service)) throw Error('Invalid PostgreSQL service name');
  return <T>(sql: string, ...params: Param[]) => {
    let i = 0;
    const variables: string[] = [];
    const query = sql.replaceAll('@now', 'floor(extract(epoch from clock_timestamp()))::bigint').replaceAll('?', () => {
      const key = 'p' + i;
      variables.push('-v', key + '=' + String(params[i++]));
      return ":'" + key + "'";
    });
    if (i !== params.length) throw Error('Parameter count mismatch');
    const returns = query.includes('RETURNING') || query.startsWith('SELECT');
    const input = returns ? 'WITH rows AS (' + query + ') SELECT row_to_json(rows) FROM rows;' : query + ';';
    const result = spawnSync('psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', ...variables, 'service=' + service],
      { input, encoding: 'utf8', timeout: 4000, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' });
    if (result.error || result.status !== 0) throw Error('PostgreSQL queue unavailable or result unconfirmed');
    return result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as T);
  };
}

function transition(before: Phase, after: Phase) {
  if (!policy().decide('lifecycle', phases.indexOf(before), phases.indexOf(after))) throw Error('Forbidden job transition');
}

/** The database carries only plan digests. A worker must independently supply the exact approved plan. */
export class RunQueue {
  private query: Query;
  constructor(query: Query) {
    this.query = query;
    query(`CREATE TABLE IF NOT EXISTS modkh_dispatch (
      id INTEGER PRIMARY KEY, stopped INTEGER NOT NULL, generation INTEGER NOT NULL)`);
    query('INSERT INTO modkh_dispatch VALUES (1,0,0) ON CONFLICT(id) DO NOTHING');
    query(`CREATE TABLE IF NOT EXISTS modkh_queue (
      id TEXT PRIMARY KEY, plan TEXT NOT NULL, priority INTEGER NOT NULL, phase TEXT NOT NULL,
      step INTEGER NOT NULL DEFAULT 0, owner TEXT NOT NULL DEFAULT '', generation INTEGER NOT NULL DEFAULT 0,
      expires BIGINT NOT NULL DEFAULT 0, created BIGINT NOT NULL, result TEXT NOT NULL DEFAULT '', stop INTEGER NOT NULL DEFAULT 0)`);
    this.recover();
  }
  recover() {
    transition('running','unknown');
    return this.query<Job>("UPDATE modkh_queue SET phase='unknown' WHERE phase='running' AND expires<=@now RETURNING *");
  }
  list() { return this.query<Job>('SELECT * FROM modkh_queue ORDER BY created DESC,id LIMIT 1000'); }
  submit(id: string, plan: string, priority: number) {
    if (!/^[a-z0-9_-]{1,128}$/i.test(id) || !/^[0-9a-f]{64}$/.test(plan) ||
        !Number.isInteger(priority) || Math.abs(priority) > 1000) throw Error('Invalid submission');
    this.query(`INSERT INTO modkh_queue(id,plan,priority,phase,created)
      SELECT ?,?,?,'queued',@now WHERE EXISTS (SELECT 1 FROM modkh_dispatch WHERE stopped=0)
      ON CONFLICT(id) DO NOTHING`, id, plan, priority);
    const job = this.query<Job>('SELECT * FROM modkh_queue WHERE id=?', id)[0];
    if (!job || job.plan !== plan) throw Error('Queue stopped or idempotency key reused for another plan');
    return job;
  }
  claim(plan: string) {
    transition('queued','running');
    return this.query<Job>(`UPDATE modkh_queue SET phase='running',owner=?,expires=@now+30,
      generation=(SELECT generation FROM modkh_dispatch WHERE id=1)
      WHERE id=(SELECT id FROM modkh_queue WHERE phase='queued' AND plan=? AND stop=0
        ORDER BY priority DESC,created,id LIMIT 1) AND phase='queued' AND stop=0
        AND EXISTS (SELECT 1 FROM modkh_dispatch WHERE stopped=0) RETURNING *`, randomUUID(), plan)[0];
  }
  renew(job: Job) {
    const row = this.query<Job>(`UPDATE modkh_queue SET expires=@now+30
      WHERE id=? AND phase='running' AND owner=? AND expires>@now AND stop=0
      AND generation=(SELECT generation FROM modkh_dispatch WHERE stopped=0) RETURNING *`, job.id, job.owner)[0];
    return !!row && Boolean(policy().decide('lease', Number(row.owner === job.owner), job.generation + 1, row.generation + 1, 0, 30));
  }
  finish(job: Job, next: 'suspended'|'completed'|'failed'|'unknown'|'cancelled', receipt: string) {
    transition('running', next);
    const success = next === 'completed' || next === 'suspended';
    const row = this.query<Job>(`UPDATE modkh_queue SET phase=?,step=step+?,result=?,expires=0
      WHERE id=? AND owner=? AND phase='running' AND expires>@now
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
  reconcile(id: string, plan: string, key: string, result: string) {
    transition('unknown','reconciling');
    const job = this.query<Job>(`UPDATE modkh_queue SET phase='reconciling' WHERE id=? AND plan=?
      AND id || '/' || step || '/' || owner=? AND phase IN ('unknown','reconciling') RETURNING *`, id, plan, key)[0];
    if (!job) throw Error('Reconciliation key mismatch');
    const next = result === 'no-effect' ? 'retryable' : result;
    if (next !== 'completed' && next !== 'failed' && next !== 'retryable') throw Error('Expected observed outcome');
    if (next === 'retryable' && !policy().decide('recovery', phases.indexOf(job.phase), Number(job.phase === 'reconciling'),
      Number(result === 'no-effect'), Number(key === job.id + '/' + job.step + '/' + job.owner))) throw Error('Unsafe retry');
    transition('reconciling', next);
    const changed = this.query<Job>("UPDATE modkh_queue SET phase=?,result=? WHERE id=? AND phase='reconciling' AND owner=? RETURNING *",
      next, 'operator:' + result, id, job.owner)[0];
    if (!changed) throw Error('Concurrent reconciliation');
    return changed;
  }
  cancel(id: string) {
    transition('queued','cancelled');
    return this.query<Job>(`UPDATE modkh_queue SET stop=1,phase=CASE WHEN phase='queued' THEN 'cancelled' ELSE phase END
      WHERE id=? AND phase IN ('queued','running') RETURNING *`, id);
  }
  halt() {
    this.query('UPDATE modkh_dispatch SET stopped=1,generation=generation+1 WHERE id=1 AND stopped=0');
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
    this.query('UPDATE modkh_dispatch SET stopped=0 WHERE id=1');
    return this.status();
  }
}

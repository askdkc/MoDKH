import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { configDir } from '../cli/config.ts';
import { ToolError } from '../agent/types.ts';
import { policy } from './engine.ts';

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = action();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const stops = ['running', 'stop-requested', 'revoking', 'draining', 'stopped'];
export class Control {
  readonly db: DatabaseSync;
  constructor(home = configDir()) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = join(home, 'control.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS control(id INTEGER PRIMARY KEY CHECK(id=1), phase INTEGER, epoch INTEGER);
      INSERT OR IGNORE INTO control VALUES (1,0,0);
      CREATE TABLE IF NOT EXISTS revoked(agent TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY, session TEXT, pid INTEGER, heartbeat INTEGER);
      CREATE TABLE IF NOT EXISTS leases(token INTEGER PRIMARY KEY AUTOINCREMENT, root TEXT, owner TEXT,
        session TEXT, resources TEXT, pid INTEGER, acquired INTEGER, heartbeat INTEGER, expires INTEGER);
      CREATE INDEX IF NOT EXISTS workspace_leases ON leases(root);`);
  }
  state() {
    const {phase, epoch} = this.db.prepare('SELECT phase,epoch FROM control WHERE id=1').get()!;
    return { phase: Number(phase), epoch: Number(epoch) };
  }
  assertRunning(epoch?: number, ...agents: string[]) {
    const state = this.state();
    if (state.phase !== 0 || (epoch !== undefined && epoch !== state.epoch) ||
      agents.some(id => this.db.prepare('SELECT 1 FROM revoked WHERE agent=?').get(id))) {
      throw new ToolError('DENIED', '停止要求または権限の失効を検出しました');
    }
  }
  revoke(agent: string) { this.db.prepare('INSERT OR IGNORE INTO revoked VALUES (?)').run(agent); }
  register(session: string) {
    const worker = randomUUID();
    return transaction(this.db, () => {
      this.assertRunning(undefined, session);
      this.db.prepare('INSERT INTO workers VALUES (?,?,?,?)').run(worker, session, process.pid, Date.now());
      return { worker, epoch: this.state().epoch };
    });
  }
  heartbeat(worker: string) {
    if (!this.db.prepare('UPDATE workers SET heartbeat=? WHERE id=?').run(Date.now(), worker).changes) {
      throw new ToolError('DENIED', 'Worker registration lost');
    }
  }
  acknowledge(worker: string) {
    const row = this.db.prepare('SELECT pid FROM workers WHERE id=?').get(worker);
    if (!row) throw Error('Unknown worker');
    try { process.kill(Number(row.pid), 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return this.settle(worker);
      throw error;
    }
    throw Error('Worker process still alive');
  }
  settle(worker: string) {
    this.db.prepare('DELETE FROM workers WHERE id=?').run(worker);
    return this.command('status');
  }
  command(action: string) {
    return transaction(this.db, () => {
      const workers = this.db.prepare('SELECT * FROM workers').all();
      let {phase} = this.state();
      const move = (next: number) => {
        if (!policy().decide('emergency-stop', phase, next, workers.length, Number(action === 'resume'))) {
          throw Error('未確認のワーカー、または不正な停止状態です');
        }
        this.db.prepare('UPDATE control SET phase=?,epoch=epoch+?').run(next, Number(next === 1));
        phase = next;
      };
      if (action === 'stop' && phase === 0) { move(1); move(2); move(3); }
      if (phase === 3 && workers.length === 0) move(4);
      if (action === 'resume') move(0);
      return { status: stops[phase], epoch: this.state().epoch, workers };
    });
  }
}

const ttl = 30000;
export class WriterLease {
  private control: Control;
  private token: number;
  private owner: string;
  private timer: NodeJS.Timeout;
  private lost = false;
  private references = 1;
  constructor(root: string, session: string, owner: string, paths: string[] | null) {
    this.owner = owner;
    const workspace = realpathSync(root);
    const resources = paths?.map(p => p.normalize('NFC').toLowerCase()) ?? null;
    this.control = new Control();
    const db = this.control.db;
    try {
      this.token = transaction(db, () => {
        this.control.assertRunning(undefined, session, owner);
        const now = Date.now();
        for (const row of db.prepare('SELECT * FROM leases WHERE root=?').all(workspace)) {
          if (Number(row.expires) <= now) {
            // A paused but live writer might still have a command in flight.
            try { process.kill(Number(row.pid), 0); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
                db.prepare('DELETE FROM leases WHERE token=?').run(row.token);
                continue;
              }
            }
          }
          const held = JSON.parse(String(row.resources)) as string[] | null;
          if (!resources || !held || resources.some(p => held.includes(p))) {
            throw new ToolError('BUSY', '別の担当がこの作業対象を編集中です');
          }
        }
        return Number(db.prepare('INSERT INTO leases(root,owner,session,resources,pid,acquired,heartbeat,expires) VALUES(?,?,?,?,?,?,?,?)')
          .run(workspace, owner, session, JSON.stringify(resources), process.pid, now, now, now + ttl).lastInsertRowid);
      });
    } catch (error) { db.close(); throw error; }
    this.timer = setInterval(() => {
      try {
        const now = Date.now();
        if (!db.prepare('UPDATE leases SET heartbeat=?,expires=? WHERE token=? AND owner=? AND expires>?')
          .run(now, now + ttl, this.token, owner, now).changes) this.lost = true;
      } catch { this.lost = true; }
    }, ttl / 3).unref();
  }
  publish<T>(write: () => T): T {
    const db = this.control.db;
    return transaction(db, () => {
      const row = db.prepare('SELECT * FROM leases WHERE token=?').get(this.token);
      if (this.lost || !row || !policy().decide('lease', Number(row.owner === this.owner), this.token,
          Number(row.token), Date.now(), Number(row.expires))) throw new ToolError('DENIED', 'Writer lease lost');
      this.control.assertRunning(undefined, String(row.session), this.owner);
      return write();
    });
  }
  retainUntil(result: Promise<unknown>) {
    ++this.references;
    void result.then(() => this.release(), () => this.release()).catch(() => { this.lost = true; });
  }
  release() {
    if (--this.references !== 0) return;
    clearInterval(this.timer);
    const db = this.control.db;
    try { db.prepare('DELETE FROM leases WHERE token=? AND owner=?').run(this.token, this.owner); }
    finally { this.lost = true; db.close(); }
  }
}

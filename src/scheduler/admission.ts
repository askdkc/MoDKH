import { availableParallelism, freemem, loadavg } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { ToolError, type Model, type ModelRequest, type TokenUsage } from '../agent/types.ts';
import { transaction } from '../policy/control.ts';
import { policy } from '../policy/engine.ts';
import type { Profile } from '../policy/protocol.ts';

interface Pending { priority: number; start(): void }
export class Admission {
  private pending: Pending[] = [];
  private busy = 0;
  private cooldown = 0;
  private latency = 0;
  private timer?: NodeJS.Timeout;
  limit = 2;
  get counts() { return { computing: this.busy, waiting: this.pending.length }; }
  capacity() {
    const memory = Math.floor(freemem() / (256 * 1024 * 1024));
    const cpu = Math.max(1, availableParallelism() - Math.floor(loadavg()[0]));
    const provider = this.cooldown > Date.now() ? 0 : this.latency > 15000 ? Math.max(1, Math.floor(this.limit / 2)) : this.limit;
    return policy().decide('scheduler', this.limit, memory, provider, cpu);
  }
  private drain() {
    clearTimeout(this.timer);
    if (!this.pending.length) return;
    const limit = this.capacity();
    while (this.pending.length && this.busy < limit) this.pending.shift()!.start();
    if (this.pending.length) this.timer = setTimeout(() => this.drain(), 500);
  }
  acquire(priority: number, signal: AbortSignal) {
    return new Promise<(limited: boolean) => void>((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => {
        this.pending = this.pending.filter(p => p !== entry);
        reject(signal.reason);
      };
      const entry = { priority, start: () => {
        signal.removeEventListener('abort', abort);
        ++this.busy;
        const start = Date.now();
        resolve(limited => {
          if (limited) this.cooldown = Date.now() + 5000;
          this.latency = this.latency * 0.75 + (Date.now() - start) * 0.25;
          --this.busy;
          this.drain();
        });
      } };
      this.pending.push(entry);
      this.pending.sort((a,b) => b.priority - a.priority);
      signal.addEventListener('abort', abort, { once: true });
      this.drain();
    });
  }
}

export class Budget {
  private db: DatabaseSync;
  private session: string;
  private profile: Profile;
  constructor(db: DatabaseSync, session: string, profile: Profile) {
    this.db = db;
    this.session = session;
    this.profile = profile;
    db.exec('CREATE TABLE IF NOT EXISTS spending(session TEXT PRIMARY KEY, tokens INTEGER, micros INTEGER)');
    db.prepare('INSERT OR IGNORE INTO spending VALUES(?,0,0)').run(session);
  }
  remaining() {
    const spent = this.db.prepare('SELECT * FROM spending WHERE session=?').get(this.session)!;
    const p = this.profile;
    const tokens = p.tokens - Number(spent.tokens);
    const micros = p.costMicros - Number(spent.micros);
    if (!policy().decide('budget', tokens, micros, p.expires - Date.now())) return 0;
    return Math.min(tokens, Math.floor(micros / p.microsPerToken));
  }
  private charge(count: number) {
    this.db.prepare('UPDATE spending SET tokens=tokens+?,micros=micros+? WHERE session=?')
      .run(count, count * this.profile.microsPerToken, this.session);
  }
  reserve(req: ModelRequest) {
    return transaction(this.db, () => {
      const input = Buffer.byteLength(JSON.stringify(req)) + 256;
      const output = Math.min(req.maxOutputTokens ?? 4096, this.remaining() - input);
      if (!Number.isSafeInteger(output) || output <= 0) throw new ToolError('DENIED', 'モデル実行予算が不足しています');
      const reserved = input + output;
      this.charge(reserved);
      let settled = false;
      return { output, settle: (usage?: TokenUsage) => {
        if (settled) return;
        settled = true;
        if (!usage || usage.input === undefined || usage.output === undefined) return;
        const total = usage.input + usage.output;
        if (Number.isSafeInteger(total) && total >= 0) this.charge(total - reserved);
      } };
    });
  }
}

export function schedule(model: Model, admission: Admission, budget: Budget, priority: number, check: () => void): Model {
  return {
    id: model.id,
    get toolImagesUnsupported() { return model.toolImagesUnsupported; },
    async *stream(req, signal) {
      check();
      const release = await admission.acquire(priority, signal);
      let limited = false, usage: TokenUsage | undefined;
      let reservation: ReturnType<Budget['reserve']> | undefined;
      try {
        signal.throwIfAborted();
        check();
        reservation = budget.reserve(req);
        for await (const event of model.stream({ ...req, maxOutputTokens: reservation.output }, signal)) {
          if (event.type === 'usage') usage = event;
          if (event.type === 'finish' && event.retryStatus === 429) limited = true;
          yield event;
        }
      } finally {
        release(limited);
        reservation?.settle(usage);
      }
    },
  };
}

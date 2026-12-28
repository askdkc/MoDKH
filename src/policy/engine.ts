import { macDirectory } from '../mac.ts';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { sha256 } from '../lisp/runtime.ts';
import { ToolError } from '../agent/types.ts';

export const phases = ['queued', 'running', 'waiting', 'suspended', 'completed', 'failed', 'cancelled', 'unknown', 'reconciling', 'retryable'] as const;
export type Phase = typeof phases[number];
const edges = [[1,6], [2,3,4,5,6,7], [1,3,6,7], [0,6], [], [], [], [8], [3,4,5,9], [0,6]];
const bit = (n: number) => n === 0 || n === 1;

// Portable host predicates also serve as an independent check of the integer ABI.
const rules = {
  authorization: (grant: number, deny: number, budget: number, running: number, audit: number, approval: number) =>
    grant === 1 && deny === 0 && budget === 1 && running === 1 && audit === 1 && bit(approval) ? 2 - approval : 0,
  capability: (known: number, resource: number, action: number, denied: number) =>
    known === 1 && resource === 1 && action === 1 && denied === 0,
  delegation: (parent: number, child: number, revoked: number, now: number, expires: number, epoch: number, issued: number) =>
    parent === 1 && child === 1 && revoked === 0 && now >= 0 && now < expires && epoch >= 0 && epoch === issued,
  budget: (tokens: number, cost: number, time: number) => tokens > 0 && cost > 0 && time > 0,
  scheduler: (requested: number, memory: number, provider: number, cpu: number) =>
    Math.max(0, Math.min(requested, memory, provider, cpu)),
  lease: (owner: number, presented: number, current: number, now: number, expires: number) =>
    owner === 1 && current > 0 && presented === current && now >= 0 && now < expires,
  lifecycle: (prior: number, next: number) => edges[prior]?.includes(next) ?? false,
  recovery: (state: number, reconciled: number, safe: number, key: number) => state === 8 && reconciled === 1 && safe === 1 && key === 1,
  'audit-policy': (required: number, effect: number, confirmed: number) =>
    bit(required) && bit(effect) && bit(confirmed) && (!required || !effect || confirmed === 1),
  'memory-policy': (approved: number, intact: number, active: number, now: number, expires: number) =>
    approved === 1 && intact === 1 && active === 1 && now >= 0 && now < expires,
  'information-flow': (a: number, b: number) => a >= 0 && b >= 0 && a <= 3 && b <= 3 ? Math.min(a, b) : 0,
  acceptance: (exited: number, code: number, settled: number, intact: number, isolated: number, required: number) =>
    exited === 1 && code === 0 && settled === 1 && intact === 1 && bit(isolated) && bit(required) && (!required || isolated === 1),
  'emergency-stop': (before: number, next: number, pending: number, explicit: number) =>
    pending >= 0 && bit(explicit) && ((before >= 0 && before < 3 && next === before + 1) ||
      (before === 3 && next === 4 && pending === 0) || (before === 4 && next === 0 && explicit === 1)),
};
type Name = keyof typeof rules;

export class PolicyEngine {
  private directory?: string;
  private hashes = new Map<Name, string>();
  constructor(directory?: string) {
    if (directory === undefined) return;
    if (!isAbsolute(directory)) throw Error('MODKH_POLICY_DIR must be absolute');
    this.directory = realpathSync(directory);
    const manifest = JSON.parse(readFileSync(join(this.directory, 'manifest.json'), 'utf8'));
    for (const name of Object.keys(rules) as Name[]) {
      if (!/^[a-f0-9]{64}$/.test(manifest[name])) throw Error('Incomplete policy installation: ' + name);
      this.hashes.set(name, manifest[name]);
    }
  }
  decide<K extends Name>(name: K, ...values: Parameters<typeof rules[K]>): number {
    const check: (...v: number[]) => number | boolean = rules[name];
    if (!Object.hasOwn(rules, name) || values.length !== check.length || !values.every(Number.isSafeInteger)) return 0;
    const expected = Number(check(...values));
    if (!this.directory) return expected;
    const file = join(this.directory, name);
    if (sha256(readFileSync(file)) !== this.hashes.get(name)) throw new ToolError('DENIED', 'Changed policy: ' + name);
    const child = spawnSync(file, values.map(String), {
      cwd: this.directory, env: {}, timeout: 1500, maxBuffer: 128, encoding: 'utf8', killSignal: 'SIGKILL',
    });
    if (child.status !== 0 || child.error || child.stderr || child.stdout !== expected + '\n') {
      throw new ToolError('DENIED', 'Policy execution failed or disagreed: ' + name);
    }
    return expected;
  }
}

let engine: PolicyEngine | undefined;
export function policy(): PolicyEngine {
  return engine ??= new PolicyEngine(process.env.MODKH_POLICY_DIR ?? macDirectory);
}

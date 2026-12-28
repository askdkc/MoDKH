import { readFileSync, realpathSync } from 'node:fs';
import { sha256 } from '../lisp/runtime.ts';
import { Enforcement } from '../policy/enforcement.ts';
import { Control } from '../policy/control.ts';
import { operation, treeReadable } from '../policy/protocol.ts';
import { ToolRegistry } from '../tools/registry.ts';
import { runCommandTool } from '../tools/run.ts';
import { agentStep, runAgentStep, type AgentStep } from './agent-step.ts';
import { completedStepPhase, RunQueue } from './queue.ts';

export async function queueCommand(args: Record<string, string | undefined>) {
  const unknown = Object.keys(args).find(key => !['@positional', 'cwd', 'plan', 'id', 'priority', 'key', 'outcome'].includes(key));
  if (unknown) throw Error('Unknown queue option: --' + unknown);
  const local = new Control();
  let worker: Enforcement | undefined;
  let settled = true;
  try {
    const action = args['@positional'];
    if (['submit','work','resume','restart'].includes(action ?? '')) local.assertRunning();
    const plan = ['submit','work','reconcile','bind'].includes(action ?? '') ? readFileSync(args.plan ?? '', 'utf8') : '';
    const root = realpathSync(args.cwd ?? '.');
    const digest = sha256(plan);
    if (action === 'work') {
      worker = new Enforcement(root, 'worker-' + digest);
      if (!worker.profile || !worker.allows({ action: 'database.read', resource: 'local' }) ||
          !worker.allows({ action: 'database.write', resource: 'local' })) throw Error('Queue access denied');
    }
    const queue = new RunQueue(local.db, root);
    const id = args.id ?? '';
    switch (action) {
      case 'history': return { id, events: queue.history(id) };
      case 'status': return { ...queue.status(), jobs: queue.list() };
      case 'stop': return queue.halt();
      case 'restart': return queue.restart();
      case 'cancel': return queue.cancel(id);
      case 'resume': return queue.resume(id);
    }
    const steps = JSON.parse(plan);
    if (!Array.isArray(steps) || !steps.length || steps.length > 1000 ||
        !steps.every(command => agentStep(command) || (typeof command === 'string' && command.trim() && command.length <= 32768))) throw Error('Invalid command plan');
    if (action === 'bind') {
      if (!args.cwd) throw Error('Legacy binding requires explicit --cwd');
      return queue.bindLegacy(id, digest);
    }
    if (action === 'reconcile') return queue.reconcile(id, digest, args.key ?? '', args.outcome ?? '', steps.length);
    if (action === 'submit') return queue.submit(id, digest, Number(args.priority ?? 0));
    if (action !== 'work') throw Error('Invalid queue command');
    const host = worker;
    if (!host?.profile) throw Error('Workers require a policy');
    const calls = steps.map((step: string | AgentStep, index) => typeof step === 'string'
      ? { id: digest + '/' + index, name: 'run_command', args: { command:step, shell:'sh' } } : step);
    for (const call of calls) {
      if ('model' in call ? !host.allows({action:'agent.spawn',resource:'worker'}) :
          !treeReadable(host.profile) || !host.allows(operation(call, root))) throw Error('Plan exceeds worker grant');
    }
    const job = queue.claim(digest, args.id);
    if (!job) return { status: 'idle' };
    settled = false;
    const stop = new AbortController();
    const check = () => {
      try { if (!queue.renew(job)) stop.abort(); } catch { stop.abort(); }
    };
    const timer = setInterval(check, 1000);
    try {
      const complete = completedStepPhase(job.step, calls.length);
      const call = calls[job.step];
      check();
      const signal = AbortSignal.any([stop.signal, host.signal]);
      signal.throwIfAborted();
      if ('model' in call) {
        const agent = await runAgentStep(host, job, root, call, signal);
        const phase = agent.unknown ? 'unknown' : agent.ok ? complete : 'failed';
        const saved = queue.finish(job, phase, agent.receipt);
        settled = phase !== 'unknown';
        return saved;
      }
      call.id = job.id + '/' + job.step + '/' + job.owner;
      const registry = new ToolRegistry([runCommandTool], undefined, host);
      // Only the worker's independently selected plan and exact host grant can approve a step.
      let exit: number | null = null;
      const result = await registry.executeOne(call, { root, signal, commandExit: code => { exit = code; }, approval: {
        confirmOnce: async () => { check(); return !signal.aborted; }, approve: async () => !signal.aborted,
      } });
      const phase = result.status === 'unknown' ? 'unknown' : signal.aborted ? 'cancelled'
        : result.status !== 'ok' || exit !== 0 ? 'failed'
        : complete;
      const saved = queue.finish(job, phase, sha256(result.output));
      settled = phase !== 'unknown';
      return saved;
    } finally { clearInterval(timer); }
  } finally { worker?.close(settled); local.db.close(); }
}

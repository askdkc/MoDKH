import { ToolError, type Model, type Tool, type ToolCall, type ToolContext } from '../agent/types.ts';
import { traceId, type Principal } from '../identity/broker.ts';
import { Admission, Budget, schedule } from '../scheduler/admission.ts';
import { Control } from './control.ts';
import { policy } from './engine.ts';
import { auditSpan } from './audit.ts';
import { sha256 } from '../lisp/runtime.ts';
import { loadProfile, treeReadable, operation, operationDigest, permission, type Profile, type Operation } from './protocol.ts';

function deny(reason: string): never { throw new ToolError('DENIED', reason); }

export class Enforcement {
  readonly control: Control;
  readonly admission = new Admission();
  readonly profile?: Profile;
  readonly budget?: Budget;
  readonly actor: Principal;
  private worker: string;
  private timer: NodeJS.Timeout;
  private cancellation = new AbortController();
  private children = new Map<string, AbortController>();
  private denials = 0;
  private starts = 0;
  // Host observations may be combined, but free text is always untrusted.
  private trust = 3;
  private spans = new Map<string, string>();
  get signal(): AbortSignal { return this.cancellation.signal; }
  constructor(root: string, session: string) {
    this.control = new Control();
    try {
      this.profile = loadProfile(root);
      policy();
      if (this.profile && this.profile.expires <= Date.now()) deny('制御規則の有効期限が切れています');
    } catch (error) { this.control.db.close(); throw error; }
    if (this.profile) this.budget = new Budget(this.control.db, session, this.profile);
    let registration;
    try { registration = this.control.register(session); }
    catch (error) { this.control.db.close(); throw error; }
    const { worker, epoch } = registration;
    this.actor = { session, agent: session, epoch, traceId: traceId() };
    this.worker = worker;
    let ticks = 0;
    this.timer = setInterval(() => {
      try {
        this.check();
        if (++ticks % 20 === 0) this.control.heartbeat(worker);
        for (const [agent, controller] of this.children) {
          try { this.control.assertRunning(epoch, agent); } catch { controller.abort(); }
        }
      } catch { this.cancellation.abort(); }
    }, 250).unref();
  }
  close(settled: boolean) {
    clearInterval(this.timer);
    try { if (settled) this.control.settle(this.worker); }
    finally { this.control.db.close(); }
  }
  check(actor = this.actor) {
    this.control.assertRunning(actor.epoch, actor.session, actor.agent);
    if (this.signal.aborted || (this.profile && Date.now() >= this.profile.expires)) deny('権限期限切れまたは停止中');
  }
  child(agent: string, role: string, call: string, controller: AbortController) {
    this.check();
    if (this.profile && ++this.starts > this.profile.maxChildren) deny('子の起動予算を超えました');
    this.children.set(agent, controller);
    return { ...this.actor, agent, role, parentSpan: this.spans.get(call) };
  }
  finishChild(agent: string) { this.children.delete(agent); }
  model(model: Model, actor = this.actor) {
    if (!this.budget) return model;
    if (model.id.startsWith('hermes/')) deny('Remote tool execution is unavailable in protected mode');
    return schedule(model, this.admission, this.budget, actor.role ? 1 : 2, () => this.check(actor));
  }
  allows(op: Operation, actor = this.actor) {
    this.check(actor);
    if (!this.profile) return true;
    const p = permission(this.profile, op, actor.role);
    return !p.ask && !p.denied && Boolean(p.parent && p.child);
  }
  async effect<T>(actor: Principal, name: string, input: unknown, perform: () => Promise<T>): Promise<T> {
    this.check(actor);
    if (!this.profile) return perform();
    const span = auditSpan(this.profile, actor, name, sha256(JSON.stringify(input)));
    const start = await span.record('start');
    if (!policy().decide('audit-policy', Number(!!this.profile.auditSocket), 1, Number(start))) deny('監査を開始できません');
    let outcome = 'unknown';
    try {
      this.check(actor);
      const result = await perform();
      outcome = 'returned';
      return result;
    } finally {
      const finish = await span.record('finish', outcome);
      if (this.profile.auditSocket && !finish) {
        this.cancellation.abort();
        throw new ToolError('RESULT_UNKNOWN', '監査の完了を確認できません。自動再実行は禁止です');
      }
    }
  }
  provenance(actor: Principal, source: string, output: string) {
    const label = ['read_file','list_files','search_files'].includes(source) ? 1 : 0;
    this.trust = policy().decide('information-flow', this.trust, label);
    return { session: actor.session, agent: actor.agent, traceId: actor.traceId, source, trust: this.trust, digest: sha256(output) };
  }
  async run(actor: Principal, tool: Tool, call: ToolCall, ctx: ToolContext) {
    this.check(actor);
    if (!this.profile) return tool.execute(call.args, { ...ctx, recheck: () => this.check(actor) });
    const profile = this.profile;
    const args = structuredClone(call.args);
    const op = operation({ ...call, args }, ctx.root);
    const digest = operationDigest(call, actor.agent, op);
    const span = auditSpan(profile, actor, call.name, digest);
    const effect = !tool.readOnly || op.action === 'network.connect';
    const grant = permission(profile, op, actor.role);
    const delegated = policy().decide('delegation', grant.parent, grant.child, 0, Date.now(), profile.expires,
      this.control.state().epoch, actor.epoch);
    const inferred = policy().decide('information-flow', this.trust, 0);
    const ask = grant.ask || (effect && inferred < 2) || this.denials >= 3;
    const decide = (approved: boolean, audited: boolean) => policy().decide('authorization', delegated,
      Number(grant.denied), Number(this.budget!.remaining() > 0), Number(this.control.state().phase === 0),
      policy().decide('audit-policy', Number(Boolean(profile.auditSocket)), Number(effect), Number(audited)), Number(approved));
    const recheck = () => {
      this.check(actor);
      if (ctx.signal?.aborted || digest !== operationDigest(call, actor.agent, operation(call, ctx.root))) deny('承認対象が変わりました');
    };
    const confirmed = await span.record('start');
    let outcome = 'denied';
    this.spans.set(call.id, span.id);
    try {
      if ((op.action === 'process.exec' || call.name === 'search_files') && !treeReadable(profile, actor.role)) {
        deny('この操作には作業ツリー全体の読み取り許可が必要です');
      }
      const decision = decide(!ask, confirmed);
      if (decision === 0) { this.denials++; deny('権限、監査、または実行予算の条件を満たしません'); }
      if (decision === 2) {
        const accepted = await ctx.approval.confirmOnce?.({ kind: 'command', title: op.action + ' / ' + actor.agent,
          detail: JSON.stringify({ tool: call.name, args, digest }, null, 2), signal: ctx.signal });
        if (!accepted) { this.denials++; deny('操作の個別承認がありません'); }
        this.denials = 0;
      }
      recheck();
      if (decide(true, confirmed) !== 1) deny('承認が失効しました');
      outcome = 'unknown';
      const result = await tool.execute(args, { ...ctx, recheck, jobs: undefined, analyze: undefined,
        allowOrigin: origin => { if (origin !== op.resource) deny('転送先は承認対象外です'); } });
      outcome = typeof result === 'string' ? 'ok' : result.status;
      return result;
    } finally {
      this.spans.delete(call.id);
      const committed = await span.record('finish', outcome);
      if (profile.auditSocket && effect && outcome !== 'denied' && !committed) {
        this.cancellation.abort();
        throw new ToolError('RESULT_UNKNOWN', '監査結果を確定できません。再実行せず照合してください');
      }
    }
  }
}

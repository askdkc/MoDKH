import { runAgentLoop } from '../agent/loop.ts';
import { brokeredModel } from '../identity/broker.ts';
import { sha256 } from '../lisp/runtime.ts';
import { buildModelFromRef } from '../model/connection.ts';
import { modelBaseUrl, parseModelRef } from '../model/factory.ts';
import type { Enforcement } from '../policy/enforcement.ts';
import { SessionStore } from '../session/store.ts';
import { listFilesTool, readFileTool } from '../tools/files.ts';
import { ToolRegistry } from '../tools/registry.ts';
import type { Job } from './queue.ts';

export interface AgentStep { model: string; prompt: string }
export function agentStep(value: unknown): value is AgentStep {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as AgentStep;
  return Object.keys(item).every(k => k === 'model' || k === 'prompt') &&
    typeof item.model === 'string' && /^[a-z0-9-]+\/[^\s]{1,200}$/.test(item.model) &&
    typeof item.prompt === 'string' && !!item.prompt.trim() && item.prompt.length <= 32768;
}

// The execution host independently supplies this exact step. Model-generated
// commands and nested delegation are never part of a queue worker's toolset.
export async function runAgentStep(host: Enforcement, job: Job, root: string, step: AgentStep, signal: AbortSignal) {
  const controller = new AbortController();
  const actor = host.child(job.owner, 'worker', job.id, controller);
  const {provider} = parseModelRef(step.model);
  const service = JSON.stringify([step.model, modelBaseUrl(provider)]);
  const broker = host.profile?.brokerSocket;
  try {
    if (provider !== 'fixed' && (!broker || ['chatgpt','hermes'].includes(provider) ||
        !host.allows({action:'credential.use',resource:service}, actor))) throw Error('No scoped model credential');
    const model = provider === 'fixed' ? buildModelFromRef(step.model) :
      brokeredModel(broker!, actor, service, step.model, token => buildModelFromRef(step.model, undefined, 0, token));
    const session = new SessionStore().create(root, step.model, {
      id: job.owner, parentSessionId: actor.session, rootSessionId: actor.session,
    });
    session.append({ role:'user', content:step.prompt });
    const outcome = await runAgentLoop(session.messages, {
      model:host.model(model,actor), root, skills:false, maxTurns:32,
      signal:AbortSignal.any([signal,controller.signal]), approval:{approve:async()=>false},
      registry:new ToolRegistry([listFilesTool, readFileTool],undefined,host,actor),
      checkpoint:() => session.persistFrom(0),
    });
    session.persistFrom(0);
    session.setStatus(outcome.outcome, outcome.errorMessage);
    const receipt = sha256(JSON.stringify(session.messages));
    const ok = outcome.outcome === 'complete' && session.messages.every(m => m.role !== 'tool' ||
      m.results.every(result => result.status === 'ok'));
    return { receipt, ok, unknown:session.unknownToolResults().length > 0 || outcome.outcome === 'interrupted' };
  } finally { host.finishChild(job.owner); }
}

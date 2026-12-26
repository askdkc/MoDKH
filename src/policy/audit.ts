import { exchange, spanId, type Principal } from '../identity/broker.ts';
import type { Profile } from './protocol.ts';

export function auditSpan(profile: Profile, actor: Principal, name: string, digest: string) {
  const id = spanId();
  const start = Date.now();
  const nanos = (ms: number) => String(ms) + '000000';
  return {
    id,
    async record(stage: 'start' | 'finish', outcome?: string) {
      const event = { ...actor, name, digest, spanId: id, stage, outcome, time: Date.now() };
      if (stage === 'finish' && profile.traceSocket) {
        const span = { traceId: actor.traceId, spanId: id, parentSpanId: actor.parentSpan, name, kind: 1,
          startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(event.time),
          attributes: Object.entries({ session: actor.session, agent: actor.agent, outcome, digest })
            .map(([key,stringValue]) => ({ key, value: { stringValue } })) };
        void exchange(profile.traceSocket, '/v1/traces', {
          resourceSpans: [{ scopeSpans: [{ scope: { name: 'modkh' }, spans: [span] }] }],
        }).catch(() => {});
      }
      if (!profile.auditSocket) return false;
      const ack = await exchange(profile.auditSocket, '/audit', event).catch(() => null);
      return ack?.spanId === id && ack.stage === stage && ack.digest === digest && ack.committed === true;
    },
  };
}

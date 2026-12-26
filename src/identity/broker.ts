import { request, type IncomingMessage } from 'node:http';
import { request as secureRequest } from 'node:https';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { ToolError } from '../agent/types.ts';

export interface Principal { session: string; agent: string; role?: string; epoch: number; traceId: string; parentSpan?: string }
export const traceId = () => randomBytes(16).toString('hex');
export const spanId = () => randomBytes(8).toString('hex');

// Unix socket permissions and the broker's peer authentication are host responsibilities.
export function exchange(socketPath: string, path: string, payload: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const failure = () => reject(new ToolError('DENIED', 'Host service did not confirm ' + path));
    const options = { path, method: 'POST', agent: false as const, signal: AbortSignal.timeout(3000),
      headers: { 'content-type': 'application/json' } };
    const receive = (res: IncomingMessage) => {
      let body = '';
      res.on('error', failure);
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; if (body.length > 16384) res.destroy(Error('oversize')); });
      res.on('end', () => {
        if (res.statusCode !== 200 || !res.complete) return failure();
        try { resolve(JSON.parse(body)); } catch { failure(); }
      });
    };
    const req = socketPath.startsWith('https://')
      ? secureRequest(new URL(path, socketPath), { ...options, rejectUnauthorized: true,
          ca: readFileSync(process.env.MODKH_MTLS_CA!), cert: readFileSync(process.env.MODKH_MTLS_CERT!),
          key: readFileSync(process.env.MODKH_MTLS_KEY!) }, receive)
      : request({ ...options, socketPath }, receive);
    req.on('error', failure);
    req.end(JSON.stringify(payload));
  });
}

async function issue(socket: string, actor: Principal, service: string) {
  const lease = await exchange(socket, '/issue', { ...actor, service, ttlMs: 60000 });
  if (!lease || lease.agent !== actor.agent || lease.service !== service || typeof lease.id !== 'string' || !lease.id ||
      typeof lease.token !== 'string' || !lease.token.trim() || typeof lease.expires !== 'number' ||
      !Number.isSafeInteger(lease.expires) || lease.expires <= Date.now() || lease.expires > Date.now() + 60000) {
    throw new ToolError('DENIED', 'Invalid credential lease');
  }
  return { token: lease.token, id: lease.id, expires: lease.expires };
}

type Model = import('../agent/types.ts').Model;
export function brokeredModel(socket: string, actor: Principal, service: string, id: string, connect: (token: string) => Model): Model {
  return { id, async *stream(req, signal) {
    signal.throwIfAborted();
    const lease = await issue(socket, actor, service);
    try {
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, lease.expires - Date.now()))]);
      bounded.throwIfAborted();
      yield* connect(lease.token).stream(req, bounded);
    } finally {
      const ack = await exchange(socket, '/revoke', { ...actor, service, id: lease.id }).catch(() => null);
      if (ack?.revoked !== lease.id) throw new ToolError('RESULT_UNKNOWN', 'Credential revocation unconfirmed');
    }
  } };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { auditServer, verify } from '../scripts/policy-audit.mjs';
import { exchange } from '../src/identity/broker.ts';

test('durable audit checks pairing, mutation and suffix deletion against external checkpoints', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mo-audit-'));
  const log = path.join(base,'record'), socket = path.join(base,'audit');
  const server = auditServer(log);
  t.after(() => { server.close(); fs.rmSync(base, { recursive:true, force:true }); });
  server.listen(socket);
  await once(server,'listening');
  const begin = { spanId:'a'.repeat(16), digest:'b'.repeat(64), stage:'start' };
  const end = { ...begin, stage:'finish', outcome:'ok' };
  await assert.rejects(exchange(socket,'/audit',end));
  const first = await exchange(socket,'/audit',begin);
  assert.deepEqual(verify(log,first.head).pending,[begin.spanId]);
  const prefix = fs.readFileSync(log);
  const last = await exchange(socket,'/audit',end);
  assert.deepEqual(verify(log,last.head).pending,[]);
  fs.writeFileSync(log, fs.readFileSync(log,'utf8').replace('"ok"','"error"'));
  assert.throws(() => verify(log,last.head));
  fs.writeFileSync(log,prefix);
  assert.throws(() => verify(log,last.head));
});

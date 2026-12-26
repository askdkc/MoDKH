// Run under a dedicated identity. Give the harness access to the socket only.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const hash = item => createHash('sha256').update(JSON.stringify(item)).digest('hex');
const genesis = '0'.repeat(64);

export function verify(file, expected) {
  let head = genesis;
  const pending = new Set();
  const lines = readFileSync(file, 'utf8').split('\n');
  if (lines.pop() !== '') throw Error('Partial audit record');
  for (const line of lines) {
    const { prior, event, digest } = JSON.parse(line);
    if (prior !== head || digest !== hash([head, event])) throw Error('Audit chain mismatch');
    if (event.stage === 'start') pending.add(event.spanId);
    else if (!pending.delete(event.spanId)) throw Error('Unpaired event');
    head = digest;
  }
  if (expected && head !== expected) throw Error('External checkpoint mismatch');
  return { count: lines.length, head, pending: [...pending] };
}

export function auditServer(file) {
  const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_APPEND | constants.O_WRONLY, 0o600);
  const pending = new Map();
  let head = genesis;
  let failed = false;
  const server = createServer({ requestTimeout: 5000 }, async (req,res) => {
    try {
      if (failed || req.url !== '/audit' || req.method !== 'POST') throw Error();
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 8192) throw Error();
      }
      const event = JSON.parse(body);
      const { spanId, stage, digest } = event;
      if (failed || !/^[a-f0-9]{16}$/.test(spanId) || !/^[a-f0-9]{64}$/.test(digest) ||
          !['start','finish'].includes(stage) ||
          (stage === 'start' ? pending.has(spanId) : pending.get(spanId) !== digest)) throw Error();
      const next = hash([head, event]);
      try {
        writeFileSync(fd, JSON.stringify({ prior: head, event, digest: next }) + '\n');
        fsyncSync(fd);
      } catch (error) { failed = true; throw error; }
      head = next;
      if (stage === 'start') pending.set(spanId, digest); else pending.delete(spanId);
      res.end(JSON.stringify({ spanId, stage, digest, committed: true, head }));
    } catch { res.writeHead(503).end('{}'); }
  });
  server.on('close', () => closeSync(fd));
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , action, file, option] = process.argv;
  if (action === 'verify') console.log(JSON.stringify(verify(file, option)));
  else if (action === 'serve' && isAbsolute(file) && isAbsolute(option)) {
    process.umask(0o007);
    const server = auditServer(file);
    server.listen(option);
    for (const name of ['SIGINT','SIGTERM']) process.once(name, () => server.close());
  } else throw Error('Expected serve LOG SOCKET or verify LOG [TRUSTED_HEAD]');
}

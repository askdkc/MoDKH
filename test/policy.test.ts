import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Control, WriterLease } from '../src/policy/control.ts';
import { phases, PolicyEngine, type Phase } from '../src/policy/engine.ts';
import { Enforcement } from '../src/policy/enforcement.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { createFileTool } from '../src/tools/edit.ts';
import { isolatedLaunch } from '../src/sandbox/launch.ts';
import { executeAcceptance } from '../src/tools/run.ts';
import { privateEnvironment } from '../src/lisp/runtime.ts';

const roots: string[] = [];
test.after(() => { for (const base of roots) fs.rmSync(base, { recursive: true, force: true }); });

function fixture(t: import('node:test').TestContext, socket = false) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mo-')));
  const root = path.join(base, 'repo');
  fs.mkdirSync(root);
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  roots.push(base);
  process.env.MODKH_HOME = base;
  const auditSocket = socket ? path.join(base, 'a') : undefined;
  process.env.MODKH_POLICY = path.join(base, 'policy.json');
  fs.writeFileSync(process.env.MODKH_POLICY, JSON.stringify({ expires: Date.now() + 60000, tokens: 100000,
    costMicros: 100000, microsPerToken: 1, maxChildren: 5, auditSocket,
    rules: [{ action: 'file.write', resource: 'a', effect: 'allow' },
      { action: 'file.write', resource: 'b', role: 'child', effect: 'allow' },
      { action: 'file.write', resource: 'c', effect: 'allow' }, { action: 'file.write', resource: 'c', effect: 'deny' }] }));
  return { base, root, auditSocket };
}

test('policy ABI: stale grant, unknown input, stop, budget, scheduler and recovery', () => {
  const engine = new PolicyEngine(process.env.MODKH_POLICY_DIR);
  assert.equal(engine.decide('authorization', 1, 0, 1, 1, 1, 0), 2);
  assert.equal(engine.decide('authorization', 1, 0, 1, 1, 1, 3), 0);
  assert.equal(engine.decide('delegation', 1, 1, 0, 2, 3, 2, 1), 0);
  assert.equal(engine.decide('information-flow', 0, 3), 0);
  assert.equal(engine.decide('scheduler', 12, 7, 3, 4), 3);
  assert.equal(engine.decide('budget', 1, 0, 1), 0);
  assert.equal(engine.decide('lifecycle', 7, 1), 0);
  assert.equal(engine.decide('recovery', 8, 1, 0, 1), 0);
  assert.equal(engine.decide('emergency-stop', 3, 4, 1, 0), 0);
  assert.equal(engine.decide('acceptance', 1, 0, 1, 1, 0, 1), 0);
});

test('lifecycle permits resume only after an uncertain checkpoint is reconciled', () => {
  const engine = new PolicyEngine(process.env.MODKH_POLICY_DIR);
  const recoveryTransitions: [Phase, Phase[]][] = [
    ['unknown', ['reconciling']],
    ['reconciling', ['suspended', 'completed', 'failed', 'retryable']],
    ['suspended', ['queued', 'cancelled']],
    ['retryable', ['queued', 'cancelled']],
  ];
  for (const [prior, allowed] of recoveryTransitions) {
    for (const next of phases) {
      assert.equal(engine.decide('lifecycle', phases.indexOf(prior), phases.indexOf(next)),
        Number(allowed.includes(next)), `${prior} -> ${next}`);
    }
  }
});

test('separate processes contend on exact targets and wildcard, stale owners cannot publish', t => {
  const {root} = fixture(t);
  const lease = new WriterLease(root, 'session', 'a', ['file']);
  const probe = (targets: string[] | null) => spawnSync(process.execPath, ['--input-type=module','-e',
    `import {WriterLease} from './src/policy/control.ts';
     try { new WriterLease(process.argv[1], 'second', 'b', JSON.parse(process.argv[2])).release(); }
     catch (e) { if (e.code !== 'BUSY') throw e; process.exitCode=42; }`, root, JSON.stringify(targets)], { encoding: 'utf8' });
  try {
    assert.equal(probe(['file']).status, 42);
    assert.equal(probe(null).status, 42);
    assert.equal(probe(['other']).status, 0);
    const c = new Control();
    c.db.exec('UPDATE leases SET expires=0');
    c.db.close();
    assert.throws(() => lease.publish(() => assert.fail()), /lease lost/);
  } finally { lease.release(); }
  assert.equal(probe(null).status, 0);
});

test('stop persists, waits for acknowledgements and invalidates the previous generation', t => {
  fixture(t);
  const a = new Control(), b = new Control();
  const first = a.register('one');
  assert.equal(b.command('stop').status, 'draining');
  assert.throws(() => b.command('resume'));
  assert.throws(() => a.register('two'));
  a.db.close();
  const fresh = new Control();
  assert.equal(fresh.settle(first.worker).status, 'stopped');
  assert.equal(b.command('resume').status, 'running');
  assert.throws(() => fresh.assertRunning(first.epoch));
  b.db.close(); fresh.db.close();
});

const call = (file: string) => ({ id: 'test', name: 'create_file', args: { path: file, content: 'hello' } });
test('explicit deny, missing ancestor, mutation and revocation defeat automatic approval', async t => {
  const {root} = fixture(t);
  const host = new Enforcement(root, 'parent');
  t.after(() => host.close(true));
  const registry = new ToolRegistry([createFileTool], undefined, host);
  const approval = { approve: async () => true, confirmOnce: async () => true };
  for (const file of ['b','c','d']) assert.equal((await registry.executeOne(call(file), { root, approval })).status, 'error');
  const child = host.child('agent','child','id', new AbortController());
  const nested = new ToolRegistry([createFileTool], undefined, host, child);
  assert.equal((await nested.executeOne(call('b'), { root, approval })).status, 'error');
  const changed = call('a');
  approval.confirmOnce = async () => { changed.args.content = 'other'; return true; };
  assert.equal((await registry.executeOne(changed, { root, approval })).status, 'error');
  approval.confirmOnce = async () => { host.control.revoke('parent'); return true; };
  assert.equal((await registry.executeOne(call('a'), { root, approval })).status, 'error');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('required audit failure blocks before write and marks unconfirmed completion unknown', async t => {
  const {root, auditSocket} = fixture(t, true);
  const host = new Enforcement(root, 'parent');
  t.after(() => host.close(true));
  const registry = new ToolRegistry([createFileTool], undefined, host);
  const ctx = { root, approval: { approve: async () => true, confirmOnce: async () => true } };
  assert.equal((await registry.executeOne(call('a'), ctx)).status, 'error');
  assert.deepEqual(fs.readdirSync(root), []);
  const server = createServer(async (req,res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const event = JSON.parse(raw);
    res.end(JSON.stringify({ ...event, committed: event.stage === 'start' }));
  });
  server.listen(auditSocket!);
  await once(server, 'listening');
  t.after(() => server.close());
  assert.equal((await registry.executeOne(call('a'), ctx)).status, 'unknown');
  assert.equal(fs.readFileSync(path.join(root,'a'),'utf8'), 'hello');
  assert.equal(host.signal.aborted, true);
});

test('unsupported backend never falls back to running the command', async t => {
  const {root} = fixture(t);
  process.env.MODKH_SANDBOX = 'invalid';
  const result = await executeAcceptance('touch test', root, { approve: async () => true }, new AbortController().signal,
    'input', privateEnvironment(root));
  assert.equal(result.state, 'not-started');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('OS sandbox exposes input but denies writes, host data and outbound sockets', {skip: !process.env.MODKH_OS_TEST}, t => {
  const {base, root} = fixture(t);
  fs.writeFileSync(path.join(base,'private'), 'secret');
  fs.writeFileSync(path.join(root,'input'), 'public');
  const launch = isolatedLaunch(root, '/bin/sh', ['-c', `node -e '
    const fs = require("node:fs");
    if (fs.readFileSync("input","utf8") !== "public" || process.env.MODKH_POLICY) process.exit(3);
    try { fs.readFileSync("../private"); process.exit(4); } catch {}
    try { fs.writeFileSync("write","x"); process.exit(5); } catch {}
    require("node:net").connect(1, "127.0.0.1").on("connect",()=>process.exit(6))
      .on("error", e=>console.log(e.code));
  '`]);
  const r = spawnSync(launch.file, launch.args, { cwd: root, env: launch.env, encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 0, String(r.signal) + r.stderr);
  assert.match(r.stdout, /EPERM|EACCES|ENETUNREACH|ECONNREFUSED/);
});

test('isolated worker hands off both saved and reconciled checkpoints without replay', {skip: !process.env.MODKH_OS_TEST}, t => {
  const {base, root} = fixture(t);
  const firstInput = path.join(root, 'first');
  const secondInput = path.join(root, 'second');
  const commands = ['test -f first', 'test -f second', 'test ! -f missing'];
  fs.writeFileSync(firstInput, 'ready');
  fs.writeFileSync(secondInput, 'ready');
  const plan = path.join(base, 'plan.json');
  fs.writeFileSync(plan, JSON.stringify(commands));
  const profile = JSON.parse(fs.readFileSync(process.env.MODKH_POLICY!, 'utf8'));
  profile.rules = [
    { action: 'file.read', resource: '*', effect: 'allow' },
    ...['database.read','database.write'].map(action => ({ action, resource:'local', effect:'allow' })),
    ...commands.map(command => ({ action:'process.exec', resource:JSON.stringify(['sh','.',command]), effect:'allow' })),
  ];
  fs.writeFileSync(process.env.MODKH_POLICY!, JSON.stringify(profile));
  const run = (action: string, id: string, ...options: string[]) =>
    spawnSync(process.execPath, ['src/index.ts','queue',action,'--cwd',root,'--id',id,'--plan',plan,...options],
      { encoding: 'utf8', timeout: 10000 });
  const cli = (action: string, id = 'check', ...options: string[]) => {
    const result = run(action, id, ...options);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(cli('submit').phase, 'queued');
  assert.equal(cli('work').phase, 'suspended');
  assert.equal(cli('work').status, 'idle');
  assert.equal(cli('resume').step, 1);
  assert.equal(cli('work').phase, 'suspended');
  assert.equal(cli('resume').step, 2);
  assert.equal(cli('work').phase, 'completed');
  assert.equal(cli('submit').phase, 'completed');

  cli('submit', 'interrupted');
  assert.equal(cli('work', 'interrupted').step, 1);
  assert.equal(cli('resume', 'interrupted').step, 1);
  const control = new Control();
  t.after(() => control.db.close());
  control.db.exec(`CREATE TRIGGER interrupt_checkpoint BEFORE UPDATE OF phase ON modkh_queue
    WHEN OLD.id='interrupted' AND OLD.step=1 AND OLD.phase='running' AND NEW.phase='suspended'
    BEGIN SELECT RAISE(ABORT, 'fixture checkpoint failure'); END`);
  const interrupted = run('work', 'interrupted');
  assert.equal(interrupted.status, 1, interrupted.stderr);
  assert.match(interrupted.stderr, /fixture checkpoint failure/);
  // Both commands succeeded. Either would now fail if a new worker replayed it.
  fs.unlinkSync(firstInput);
  fs.unlinkSync(secondInput);
  control.db.exec("DROP TRIGGER interrupt_checkpoint; UPDATE modkh_queue SET expires=0 WHERE id='interrupted'");
  const { jobs } = cli('status', 'interrupted');
  const lost = jobs.find((job: { id: string }) => job.id === 'interrupted');
  assert.equal(lost.phase, 'unknown');
  assert.equal(lost.step, 1);
  const key = `${lost.id}/${lost.step}/${lost.owner}`;
  const confirmed = cli('reconcile', lost.id, '--key', key, '--outcome', 'completed');
  assert.equal(confirmed.phase, 'suspended');
  assert.equal(confirmed.step, 2);
  assert.equal(cli('work', lost.id).status, 'idle');
  assert.equal(cli('resume', lost.id).step, 2);
  const completed = cli('work', lost.id);
  assert.equal(completed.phase, 'completed');
  assert.equal(completed.step, 3);
  assert.equal(cli('work', lost.id).status, 'idle');
});

test('independent broker issues a bounded credential for one agent and revokes it on early exit', async t => {
  const {brokeredModel} = await import('../src/identity/broker.ts');
  const {base} = fixture(t);
  const socket = path.join(base,'broker');
  const requests: string[] = [];
  const server = createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push(req.url!);
    assert.equal(input.agent, 'child');
    assert.equal(input.service, 'provider');
    res.end(JSON.stringify(req.url === '/issue' ? { agent:input.agent, service:input.service, id:'lease',
      token:'temporary', expires:Date.now()+10000 } : { revoked:input.id }));
  });
  server.listen(socket);
  await once(server,'listening');
  t.after(() => server.close());
  const model = brokeredModel(socket, { session:'parent', agent:'child', epoch:0, traceId:'trace' },'provider','test',
    token => ({ id:'test', async *stream() {
      assert.equal(token,'temporary');
      yield { type:'text-delta', text:'answer' };
    } }));
  for await (const event of model.stream({messages:[], tools:[]}, new AbortController().signal)) {
    assert.equal(event.type,'text-delta');
    break;
  }
  assert.deepEqual(requests,['/issue','/revoke']);
});

test('admission prioritizes the parent, releases slots, charges usage and keeps reservations across restart', async t => {
  const {Admission,Budget} = await import('../src/scheduler/admission.ts');
  const {root} = fixture(t);
  const host = new Enforcement(root, 'budget');
  t.after(() => host.close(true));
  const admission = new Admission();
  let freeMiB = 255;
  t.mock.method(os, 'freemem', () => freeMiB * 1024 * 1024);
  assert.equal(admission.capacity(), 0);
  freeMiB = 256;
  assert.equal(admission.capacity(), 1);
  const signal = new AbortController().signal;
  const release = await admission.acquire(1,signal);
  const order: string[] = [];
  const low = admission.acquire(1,signal).then(done => { order.push('low'); done(false); });
  const high = admission.acquire(2,signal).then(done => { order.push('high'); done(false); });
  assert.deepEqual(admission.counts, { computing:1, waiting:2 });
  release(false);
  await Promise.all([low,high]);
  assert.deepEqual(order, ['high','low']);
  const budget = host.budget!;
  const request = { messages:[],tools:[] };
  const reserved = budget.reserve(request);
  assert.ok(budget.remaining() < 100000 - reserved.output);
  reserved.settle({ input:123,output:100 });
  const reloaded = new Budget(host.control.db,'budget',host.profile!);
  assert.equal(reloaded.remaining(),99777);
  assert.throws(() => reloaded.reserve({ ...request,system:'x'.repeat(100000) }));
});

test('invalidating a reviewed lesson also excludes transitive derivatives', async t => {
  const {learnFromTurn,lookupLessons,manageLessons} = await import('../src/memory/lessons.ts');
  const {FixedModel} = await import('../src/model/fixed.ts');
  const {root} = fixture(t);
  const signal = new AbortController().signal;
  const messages: import('../src/agent/types.ts').AgentMessage[] = [{ role:'user', content:'check' },
    {role:'assistant',content:'',toolCalls:[{id:'check',name:'run_command',args:{command:'test'}}]},
    {role:'tool',results:[{callId:'check',name:'run_command',status:'ok',output:'[exit code: 0]\npassed'}]}];
  let previous: {id:string; revision:number}[] = [];
  let first = '';
  for (const title of ['alpha','beta','gamma']) {
    const model = new FixedModel([[{type:'text-delta', text:JSON.stringify({ title, body:'reviewed', keywords:[title],
      evidence:['check'] })},{type:'finish',stopReason:'stop'}]]);
    await learnFromTurn(root,'parent',messages,model,async()=>true,signal,()=>{},previous);
    const item = JSON.parse((await lookupLessons(root,title))!)[0];
    previous = [{ id:item.id,revision:item.revision }];
    first ||= item.id;
  }
  assert.match(await manageLessons(root,'/learn history '+first,async()=>false,signal),/alpha/);
  await manageLessons(root,'/learn forget '+first,async()=>true,signal);
  assert.equal(await lookupLessons(root,'gamma'),undefined);
});

test('a durable agent step uses only its scoped key and checkpoints the actual model transcript', async t => {
  // Reserve one inference slot independently of the runner's current memory pressure.
  t.mock.method(os, 'freemem', () => 256 * 1024 * 1024);
  const {queueCommand} = await import('../src/scheduler/worker.ts');
  const {SessionStore} = await import('../src/session/store.ts');
  const {base,root} = fixture(t);
  const brokerSocket = path.join(base,'identity');
  const issued: string[] = [];
  const broker = createServer(async (req,res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const event = JSON.parse(raw);
    if (req.url === '/issue') issued.push(event.agent);
    res.end(JSON.stringify(req.url === '/issue' ? {agent:event.agent,service:event.service,id:'one',token:'worker-key',
      expires:Date.now()+20000} : {revoked:'one'}));
  });
  broker.listen(brokerSocket);
  await once(broker,'listening');
  t.after(() => broker.close());
  const headers: string[] = [];
  const api = createServer((req,res) => {
    headers.push(req.headers.authorization!);
    req.resume();
    res.writeHead(200, {'content-type':'text/event-stream'});
    const chunk = { id:'test', object:'chat.completion.chunk', created:1, model:'fixture',
      choices:[{index:0,delta:{content:'Completed the bounded analysis.'},finish_reason:'stop'}] };
    res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  });
  api.listen(0,'127.0.0.1');
  await once(api,'listening');
  t.after(() => api.close());
  process.env.OPENCODE_BASE_URL = 'http://127.0.0.1:' + (api.address() as import('node:net').AddressInfo).port;
  const service = JSON.stringify(['opencode/fixture',process.env.OPENCODE_BASE_URL]);
  const profile = JSON.parse(fs.readFileSync(process.env.MODKH_POLICY!,'utf8'));
  profile.rules = [
    ...['database.read','database.write'].map(action => ({action,resource:'local',effect:'allow'})),
    {action:'agent.spawn',resource:'worker',effect:'allow'},
    {action:'credential.use',resource:service,effect:'allow'},
    {action:'credential.use',resource:service,effect:'allow',role:'worker'},
  ];
  fs.writeFileSync(process.env.MODKH_POLICY!,JSON.stringify({...profile,brokerSocket}));
  const plan = path.join(base,'agent.json');
  fs.writeFileSync(plan,JSON.stringify([{ model:'opencode/fixture',prompt:'Explain this project' }]));
  const args = {plan,cwd:root,id:'task'};
  await queueCommand({...args,'@positional':'submit'});
  const outcome = await queueCommand({...args,'@positional':'work'});
  assert.ok('phase' in outcome && outcome.phase === 'completed', JSON.stringify(outcome));
  assert.deepEqual(issued,[outcome.owner]);
  assert.deepEqual(headers,['Bearer worker-key']);
  const messages = new SessionStore().load(outcome.owner).messages;
  assert.match(JSON.stringify(messages),/Completed the bounded analysis/);
  assert.doesNotMatch(JSON.stringify(messages),/worker-key/);
});

test('remote host service uses mutual TLS and rejects missing client credentials', async t => {
  const {createServer: secureServer} = await import('node:https');
  const {exchange} = await import('../src/identity/broker.ts');
  const {base} = fixture(t);
  const key = path.join(base,'key.pem'), cert = path.join(base,'cert.pem');
  const config = path.join(base,'test.cnf');
  fs.writeFileSync(config,'[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=local\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=CA:TRUE\n');
  const made = spawnSync('openssl',['req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',config,
    '-keyout',key,'-out',cert],{encoding:'utf8'});
  assert.equal(made.status,0,made.stderr);
  const server = secureServer({ cert:fs.readFileSync(cert),key:fs.readFileSync(key),ca:fs.readFileSync(cert),
    requestCert:true,rejectUnauthorized:true }, (req,res) => { req.resume(); res.end('{"authenticated":true}'); });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const url = 'https://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  process.env.MODKH_MTLS_CA = cert;
  process.env.MODKH_MTLS_CERT = cert;
  process.env.MODKH_MTLS_KEY = key;
  assert.equal((await exchange(url,'/audit',{})).authenticated,true);
  delete process.env.MODKH_MTLS_KEY;
  await assert.rejects(exchange(url,'/audit',{}));
});

test('a second CLI can stop a registered idle chat and block its restart', async t => {
  const {spawn} = await import('node:child_process');
  const {base,root} = fixture(t);
  const home = fs.mkdtempSync(path.join(base, 'stop-only-'));
  const env = { HOME:home, MODKH_HOME:home, XDG_CONFIG_HOME:home, PATH:process.env.PATH,
    MODKH_AGENTICREPLAY:'0', MODKH_PLAIN:'1', NO_COLOR:'1' };
  const cli = (cmd: string) => spawnSync(process.execPath,['src/index.ts','control',cmd],{env,encoding:'utf8',timeout:10000});
  const child = spawn(process.execPath,['src/index.ts','chat','--cwd',root],{env});
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child,'exit');
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  for (let i=0;i<100 && !output.includes('入力してください') && child.exitCode === null;i++) {
    await new Promise(resolve => setTimeout(resolve,50));
  }
  assert.match(output,/入力してください/);
  assert.ok(fs.existsSync(path.join(home, 'control.sqlite')));
  const workers = JSON.parse(cli('status').stdout).workers;
  assert.deepEqual(workers.map((w: {pid:number}) => w.pid), [child.pid]);
  assert.equal(JSON.parse(cli('stop').stdout).status,'draining');
  const deadline = setTimeout(() => child.kill(),5000);
  const [, signal] = await exited;
  clearTimeout(deadline);
  assert.equal(signal,null);
  assert.equal(JSON.parse(cli('status').stdout).status,'stopped');
  const refused = spawnSync(process.execPath,['src/index.ts','chat','--cwd',root],{env,encoding:'utf8',timeout:5000});
  assert.equal(refused.status,1);
  assert.match(refused.stderr,/停止要求/);
  assert.equal(JSON.parse(cli('resume').stdout).status,'running');
});

test('two authorized roots share a home but only advance their own job', {skip: !process.env.MODKH_OS_TEST}, async t => {
  const {queueCommand} = await import('../src/scheduler/worker.ts');
  const {base,root} = fixture(t);
  const other = path.join(base,'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other,'only-in-B'),'');
  const command = 'test -f only-in-B';
  const plan = path.join(base,'plan.json');
  fs.writeFileSync(plan,JSON.stringify([command,command]));
  const profile = JSON.parse(fs.readFileSync(process.env.MODKH_POLICY!,'utf8'));
  const save = () => fs.writeFileSync(process.env.MODKH_POLICY!,JSON.stringify(profile));
  profile.rules = ['database.read','database.write'].map(action => ({action,resource:'local',effect:'allow'}));
  save();
  const work = () => queueCommand({'@positional':'work',cwd:other,plan});
  await queueCommand({'@positional':'submit',cwd:root,plan,id:'A',priority:'99'});
  await queueCommand({'@positional':'submit',cwd:other,plan,id:'B'});
  await assert.rejects(work(), /Plan exceeds worker grant/);
  profile.rules.push({action:'file.read',resource:'*',effect:'allow'},
    {action:'process.exec',resource:JSON.stringify(['sh','.',command]),effect:'allow'});
  save();
  // A mismatched ID must not fall back to the eligible B job.
  assert.deepEqual(await queueCommand({'@positional':'work',cwd:other,plan,id:'A'}), {status:'idle'});
  const result = await work();
  assert.ok('id' in result && result.id === 'B' && 'phase' in result && result.phase === 'suspended');
  assert.deepEqual(await work(), {status:'idle'});
  const history = await queueCommand({'@positional':'history',cwd:root,id:'A'});
  assert.ok('events' in history && history.events?.length === 1 && history.events[0].phase === 'queued');
});

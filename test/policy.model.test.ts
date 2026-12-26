import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PolicyEngine } from '../src/policy/engine.ts';

// Two writers can retain an old ticket after ownership changes. Explore both
// acquisition orders, late publication and stopping at any point in the run.
test('Stateright explores stale writers and stop races and detects the unfenced mutant', t => {
  const engine = new PolicyEngine(process.env.MODKH_POLICY_DIR);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'mo-states-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const states = ['bad'];
  const transitions: {from:string;to:string;action:string}[] = [];
  function expand(owner: number, first: number, second: number, epoch: number, stopped: number) {
    const from = [owner,first,second,epoch,stopped].join('-');
    if (states.includes(from)) return from;
    states.push(from);
    const step = (action: string, to: string) => transitions.push({from,action,to});
    if (!stopped) step('stop', expand(owner,first,second,epoch,1));
    if (owner) step('release', expand(0,first,second,epoch,stopped));
    for (const actor of [1,2]) {
      if (!owner && epoch < 2 && !stopped) step('acquire' + actor, expand(actor,
        actor === 1 ? epoch+1 : first, actor === 2 ? epoch+1 : second, epoch+1, stopped));
      const ticket = actor === 1 ? first : second;
      if (!ticket) continue;
      const lease = engine.decide('lease', Number(owner === actor),ticket,epoch,1,2);
      const allowed = engine.decide('authorization',lease,0,1,1-stopped,1,1);
      const unsafe = stopped || owner !== actor || ticket !== epoch;
      step('publish' + actor, unsafe && allowed ? 'bad' : from);
    }
    return from;
  }
  const initial = [expand(0,0,0,0,0)];
  const invariants = [{name:'fenced', allowedStates:states.slice(1)}];
  const check = () => {
    const file = path.join(dir,'model.json');
    fs.writeFileSync(file, JSON.stringify({schemaVersion:1,states,initial,transitions,invariants,checkDeadlocks:false}));
    const r = spawnSync('native/stateright/target/debug/modkh-stateright',['--check',file],{ encoding:'utf8' });
    assert.ok(r.stdout, r.stderr || String(r.error));
    return JSON.parse(r.stdout);
  };
  assert.equal(check().status,'passed');
  transitions.push({from:'2-1-2-2-0',action:'stale-first-writes',to:'bad'});
  assert.equal(check().status,'failed');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const refErrors: Record<string, string | undefined> = {
  'stale ref': 'Snapshot refs are stale after a page change; call snapshot again',
  'hidden ref': 'Ref e1 (button "スタート") is hidden (waited 9999 ms for it to become visible)',
  'covered ref': 'Can\'t reach button "ポーズ": <div class="overlay" id="screen-paused">…</div> is on top of it at (487, 33). Close or dismiss what covers it (for example press Escape, or click its close button), scroll, or pass force: true to send the input anyway.',
  'removed control': 'ref e1 is stale: button "Start" is gone; the page removed or re-rendered it; call snapshot again',
  'disabled control': 'button "Start" is disabled; waited 10000 ms',
  'missing ref': 'Unknown snapshot ref: e1; call snapshot to get current refs',
};

for (const outcome of ['success', 'navigation failure', 'interrupt', ...Object.keys(refErrors), 'closed tab']) {
  test(`chat closes only its browse group before accepting the next turn (${outcome})`, { skip: process.platform === 'win32' }, () => {
    const refError = refErrors[outcome];
    const closedTab = outcome === 'closed tab';
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-browse-cleanup-'));
    try {
      const bin = path.join(home, 'bin');
      const root = path.join(home, 'workspace');
      const state = path.join(home, 'tabs.json');
      fs.mkdirSync(bin); fs.mkdirSync(root);
      fs.writeFileSync(state, JSON.stringify({ existing: [99] }));
      fs.writeFileSync(path.join(bin, 'browse'), `#!${process.execPath}
const fs = require('node:fs');
const state = ${JSON.stringify(state)};
const tabs = JSON.parse(fs.readFileSync(state));
const [op, flag, json] = process.argv.slice(2);
const {group, action, tab, ref} = JSON.parse(json);
if (op === 'navigate' && action === 'reload' && tab === 12) {
  console.error('Tab 12 is gone (the tab was closed in the browser). Open another with navigate (without tab), or list the tabs you can use with tabs.'); process.exit(1);
} else if (op === 'tabs' && action === 'new') {
  tabs[group] = [12, 13]; // The tab and a popup, even when navigation reports an error.
  fs.writeFileSync(state, JSON.stringify(tabs));
  console.log(JSON.stringify({tab: 12}));
} else if (op === 'navigate' && tab === 12) {
  if (${outcome === 'navigation failure'}) { console.error('navigation failed'); process.exit(3); }
  if (${outcome === 'interrupt'}) { process.kill(process.ppid, 'SIGINT'); setTimeout(() => {}, 5000); }
  else console.log(JSON.stringify({tab: 12}));
} else if (op === 'click' && ref === 'e1') {
  console.log(${JSON.stringify(refError)}); process.exit(1);
} else if (op === 'click' && ref === 'e3' && tab === 12) {
  console.log('selected the current target');
} else if (op === 'click') {
  console.log('unexpected queued click'); process.exit(1);
} else if (op === 'snapshot' && tab === 12 && Object.values(tabs).some(ids => ids.includes(tab))) {
  console.log('tab is still open during the turn; e3 = Preview');
} else if (op === 'tabs' && action === 'close' && group && group !== 'existing') {
  const closed = tabs[group] || [];
  delete tabs[group]; fs.writeFileSync(state, JSON.stringify(tabs));
  console.log(JSON.stringify({closed}));
} else if (op === 'tabs' && action === 'list' && group) {
  console.log(JSON.stringify({tabs: tabs[group] || []}));
} else { console.error('unexpected browser call'); process.exit(4); }
`, { mode: 0o755 });
      const chat = new URL('../src/cli/chat.ts', import.meta.url).href;
      const fixed = new URL('../src/model/fixed.ts', import.meta.url).href;
      const script = `import { runChat } from ${JSON.stringify(chat)};
import { FixedModel } from ${JSON.stringify(fixed)};
import fs from 'node:fs';
const toolCall = (args, id = args.action) => ({ type: 'tool-call', call: { id, name: 'browse', args } });
const batch = (...calls) => [...calls, { type: 'finish', stopReason: 'tool-calls' }];
const done = [{type: 'finish', stopReason: 'stop'}];
const steps = [batch(toolCall({action: 'navigate', url: 'https://example.com'}))];
if (${outcome === 'success'}) steps.push(batch(toolCall({action: 'snapshot', tab: 12})));
if (${!!refError || closedTab}) steps.push(batch(
  toolCall(${JSON.stringify(closedTab ? {action: 'reload', tab: 12} : {action: 'click', tab: 12, ref: 'e1'})}, 'initial'),
  toolCall({action: 'click', tab: 12, ref: 'e2'}, 'queued'),
));
const model = new FixedModel([...steps, done, done]);
const stream = model.stream.bind(model);
model.stream = (req, signal) => {
  if (req.messages.some(m => m.role === 'user' && m.content === 'next')) {
    console.log('BEFORE_NEXT=' + fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
  }
  if (${!!refError} && req.messages.at(-1)?.role === 'tool'
    && req.messages.some(m => m.results?.some(r => r.callId === 'initial' && r.status === 'not-executed' && r.output.includes('e3 = Preview')))
    && !req.messages.some(m => m.results?.some(r => r.callId === 'selected'))) {
    const selected = toolCall({action: 'click', tab: 12, ref: 'e3'}, 'selected');
    return new FixedModel([batch(selected)]).stream(req, signal);
  }
  if (${closedTab} && req.messages.some(m => m.results?.some(r => r.callId === 'initial' && r.status === 'not-executed'))
    && !req.messages.some(m => m.results?.some(r => r.callId === 'reopen'))) {
    return new FixedModel([batch(toolCall({action: 'navigate', url: 'https://example.com'}, 'reopen'))]).stream(req, signal);
  }
  if (${closedTab} && req.messages.some(m => m.results?.some(r => r.callId === 'reopen' && r.status === 'ok'))) console.log('reopened preview');
  return stream(req, signal);
};
await runChat({args: {cwd: ${JSON.stringify(root)}, model: 'fixed/scripted'}, modelFactory: () => model});`;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        input: 'browse with a popup\nnext\n/exit\n', encoding: 'utf8', timeout: 10_000,
        env: { ...process.env, MODKH_HOME: home, PATH: bin + path.delimiter + process.env.PATH },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, outcome === 'success' ? /tab is still open during the turn/
        : outcome === 'interrupt' ? /中断しました/ : refError ? /selected the current target/ : closedTab ? /reopened preview/ : /navigation failed/);
      assert.doesNotMatch(result.stdout, /unexpected queued click/);
      assert.match(result.stdout, /BEFORE_NEXT=\{"existing":\[99\]\}/);
      assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), { existing: [99] });
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
}

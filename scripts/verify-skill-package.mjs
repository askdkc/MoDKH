import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'modkh-skill-package-'));
try {
  const packed = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory, '--cache', path.join(directory, 'cache')], { encoding: 'utf8' }));
  execFileSync('tar', ['-xzf', path.join(directory, packed[0].filename), '-C', directory]);
  const base = path.join(directory, 'package');
  // npm pack omits installed dependencies. Reuse only the runtime dependencies
  // declared by the tarball, keeping the packaged code and skills isolated.
  const manifest = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
  for (const name of Object.keys(manifest.dependencies)) {
    const target = path.join(base, 'node_modules', name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(fs.realpathSync(path.join('node_modules', name)), target, 'junction');
  }
  const load = file => import(pathToFileURL(path.join(base, 'dist', file)).href);
  const { verifyBundledSkills, bundledSkills, readBundledSkill } = await load('agent/bundled-skills.js');
  verifyBundledSkills();
  assert.equal(bundledSkills().length, 19);
  assert.equal(bundledSkills().reduce((count, skill) => count + Object.keys(skill.files).length, 0), 113);
  const { runShellProcess } = await load('tools/shell-process.js');
  const command = await runShellProcess('printf SUPERVISED', directory, undefined, { timeoutMs: 5000 });
  assert.equal(command.stdout, 'SUPERVISED');
  assert.ok(['cgroup-v2', 'process-tree', 'process-group'].includes(command.processScope));
  assert.equal(fs.existsSync(path.join(base, 'skills/cyber')), false);
  const { ToolRegistry, defaultTools } = await load('tools/registry.js');
  const { runAgentLoop } = await load('agent/loop.js');
  const { FixedModel } = await load('model/fixed.js');
  const model = new FixedModel([
    [{ type: 'tool-call', call: { id: 'reference', name: 'read_skill', args: { name: 'kiokuko-ui-design-soul', resource: 'references/accessibility-and-navigation.md' } } }, { type: 'finish', stopReason: 'tool-calls' }],
    [{ type: 'finish', stopReason: 'stop' }],
  ]);
  const messages = [{ role: 'user', content: 'fix a UI bug' }];
  const result = await runAgentLoop(messages, { model, registry: new ToolRegistry(defaultTools()), root: directory, signal: new AbortController().signal, approval: { approve: async () => false } });
  assert.equal(result.outcome, 'complete');
  assert.ok(model.requests[0].system.includes(readBundledSkill('coding-ideal-routine-skill')));
  assert.ok(model.requests[0].system.includes('[kiokuko-ui-design-soul]'));
  assert.ok(model.requests[0].system.includes('[kiokuko-pstack]'));
  assert.equal(messages.find(m => m.role === 'tool').results[0].status, 'ok');
  assert.ok(!model.requests[0].system.includes('/Users/'));
  // The second bundle root resolves its own references and keeps them out of the first bundle's namespace.
  assert.match(readBundledSkill('pstack', 'references/playbook-feature.md'), /throughput checkpoint/);
  // Fault only the disposable package to prove integrity checks reject damaged resources.
  fs.appendFileSync(path.join(base, 'skills/kiokuko-dsh/kiokuko-soul/SKILL.md'), '\nCORRUPTED');
  assert.throws(() => readBundledSkill('kiokuko-soul'), /integrity mismatch/);
  fs.appendFileSync(path.join(base, 'skills/pstack/pstack/SKILL.md'), '\nCORRUPTED');
  assert.throws(() => readBundledSkill('pstack'), /integrity mismatch/);
  console.log('Packaged skill acceptance: 19 skills, 113 resources, routed core/UI/pstack, reference tool, corruption rejection in both bundles passed');
  console.log(`Package integrity: ${packed[0].integrity}`);
} finally { fs.rmSync(directory, { recursive: true, force: true }); }

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const policies = ['acceptance', 'audit-policy', 'authorization', 'budget', 'capability', 'delegation',
  'emergency-stop', 'information-flow', 'lease', 'lifecycle', 'memory-policy', 'recovery', 'scheduler'];
const compiler = process.env.LISPECT || 'lispect';
const mac = process.argv.includes('--mac');
const destination = resolve(mac ? 'dist/mac' : process.env.MODKH_POLICY_DIR ?? 'dist/policies');
if (mac) policies.push('turn', 'self-review');
const revision = process.env.REVIEWED_COMMIT;
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
if (revision !== undefined && !/^[0-9a-f]{40}$/.test(revision)) throw Error('Expected reviewed commit SHA');
if (process.argv.includes('--regression') && !revision) throw Error('REVIEWED_COMMIT required');
mkdirSync(destination, { recursive: true, mode: 0o700 });
const manifest = {};
for (const name of policies) {
  const source = ['turn', 'self-review'].includes(name) ? 'native/mac/' + name + '.lisp' : 'native/lispect/' + name + '.lisp';
  const requirements = 'contracts/' + name + '.checks';
  const baseline = revision ? ['--baseline', revision] : ['--baseline-file', source];
  const report = JSON.parse(execFileSync(compiler, ['--json', 'validate', ...baseline, '--requirements', requirements, source],
    { encoding: 'utf8', timeout: 90000 }));
  if (report.complete !== true || report.scope !== 'manifest' || report.specification_preserved !== true ||
      report.source_sha256 !== hash(source)) throw Error('Incomplete verification: ' + name);
  const file = join(destination, name);
  execFileSync(compiler, ['build', '--verified', source, '-o', file], { timeout: 90000 });
  const native = report.checks.find(check => check.id === 'native');
  if (!native?.passed || native.sha256 !== hash(file)) throw Error('Executable differs from verified candidate: ' + name);
  manifest[name] = native.sha256;
  console.log(name, revision ?? 'initial contract checks only', report.checks.length);
}
if (mac) {
  const file = join(destination, 'invocation');
  execFileSync(compiler, ['build', 'native/mac/invocation.lisp', '-o', file], { timeout: 90000 });
  manifest.invocation = hash(file);
}
writeFileSync(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });

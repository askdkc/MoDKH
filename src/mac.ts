import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Source-mode development and non-Apple-Silicon builds use the portable host.
export const macDirectory = process.platform === 'darwin' && process.arch === 'arm64' && import.meta.url.endsWith('.js')
  ? fileURLToPath(new URL('./mac/', import.meta.url)) : undefined;

let hashes: Record<string, string> | undefined;
function run(name: 'invocation' | 'turn' | 'self-review', args: string[], input = ''): string {
  if (!macDirectory) throw Error('Mac版のビルドが必要です');
  hashes ??= JSON.parse(readFileSync(join(macDirectory, 'manifest.json'), 'utf8'));
  const file = join(macDirectory, name);
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== hashes?.[name]) {
    throw Error('Lispect 実行ファイルが変更されています: ' + name);
  }
  const result = spawnSync(file, args, {
    input, cwd: macDirectory, env: {}, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
  });
  if (result.error || result.status !== 0 || result.stderr) throw Error('Lispect 実行失敗: ' + name);
  return result.stdout;
}

export function argumentRoles(argv: readonly string[]): string[] {
  // Newlines cannot affect flag matching. Keep original values in the host.
  const input = argv.map(value => value.replace(/[\n\0]/g, '_') + '\n').join('');
  return run('invocation', [], input).trimEnd().split('\n').filter(Boolean);
}

export function turnDecision(finish: string | undefined, cancelled: boolean, calls: number, reporting: boolean) {
  if (!macDirectory) {
    if (cancelled || finish === 'aborted') return 'interrupt';
    if (finish === 'length') return 'length';
    if (finish !== 'stop' && finish !== 'tool-calls') return 'error';
    return calls && !reporting ? 'execute' : 'answer';
  }
  const code = ['error', 'aborted', 'length', 'stop', 'tool-calls'].indexOf(finish ?? '');
  const result = run('turn', [code, Number(cancelled), calls, Number(reporting)].map(String));
  if (!/^[0-4]\n$/.test(result)) throw Error('Lispect のターン判定が不正です');
  return (['error', 'interrupt', 'length', 'answer', 'execute'] as const)[Number(result)];
}

export type ReviewCheck = 'none' | 'passed' | 'uncertain';

export function reviewDecision(single: boolean, check: ReviewCheck, checkedFix: boolean) {
  if (!macDirectory) {
    if (single && check === 'passed') return 'suite';
    if (single && check === 'none' && checkedFix) return 'syntax';
    return 'review';
  }
  try {
    const result = run('self-review', [Number(single), ['none', 'passed', 'uncertain'].indexOf(check), Number(checkedFix)].map(String));
    if (result === '1\n') return 'suite';
    if (result === '2\n') return 'syntax';
  } catch { /* An unavailable optimization must keep the original review. */ }
  return 'review';
}

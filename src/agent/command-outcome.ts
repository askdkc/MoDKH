/** A simple search or diff may return 1 as data. Never infer the status of a pipeline or script. */
export function queryOutcome(command: unknown, exit: string): string | undefined {
  if (exit !== '1' || typeof command !== 'string' || /[#;&|<>$`\\\r\n()]/u.test(command)) return;
  const words = command.trim().split(/\s+/);
  if (words[0] === 'grep' || words[0] === 'rg') return '一致なし';
  if (words[0] !== 'git' || words[1] !== 'diff' || words.includes('--no-exit-code') || words.includes('--check')) return;
  for (const arg of words.slice(2)) {
    if (arg === '--') break;
    if (arg === '--quiet' || arg === '--exit-code') return '差分あり';
  }
}

import { stripVTControlCharacters } from 'node:util';
import { queryOutcome } from '../agent/command-outcome.ts';

/** Keep the unmodified evidence in the journal, not on the normal terminal surface. */
export function displayText(value: string): string {
  return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, '')
    .split('\n').map(line => /(?:authorization|set-cookie|cookie|api[_-]?key|access[_-]?token|password|secret|token)["']?\s*[:=]|\bbearer\s+\S+|--(?:token|password|api-key)\s+|https?:\/\/[^/\s]+:[^/\s]+@/iu.test(line)
      ? '（認証情報を含む可能性がある行を非表示）' : line).join('\n');
}

export function excerptLines(lines: string[], limit: number): string[] {
  if (lines.length <= limit) return lines;
  const head = Math.max(1, Math.floor(limit * 0.4));
  const tail = lines.length - (limit - head);
  const diagnostic = lines.slice(head, tail + 1).find(line =>
    /\b(?:fail(?:ed|ure)?|error|fatal|panic|not ok)\b|エラー|失敗|:\d+:\d+/iu.test(line));
  const gap = `… ${lines.length - limit}行省略（全文はセッション記録）`;
  return [...lines.slice(0, head), ...(diagnostic ? [diagnostic] : []), gap, ...lines.slice(diagnostic ? tail + 1 : tail)];
}

export function shellCall(args: Record<string, unknown>): string {
  const title = typeof args.description === 'string' ? displayText(args.description).replace(/\s+/g, ' ').trim() : '';
  const command = typeof args.command === 'string' ? displayText(args.command) : '';
  const lines = command.split('\n');
  return `\n╭ ${title || 'コマンド要求'}\n${lines.map((line, i) => `│ ${i === 0 ? '$ ' : '  '}${line}`).join('\n')}\n`;
}

type Result = { status: string; output: string };

export function processStatus(result: Result, command?: unknown): string {
  if (result.status === 'not-executed') return '未実行';
  if (result.status !== 'ok') {
    if (result.output.startsWith('[DENIED]')) return '拒否・未実行';
    const status = result.status === 'unknown' ? '中断・結果不明' : '実行エラー';
    const exit = /^\[exit code: (\d+)\]/m.exec(result.output)?.[1];
    return exit ? status + ' · exit ' + exit : status;
  }
  const job = /^\[status: (\w+)\]/.exec(result.output)?.[1];
  if (job === 'running') return '実行中';
  if (job === 'stopping') return '停止処理中';
  if (job === 'killed') return '停止済み';
  if (job === 'failed') return '失敗';
  const exit = /^(?:\[status: completed\] )?\[exit code: ([^\]]+)\]( \[signal: [^\]]+\])?/.exec(result.output);
  if (!exit) return job ? '終了コード未確認' : '受付';
  const status = exit[1] === '0' ? '終了' : queryOutcome(command, exit[1]) ?? '失敗';
  return `${status} · exit ${exit[1]}${exit[2] ?? ''}`;
}

export function shellOutput(result: Result, command?: unknown, limit = 20): string {
  const lines = displayText(result.output).split('\n');
  const header = lines.findIndex(line => /^\[exit code: [^\]]+\](?: \[signal: [^\]]+\])?$/.test(line));
  const body = lines.filter((_line, index) => index !== header).map((line, index) => {
    if (header >= 0 && index >= header) {
      if (line === '--- stdout ---') return null;
      if (line === '--- stderr ---') return '標準エラー';
    }
    return line;
  }).filter((line): line is string => line !== null);
  const start = body.findIndex(line => line !== '');
  const visible = start === -1 ? [] : excerptLines(body.slice(start, body.findLastIndex(line => line !== '') + 1), limit);
  return `${visible.map(line => `│ ${line}`).join('\n')}${visible.length ? '\n' : ''}╰ ${processStatus(result, command)}\n\n`;
}

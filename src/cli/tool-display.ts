import { stripVTControlCharacters } from 'node:util';
import { isUserRequest, type AgentMessage, type ToolCall, type ToolResult } from '../agent/types.ts';
import { fitText, textWidth } from './editor.ts';
import { displayText, excerptLines, processStatus, shellOutput } from './shell-display.ts';

function brief(value: string, width = 76): string {
  const text = displayText(value).slice(0, width * 4).replace(/[\r\n\t]+/g, ' ').trim();
  return textWidth(text) > width ? `${fitText(text, width - 1)}…` : text;
}
const LABELS: Record<string, string> = {
  view_image: '画像を読み込む', read_file: '読む', create_file: '作成', edit_file: '編集', list_files: 'ファイル一覧', search_files: '検索',
  run_command: 'コマンド', read_skill: '手順を確認', list_skills: '手順一覧',
  list_subagents: '担当一覧', start_subagent: '子の起動を要求', run_subagent: '子を実行',
  subagent_output: '子の結果', list_subagent_runs: '子の状態', cancel_subagent: '子の停止',
  job_output: 'ジョブの出力', job_list: 'ジョブ一覧', job_kill: 'ジョブの停止',
};
export function toolTitle(call: ToolCall, includeCommand = true): string {
  const args = call.args ?? {};
  const target = [includeCommand && args.command, args.path, args.pattern, args.query, args.name, args.pluginId, args.job_id, args.runId, args.description]
    .find(value => typeof value === 'string');
  return `${LABELS[call.name] ?? brief(call.name)}${target ? ` · ${brief(String(target), 60)}` : ''}`;
}

interface Entry { call: ToolCall; result?: ToolResult; command?: string; startedAt?: number }

const childStates = new Map([['started', '起動済み'], ['running', '実行中'], ['completed', '完了'],
  ['cancelled', '中止'], ['error', '失敗'], ['unknown', '結果不明']]);

function structured(result: ToolResult): Record<string, unknown> | undefined {
  if (!result.output.trimStart().startsWith('{')) return;
  try { return JSON.parse(result.output); } catch { return; }
}

function statusOf(entry: Entry): string {
  const { result, command } = entry;
  if (!result) return '結果未確認';
  if (result.status === 'unknown') return 'unknown（結果不明）';
  if (result.status === 'not-executed') return '未実行';
  if (result.output.startsWith('[DENIED]') && result.status === 'error') return '拒否・未実行';
  if (result.name === 'run_command' || result.name === 'job_output' || result.name === 'job_kill') return processStatus(result, command);
  if (['run_subagent', 'start_subagent', 'subagent_output', 'cancel_subagent'].includes(result.name)) {
    const state = childStates.get(String(structured(result)?.status));
    if (state && (result.status === 'ok' || state !== '完了')) return state;
  }
  return result.status === 'ok' ? '完了' : 'エラー';
}

function resultSummary(entry: Entry, result: ToolResult): string[] {
  if (result.name === 'run_command') return shellOutput(result, entry.command, 5).trim().split('\n');
  const status = statusOf(entry);
  const lines = result.output.trim().split('\n');
  const data = structured(result);
  if (data) {
    const description = [data.diagnostic, data.summary, data.message, data.text, data.runId]
      .find(v => typeof v === 'string' && v.trim());
    return [status, String(description ?? data.status ?? '詳細あり')];
  }
  if (result.status !== 'ok' || result.name === 'job_output' || result.name === 'job_kill') return [status, ...excerptLines(lines, 5)];
  if (result.name === 'read_skill') return [`${status} · ${lines.length}行の手順を取得`];
  if (lines[0]?.startsWith('[')) {
    try {
      const list = JSON.parse(result.output);
      if (Array.isArray(list)) return [`${status} · ${list.length}件`];
    } catch { /* The first line can also be a protocol header. */ }
  }
  const diagnostics = lines.find(line => line.startsWith('解析:'));
  return [`${status} · ${lines[0] || '出力なし'}`, ...(diagnostics ? [diagnostics] : [])];
}

/** View state only. Never feed shortened output back to the model or journal. */
export class ToolDisplay {
  private entries: Entry[] = [];
  private jobs = new Map<string, { command: string; startedAt: number }>();
  private resumedFrom = 0;

  private readonly onResult?: (historyNumber: number) => void;

  constructor(messages: readonly AgentMessage[] = [], onResult?: (historyNumber: number) => void) {
    this.onResult = onResult;
    for (const message of messages) {
      if (isUserRequest(message)) this.resumedFrom = this.size;
      if (message.role === 'assistant') for (const call of message.toolCalls ?? []) this.register(call);
      if (message.role === 'tool') for (const result of message.results) this.record(result);
    }
  }
  get size(): number { return this.entries.length; }

  private register(call: ToolCall): void {
    const job = call.name === 'job_output' || call.name === 'job_kill' ? this.jobs.get(String(call.args?.job_id)) : undefined;
    const command = call.name === 'run_command' && typeof call.args?.command === 'string' ? call.args.command : job?.command;
    this.entries.push({ call, command, startedAt: job?.startedAt });
  }
  call(call: ToolCall): string {
    this.register(call);
    const command = this.entries.at(-1)?.command;
    return `\n▶ ${toolTitle(call, false)}（要求を受信）\n${command ? `  $ ${brief(command)}\n` : ''}`;
  }
  discardPending(from = 0): number {
    const length = this.size;
    while (this.entries.length > from && !this.entries.at(-1)?.result) this.entries.pop();
    return length - this.size;
  }
  private record(result: ToolResult): number {
    let index = this.entries.findLastIndex(entry => entry.call.id === result.callId && !entry.result);
    if (index < 0) {
      this.register({ id: result.callId, name: result.name, args: {} });
      index = this.size - 1;
    }
    const entry = this.entries[index];
    entry.result = result;
    if (result.name === 'run_command' && result.status === 'ok' && entry.command) {
      const job = /^\[job_id: (bash-[0-9a-f]{16})\]/.exec(result.output);
      if (job && !this.jobs.has(job[1])) this.jobs.set(job[1], { command: entry.command, startedAt: index });
    }
    return index;
  }
  result(result: ToolResult, compact = true): string {
    const index = this.record(result);
    const entry = this.entries[index];
    if (compact) {
      this.onResult?.(index + 1);
      return resultSummary(entry, result).map(line => `  ${brief(line)}\n`).join('');
    }
    if (result.name === 'run_command') return shellOutput(result, entry.command);
    const lines = excerptLines(displayText(result.output).split('\n'), 13);
    const diagnostic = structured(result)?.diagnostic;
    const heading = `${statusOf(entry)}${typeof diagnostic === 'string' ? ' · ' + brief(diagnostic) : ''}`;
    const visible = lines.map(line => line.length > 240 ? line.slice(0, 239) + '…' : line);
    return `  (結果: ${heading}) ${visible.join('\n  ')}\n`;
  }
  summary(start = this.resumedFrom): string {
    const entries = this.entries.slice(start);
    const writes = entries.filter(e => e.result?.status === 'ok' && ['create_file', 'edit_file'].includes(e.call.name));
    const paths = [...new Set(writes.map(e => e.call.args.path).filter((v): v is string => typeof v === 'string'))];
    const lines = paths.length ? ['保存済み  ' + brief(paths.join('、'))] : [];
    const last = entries.findLast(e => e.result && ['run_command', 'job_output', 'job_kill', 'run_subagent', 'subagent_output'].includes(e.call.name));
    if (last) {
      const executedAt = last.startedAt ?? this.entries.lastIndexOf(last);
      const beforeEdit = writes.length && executedAt < this.entries.lastIndexOf(writes.at(-1)!);
      lines.push(`直近の結果  ${toolTitle(last.call)} · ${statusOf(last)}${beforeEdit ? '（編集前）' : ''}`);
    }
    const issue = entries.findLast(e => e.result?.status === 'unknown') ??
      entries.findLast(e => e === last || (e.result && e.result.status !== 'ok'));
    if (issue?.result?.status === 'unknown') lines.push(`結果不明  ${toolTitle(issue.call)}。自動で再実行しません。`);
    if (issue) lines.push(`詳細  /tools ${start + entries.lastIndexOf(issue) + 1}`);
    return lines.length ? lines.join('\n') + '\n' : '';
  }
  details(argument: string): string {
    if (!argument) {
      if (!this.entries.length) return 'ツール履歴はありません。\n';
      return this.entries.slice(-20).map((entry, i) => `${Math.max(0, this.entries.length - 20) + i + 1}. ${toolTitle(entry.call)} · ${statusOf(entry)}`).join('\n')
        + '\n/tools <番号>: 引数と結果の全文（直近20件を表示）\n';
    }
    if (!/^[1-9]\d*$/.test(argument)) return '使い方: /tools または /tools <番号>\n';
    const entry = this.entries[Number(argument) - 1];
    if (!entry) return 'その番号のツール履歴はありません。/tools で一覧を確認してください。\n';
    return stripVTControlCharacters(`\nツール詳細 #${argument} · ${entry.call.name}\n引数:\n${JSON.stringify(entry.call.args, null, 2)}\n結果: ${statusOf(entry)}\n${entry.result?.output ?? '結果はまだありません。'}\n`);
  }
}

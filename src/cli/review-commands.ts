import type { Model, TokenUsage } from '../agent/types.ts';
import { memoryStatus } from '../memory/context.ts';
import type { KiokukoMemory } from '../memory/kiokuko.ts';
import { learnFromTurn, manageLessons } from '../memory/lessons.ts';
import { diagnoseReplay } from '../replay/diagnose.ts';
import type { MemoryObservation, Session } from '../session/store.ts';
import type { TerminalApprovalGate } from './approval.ts';
import { reviewDiff } from './diff-review.ts';
import { displayText } from './shell-display.ts';

interface ReviewHost {
  cwd: string;
  session: Session;
  model: Model | null;
  approval: TerminalApprovalGate;
  memory: KiokukoMemory;
  memoryEnabled: boolean;
  lessonRefs?: import('../memory/lessons.ts').LessonRef[];
  stop?: AbortSignal;
  auditMemory(event: MemoryObservation): void;
  write(text: string): void;
  onUsage(tokens: TokenUsage): void;
}

/** These commands never pass the slash command through to the tool-capable chat loop. */
export async function runReviewCommand(line: string, host: ReviewHost): Promise<boolean> {
  const command = /^\/(learn|replay|diff|memory)(?: |$)/.exec(line)?.[1];
  if (!command) return false;
  const { cwd, model, session, write, onUsage, approval } = host;
  const stop = new AbortController();
  const signal = host.stop ? AbortSignal.any([host.stop, stop.signal]) : stop.signal;
  const cancel = () => { stop.abort(); approval.interrupt(); };
  const confirm = (title: string) => (detail: string) => approval.confirmOnce({ kind: 'edit', title, detail, signal });
  process.on('SIGINT', cancel);
  try {
    if (command === 'learn') {
      if (line !== '/learn') {
        write(displayText(await manageLessons(cwd, line, confirm('保存した手順を削除'), signal)) + '\n');
      } else if (!model) write('先にモデルに接続してください。\n');
      else write(await learnFromTurn(cwd, session.id, session.messages, model, confirm('プロジェクトの手順を保存'), signal, onUsage, host.lessonRefs) + '\n');
    } else if (command === 'replay') {
      const check = await diagnoseReplay(cwd, line.slice(7).trim(), signal);
      write(check.status === 'invalid_run_id' ? '使い方　/replay run_<ID>\n'
        : `記録の診断　${check.status}（イベント ${check.events}件、参照データ ${check.blobs}件を確認）\n`);
    } else if (command === 'diff') {
      await reviewDiff(line, cwd, model, signal, write, onUsage);
    } else if (line === '/memory') {
      write('記憶の参照　' + (host.memoryEnabled || session.lastMemory ? memoryStatus(session.lastMemory) : '無効') + '\n');
    } else {
      const save = /^\/memory save ([^|]{1,80})\|(.{1,1000})$/u.exec(line);
      if (!save?.[1].trim() || !save[2].trim()) write('使い方　/memory save 話題 | 今後も使う設定\n');
      else if (!host.memoryEnabled) write('メモリは無効です。保存していません。\n');
      else {
        const subject = save[1].trim();
        const outcome = await host.memory.captureIfApproved({ subject, title: subject, body: save[2].trim() },
          confirm('グローバルメモリへの保存'), signal);
        host.auditMemory({ stage: 'capture', outcome });
        write(({ saved: '保存しました', declined: '保存しませんでした', unknown: '保存結果は不明です。自動再送はしません', unavailable: '保存を利用できません' })[outcome] + '\n');
      }
    }
  } catch (error) {
    write('/' + command + ' を終了しました（' + (signal.aborted ? '中断' : displayText((error as Error).message)) + '）\n');
  } finally { process.off('SIGINT', cancel); }
  return true;
}

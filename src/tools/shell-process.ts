import { isolatedLaunch, isolationEnabled } from '../sandbox/launch.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import { ToolError } from '../agent/types.ts';

/** Keep both ends of oversized output: the head names what ran, the tail holds the failure. */
const HEAD_SHARE = 0.25;

function requireString(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length === 0) {
    throw new ToolError('INVALID_ARGS', `${name} は空でない文字列で指定する`);
  }
  return v;
}

export type ShellName = 'bash' | 'zsh' | 'sh';
export const SHELLS: readonly ShellName[] = ['bash', 'zsh', 'sh'];

/** Use Bash for the default pipeline-aware mode; explicit sh remains POSIX sh. */
export function resolveShell(name: ShellName = 'bash'): { file: string; name: ShellName } {
  if (name === 'sh') return { file: '/bin/sh', name };
  const candidates = name === 'bash'
    ? ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash']
    : ['/bin/zsh', '/usr/bin/zsh'];
  for (const file of candidates) if (existsSync(file)) return { file, name };
  throw new ToolError('INVALID_ARGS', `${name} が見つからない。/bin/sh を使う`);
}

/**
 * A bounded text buffer with two views over the same stream.
 *
 * - `read(from)` serves a background job: it returns everything after an absolute position, so
 *   repeated polling reports only what is new. Old text is evicted, and a reader that fell
 *   behind is told how much it missed instead of silently receiving a gap.
 * - `text()` serves a foreground result: it keeps the FIRST part and the LAST part, because a
 *   failing command's reason is at the end while the beginning says what ran.
 *
 * Keeping the head permanently is what makes both possible; a plain rolling buffer loses it.
 */
export class TextSink {
  private readonly chunks: string[] = [];
  private first = 0;
  private length = 0;
  private readonly budget: number;
  private readonly headBudget: number;
  private head = '';
  /** Total characters ever appended, including text already evicted. */
  produced = 0;
  constructor(budget: number) {
    this.budget = budget;
    this.headBudget = Math.floor(budget * HEAD_SHARE);
  }
  push(text: string): void {
    if (text.length === 0) return;
    const room = this.headBudget - this.produced;
    if (room > 0) this.head += text.slice(0, room).replace(/[\uD800-\uDBFF]$/, '');
    this.chunks.push(text);
    this.length += text.length;
    this.produced += text.length;
    // Keep the full budget until overflowing. Trim inside a chunk as needed.
    while (this.length > this.budget) {
      const chunk = this.chunks[0];
      const rest = chunk.slice(this.length - this.budget).replace(/^[\uDC00-\uDFFF]/, '');
      const dropped = chunk.length - rest.length;
      this.first += dropped;
      this.length -= dropped;
      if (rest) this.chunks[0] = rest;
      else this.chunks.shift();
    }
  }
  get retainedLength(): number { return this.length; }
  get retainedFrom(): number { return this.first; }
  text(): string {
    const body = this.chunks.join('');
    if (!this.first) return body;
    const tail = body.slice(Math.max(0, body.length + this.head.length - this.budget)).replace(/^[\uDC00-\uDFFF]/, '');
    return `${this.head}\n…(${this.produced - this.head.length - tail.length} 文字省略)…\n${tail}`;
  }
  /** Everything appended after absolute position `from` (background-job view). */
  read(from: number): { text: string; next: number; dropped: number } {
    const all = this.chunks.join('');
    if (from >= this.produced) return { text: '', next: this.produced, dropped: 0 };
    if (from < this.first) return { text: all, next: this.produced, dropped: this.first - from };
    return { text: all.slice(from - this.first), next: this.produced, dropped: 0 };
  }
}

export interface ShellOptions {
  /** Defaults to Bash with pipefail; explicit Bash also enables errexit and nounset. */
  shell?: ShellName;
  /** `0` or omitted means no timer: a background job runs until it exits or is stopped. */
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * Called INSTEAD of killing the group when `timeoutMs` elapses. The receiver gets the live
   * process, so it never has to capture a variable the constructor has not assigned yet.
   *
   * This is the promotion seam: the caller keeps ownership of a still-running process instead of
   * losing its work to a deadline. Whoever receives it must continue to own its lifetime.
   */
  executionRecord?: import('../agent/types.ts').ToolContext['executionRecord'];
  onTimeout?(process: ShellProcess): void;
}

interface TerminalReport {
  code: number | null;
  signal: NodeJS.Signals | null;
  descendants: boolean;
  interrupted: boolean;
}

export type ProcessScope = 'process-group' | 'process-tree' | 'cgroup-v2';
export interface ShellResult {
  processScope: ProcessScope;
  shell: ShellName;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

/**
 * One shell invocation and its process group.
 *
 * `result` settles when the shell closed AND its group is gone, so a command cannot exit while
 * silently abandoning children. A stop is always a reject: the caller cannot tell "the command
 * failed" from "we killed it", and pretending otherwise would hide a cancelled effect.
 */
export class ShellProcess {
  readonly shell: ShellName;
  readonly startedAt = Date.now();
  readonly out: TextSink;
  readonly err: TextSink;
  readonly result: Promise<ShellResult>;
  private readonly child: ChildProcess;
  private readonly timeoutMs: number;
  private settle!: (result: ShellResult) => void;
  private fail!: (error: Error) => void;
  private settled = false;
  private startReady!: () => void;
  private readonly startup = new Promise<void>(resolve => { this.startReady = resolve; });
  get started(): Promise<void> { return this.startup; }
  private childPid?: number;
  private scope?: ProcessScope;
  private diagnostic = 'missing_report';
  private stopReason?: 'abort' | 'timeout' | 'descendants' | 'killed';
  private timer?: NodeJS.Timeout;
  private cleanupDeadline?: NodeJS.Timeout;
  private drain?: NodeJS.Timeout;

  constructor(command: string, cwd: string, opts: ShellOptions = {}) {
    requireString(command, 'command');
    const { name, file } = resolveShell(opts.shell);
    this.shell = name;
    const maxOutput = opts.maxOutputBytes ?? 32 * 1024;
    this.out = new TextSink(Math.floor(maxOutput / 2));
    this.err = new TextSink(Math.max(1, Math.ceil(maxOutput / 2)));
    this.timeoutMs = opts.timeoutMs ?? 0;
    const flags = opts.shell === 'bash' ? ['-eu', '-o', 'pipefail'] : name === 'bash' ? ['-o', 'pipefail'] : [];
    const supervisor = fileURLToPath(new URL('../../scripts/command-supervisor.mjs', import.meta.url));
    const args = [...flags, '-c', command];
    const launch = isolationEnabled() ? isolatedLaunch(cwd, file, args) : { file, args, env: opts.env };
    this.child = spawn(process.execPath, [supervisor, launch.file, ...launch.args], {
      cwd, env: launch.env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    this.result = new Promise<ShellResult>((resolve, reject) => {
      this.settle = resolve;
      this.fail = reject;
    });
    const record = opts.executionRecord;
    if (record) void this.result.then(result => record.commandEnded(result.code), () => record.commandEnded(null));
    this.child.stdout!.setEncoding('utf8').on('data', (text: string) => this.out.push(text));
    this.child.stderr!.setEncoding('utf8').on('data', (text: string) => this.err.push(text));
    this.child.stdin!.on('error', () => {}); // EOF also requests cleanup.
    const status = this.child.stdio[3] as Readable;
    let buffer = '', invalid = false;
    let terminal: TerminalReport | undefined;
    status.on('error', () => { invalid = true; });
    status.setEncoding('utf8').on('data', (chunk: string) => {
      if (invalid || buffer.length + chunk.length > 2048) { invalid = true; return; }
      buffer += chunk;
      const frames = buffer.split('\n');
      buffer = frames.pop()!;
      for (const line of frames) {
        try {
          const frame = JSON.parse(line);
          if (!this.childPid && Number.isSafeInteger(frame.started) && frame.started > 1
            && ['cgroup-v2', 'process-tree', 'process-group'].includes(frame.scope)) {
            this.childPid = frame.started;
            this.scope = frame.scope;
            record?.commandStarted(frame.scope);
            this.startReady();
          } else if (this.childPid && !terminal && frame.stopped === true && typeof frame.descendants === 'boolean' && typeof frame.interrupted === 'boolean'
            && ((Number.isSafeInteger(frame.code) && frame.signal === null) || (frame.code === null && typeof frame.signal === 'string'))) {
            terminal = frame;
          } else {
            invalid = true;
            this.diagnostic = typeof frame.reason === 'string' && /^[a-z_]{1,40}$/.test(frame.reason) ? frame.reason : 'invalid_report';
          }
        } catch { invalid = true; }
      }
    });
    this.child.on('error', () => { invalid = true; });
    this.child.once('exit', () => {
      // A detached process may retain output pipes even after the supervisor exits.
      this.drain = setTimeout(() => { this.diagnostic = 'output_drain_timeout'; this.finish(); }, 500);
    });
    this.child.once('close', (code) => this.finish(!invalid && !buffer && code === 0 ? terminal : undefined));
    if (this.timeoutMs > 0) {
      this.timer = setTimeout(() => {
        if (opts.onTimeout) {
          // Deadline reached, but the process keeps running: hand ownership over and let the
          // new owner decide. The timer is spent, so this cannot fire twice.
          this.timer = undefined;
          opts.onTimeout(this);
          return;
        }
        this.stop('timeout');
      }, this.timeoutMs);
    }
  }

  /** Detach from the result: the caller no longer awaits it, but the process keeps running. */
  abandon(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    // Keep the pipes open so output continues to fill the sinks for the new owner.
    void this.result.catch(() => {});
  }

  get pid(): number | undefined { return this.childPid; }
  get processScope(): ProcessScope | undefined { return this.scope; }
  get isSettled(): boolean { return this.settled; }
  get stoppedByKill(): boolean { return this.stopReason === 'killed'; }

  private finish(terminal?: TerminalReport): void {
    if (this.settled) return;
    this.settled = true;
    this.startReady();
    clearTimeout(this.timer);
    clearTimeout(this.drain);
    clearTimeout(this.cleanupDeadline);
    if (!terminal || !this.scope) {
      for (const stream of this.child.stdio) stream?.destroy();
      this.child.unref();
      this.fail(new ToolError('RESULT_UNKNOWN', '子処理の停止を確認できない。再実行しない。範囲: ' + (this.scope ?? '不明') + ' (' + this.diagnostic + ')'
        + '\n' + this.out.text() + '\n' + this.err.text()));
      return;
    }
    // The shell can exit before the owner closes while the supervisor is still checking descendants.
    if (!terminal.interrupted && !terminal.descendants && this.stopReason === 'killed') this.stopReason = undefined;
    if (terminal.descendants) this.stopReason ??= 'descendants';
    const result: ShellResult = {
      processScope: this.scope, shell: this.shell, code: terminal.code, signal: terminal.signal,
      stdout: this.out.text(), stderr: this.err.text(),
      truncated: this.out.retainedFrom > 0 || this.err.retainedFrom > 0,
      timedOut: this.stopReason === 'timeout',
      durationMs: Date.now() - this.startedAt,
    };
    if (this.stopReason) {
      const reason = this.stopReason === 'timeout' ? `制限時間(${this.timeoutMs}ms)を超過した`
        : this.stopReason === 'descendants' ? 'shell終了後に残った子処理を停止した'
        : this.stopReason === 'killed' ? '停止を要求された' : 'コマンドを中断した';
      // Confirmed descendant cleanup is a command lifecycle error the agent can repair.
      // User cancellation and deadlines still make the command's effects uncertain.
      const code = this.stopReason === 'descendants' ? 'RUN_FAILED' : 'ABORTED';
      const guidance = this.stopReason === 'descendants'
        ? '。子処理の停止は確認済み。終了コードだけで成功と判断しない。出力と後片付けを確認し、必要な修正を行う。' : '';
      this.fail(new ToolError(code, `${reason}(code=${terminal.code ?? '不明'} signal=${terminal.signal ?? 'なし'})${guidance}\n${describeShellResult(result)}`));
    } else if (terminal.signal !== null) {
      // A signalled shell is an infrastructure stop, not an ordinary failure code.
      this.fail(new ToolError('RUN_FAILED', `signal=${terminal.signal} [process scope: ${this.scope}]`));
    } else {
      this.settle(result);
    }
  }

  /** Terminate the process group; the result rejects with the reason once the group is gone. */
  stop(reason: 'abort' | 'timeout' | 'descendants' | 'killed' = 'killed'): void {
    if (this.settled) return;
    if (this.stopReason) {
      // A real Stop during automatic cleanup must never become a recoverable error.
      if (this.stopReason === 'descendants' && reason !== 'descendants') this.stopReason = reason;
      return;
    }
    this.stopReason = reason;
    clearTimeout(this.timer);
    this.child.stdin?.end();
    this.cleanupDeadline = setTimeout(() => this.finish(), 5000);
  }
}

/** Model-facing text: the exit code leads so the agent reads it before the body. */
export function describeShellResult(result: ShellResult): string {
  const parts = [`[exit code: ${result.code ?? '不明'}]${result.signal ? ` [signal: ${result.signal}]` : ''}`];
  parts.push(`[process scope: ${result.processScope}]`);
  if (result.stdout) parts.push(`--- stdout ---\n${result.stdout}`.trimEnd());
  if (result.stderr) parts.push(`--- stderr ---\n${result.stderr}`.trimEnd());
  if (!result.stdout && !result.stderr) parts.push('(出力なし)');
  if (result.truncated) parts.push('[出力が上限に達したため一部を省略した]');
  return parts.join('\n');
}

/** Run one command to completion. See {@link ShellProcess} for the stop semantics. */
export function runShellProcess(command: string, cwd: string, signal?: AbortSignal, opts: ShellOptions = {}): Promise<ShellResult> {
  if (signal?.aborted) return Promise.reject(new ToolError('NOT_EXECUTED', '中断済みのため実行しない'));
  const process_ = new ShellProcess(command, cwd, opts);
  if (signal) {
    const onAbort = () => process_.stop('abort');
    if (signal.aborted) process_.stop('abort');
    else signal.addEventListener('abort', onAbort, { once: true });
    // The listener is one-shot; a settled process has nothing left to stop.
    void process_.result.finally(() => signal.removeEventListener('abort', onAbort)).catch(() => {});
  }
  return process_.result;
}

/** Compatibility wrapper: callers that treat a nonzero exit as a failure keep that contract. */
export async function runShell(command: string, cwd: string, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await runShellProcess(command, cwd, signal, { env });
  if (result.code !== 0) {
    throw new ToolError('RUN_FAILED', `[exit code: ${result.code ?? '不明'}]\n${describeShellResult(result)}`);
  }
  return describeShellResult(result);
}

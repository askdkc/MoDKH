import fs from 'node:fs';
import { assertRealInRoot, resolveInRoot } from '../tools/guard.ts';
import { createHash } from 'node:crypto';
import type { ToolCall, ToolResult } from './types.ts';
import { evidenceExcerpt } from './saved-results.ts';

const windowSize = 12;
const marker = '[STALLED_CHECK]';

function fingerprint(value: unknown): string {
  const json = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  return createHash('sha256').update(json).digest('hex');
}

type Observation = { key: string; outcome: string; variant?: string; shellCheck?: boolean; sourceRead?: boolean; label: string; id: string };
type Block = { output: string; interrupt: boolean };

/** Recognize the invocation that actually reached the CLI parser. A setup script in a
 * previous command may supply evidence, but never skip a new compound shell command. */
function optionInvocation(call: ToolCall, observing: boolean) {
  if (call.name !== 'run_command' || typeof call.args?.command !== 'string' || call.args.run_in_background) return;
  const text = call.args.command.trim().replace(/\r\n/g, '\n');
  const line = observing ? text.split('\n').at(-1)! : text;
  // Keep the executable, subcommand and all preceding arguments, including paths.
  // Only the rejected option's operand can vary. Ignore shell expansions and pipelines.
  const match = /^([\w./-]+(?:[ \t]+[\w./:=@-]+)*)[ \t]+(--[\w-]+)[ \t]+(?:\d+|"[^"\\$`\n]*"|'[^'\n]*')$/.exec(line);
  if (!match) return;
  const prefix = match[1].trim().split(/[ \t]+/);
  const flag = match[2];
  const tabIndex = prefix.indexOf('--tab');
  const tab = prefix[0] === 'browse' && tabIndex >= 0 ? prefix[tabIndex + 1] : undefined;
  return { prefix, flag, tab, key: fingerprint(['cli-option', call.args.cwd ?? '.', call.args.shell, prefix, flag]) };
}

/** A recorded shell wrapper for Browse's structured JSON API. Parse data, never evaluate
 * shell or JS. Group only probes returning the type of the same page property. A novel
 * script can still collect new evidence: suppress only a variant already observed. */
function pageProbe(call: ToolCall) {
  const command = call.args?.command;
  if (call.name !== 'run_command' || call.args.run_in_background || typeof command !== 'string') return;
  const wrapper = /^cat > ([/\w.-]+) <<'([A-Za-z_]+)'\n([\s\S]*?)\n\2\nbrowse execute --tab ([\w-]+) --json "\$\(cat \1\)"$/.exec(command.trim().replace(/\r\n/g, '\n'));
  if (!wrapper) return;
  try {
    const payload = JSON.parse(wrapper[3]);
    if (typeof payload?.code !== 'string') return;
    const property = /\breturn typeof ((?:[\w$]+\.)*[\w$]+)\s*;?\s*\}/.exec(payload.code)?.[1];
    if (!property || /\b(?:click|fill|press|goto|waitForFunction|waitForSelector)\s*\(/.test(payload.code)) return;
    return { key: fingerprint(['page-probe', call.args.cwd ?? '.', call.args.shell, wrapper[1], wrapper[4], property]),
      variant: fingerprint(payload) };
  } catch { return; }
}

function checkKey(call: ToolCall): string | undefined {
  if (!call.args || typeof call.args !== 'object') return;
  if (call.name === 'run_command') {
    const { command, cwd = '.', shell, run_in_background } = call.args;
    if (typeof command !== 'string' || run_in_background) return;
    // Live polls and arbitrary scripts may legitimately change between identical calls.
    if (!/^(?:(?:npm|pnpm|yarn) (?:test|run (?:test|typecheck|build))|cargo (?:test|check)|go test|pytest|make (?:test|check)|node --(?:test|check))(?:[ \t]+[\w./:=@-]+)*\s*$/u.test(command)
      || /(?:--watch|--poll|--retry)/.test(command)) return;
    return fingerprint([call.name, cwd, shell, command.trim()]);
  }
  // Malformed native tool arguments can be reconsidered when the arguments change.
  return fingerprint([call.name, call.args]);
}

function observation(call: ToolCall, result: ToolResult): Observation | undefined {
  const output = result.output.trim().replace(/\r\n/g, '\n');
  if (call.name === 'read_file' && result.status === 'ok' && typeof call.args.path === 'string') {
    return { key: fingerprint(['source', call.args.path]), sourceRead: true, outcome: fingerprint(output),
      label: evidenceExcerpt(call.args.path, 120), id: call.id };
  }
  const invocation = optionInvocation(call, true);
  const probe = pageProbe(call);
  if (probe && result.status === 'ok' && /^\[exit code: 0\]\n--- stdout ---\ntab: [\w-]+\n\n(?:undefined|function|object|number|string|boolean)(?:\n\nPage: \d+ navigation)?$/.test(output)) {
    return { ...probe, outcome: fingerprint(output), label: evidenceExcerpt(output, 180), id: call.id };
  }
  let key = checkKey(call);
  const rejected = /^\[exit code: [1-9]\d*\]\n--- stderr ---\n([^:\n]+): (--[\w-]+) (?:needs a value|requires an argument)(?:; [^\n]+)?$/.exec(output);
  if (invocation && rejected && rejected[1] === invocation.prefix[0] && rejected[2] === invocation.flag) {
    key = invocation.key;
  } else if (!(result.status === 'error' && output.startsWith('[INVALID_ARGS]'))
    && !(key && call.name === 'run_command' && result.status === 'ok' && /^\[exit code: \d+\]/.test(output))) return;
  if (!key) return;
  const shellCheck = call.name === 'run_command' && key !== invocation?.key;
  const stable = shellCheck ? output.replace(/^(\s*(?:# )?duration_ms:?)\s+[\d.]+$/gm, '$1 <elapsed>') : output;
  return { key, shellCheck, outcome: fingerprint([result.status, stable]), label: evidenceExcerpt(output, 240), id: call.id };
}

/** Per user request; only fresh receipts count. Other reads consume the finite window
 * without resetting the episode. Changes to the checked revision invalidate evidence. */
export class StalledChecks {
  private recent: (Observation | undefined)[] = [];
  private redirected = new Set<string>();
  private saved = '';
  private pending?: { output: string; tab?: string; path?: string };

  get resumePoint(): string | undefined { return this.pending?.output; }
  private lastFile?: { path: string; stamp?: string };
  private readonly root: string;

  constructor(root: string) { this.root = root; }

  private fileStamp(file: string): string | undefined {
    try {
      const target = resolveInRoot(this.root, file);
      assertRealInRoot(this.root, target);
      const stat = fs.statSync(target, { bigint: true });
      return [stat.ino, stat.size, stat.ctimeNs].join(':');
    } catch { return; }
  }

  observe(call: ToolCall, result: ToolResult): void {
    if (!call.args || typeof call.args !== 'object') return;
    if (result.status === 'not-executed' && result.output.startsWith(marker)) {
      const invocation = optionInvocation(call, false);
      this.pending = { output: result.output, tab: invocation?.tab, path: typeof call.args.path === 'string' ? call.args.path : undefined };
      for (const old of this.recent) if (old) this.redirected.add(old.key);
      return;
    }
    if (this.pending && result.status === 'ok') {
      const checkedTab = call.name === 'browse' && ['snapshot', 'screenshot'].includes(String(call.args.action))
        && (this.pending.tab === undefined || this.pending.tab === String(call.args.tab));
      const checkedFile = call.name === 'read_file' && call.args.path === this.pending.path;
      const checkedTest = call.name === 'run_command' && checkKey(call) && /^\[exit code: 0\]/.test(result.output);
      if (checkedTab || checkedFile || checkedTest) this.pending = undefined;
    }
    if (result.status === 'ok' && ['edit_file', 'create_file'].includes(call.name)) {
      this.lastFile = { path: String(call.args.path), stamp: this.fileStamp(String(call.args.path)) };
      this.saved = evidenceExcerpt(String(call.args.path), 120) + (result.fileDigest ? ' ' + result.fileDigest.slice(0, 12) : '');
      this.recent = [];
      this.redirected.clear();
      return;
    }
    if (result.status === 'ok' && call.name === 'browse' && ['navigate', 'reload', 'click', 'fill'].includes(String(call.args.action))) {
      this.recent = [];
      this.redirected.clear();
      return;
    }
    const row = observation(call, result);
    const invocation = optionInvocation(call, true);
    if (!row && call.name === 'run_command' && result.status === 'ok' && typeof call.args.command === 'string'
      && !/^(?:(?:cat|ls|head|tail|sed -n|rg|grep|pwd|git status|browse execute --help)(?:[ \t]+[^;&|`$<>\n]+)*)$/u.test(call.args.command.trim())) {
      // An opaque shell command can edit sources outside the last native write.
      for (const item of this.recent) if (item?.shellCheck) this.redirected.delete(item.key);
      this.recent = this.recent.filter(item => !item?.shellCheck);
    }
    const key = row?.key ?? pageProbe(call)?.key ?? (invocation
      ? invocation.key : checkKey(call));
    // A changed result supersedes the previous evidence for this operation.
    if (key && this.recent.some(old => old?.key === key && old.outcome !== row?.outcome)) {
      this.recent = this.recent.filter(old => old?.key !== key);
      this.redirected.delete(key);
    }
    this.recent.push(row);
    if (this.recent.length > windowSize) {
      const expired = this.recent.shift();
      if (expired && !this.recent.some(old => old?.key === expired.key)) this.redirected.delete(expired.key);
    }
  }

  before(call: ToolCall, unchangedRead?: string): Block | undefined {
    if (!call.args || typeof call.args !== 'object') return;
    const invocation = optionInvocation(call, false);
    const probe = pageProbe(call);
    const optionKey = invocation && this.recent.some(row => row?.key === invocation.key) ? invocation.key : undefined;
    const key = unchangedRead && call.name === 'read_file' ? fingerprint(['source', call.args.path])
      : probe?.key ?? optionKey ?? checkKey(call);
    if (!key) return;
    const matches = this.recent.filter(row => row?.key === key && (!row.sourceRead || unchangedRead));
    if (matches.length < 2 || (probe && !matches.some(row => row?.variant === probe.variant))) return;
    if (this.lastFile && this.fileStamp(this.lastFile.path) !== this.lastFile.stamp) {
      this.lastFile = undefined;
      this.saved = '';
      this.recent = [];
      this.redirected.clear();
      return;
    }
    const last = matches.at(-1)!;
    const operation = optionKey && invocation ? evidenceExcerpt([...invocation.prefix, invocation.flag].join(' '), 160)
      : evidenceExcerpt(String(call.args.command ?? call.name), 100);
    const interrupt = this.redirected.has(key);
    // One recovery for an alternating cycle, even when the next request chooses its other half.
    for (const old of this.recent) if (old) this.redirected.add(old.key);
    const next = unchangedRead ? unchangedRead : invocation?.tab || probe ? '専用の browse ツールで画面を確認し、表示された結果で検証する。'
      : '直前の診断を使い、原因を修正するか、別の手段で未確認の動作を確かめる。';
    const output = `${marker} ${operation} は未実行。同じ結果が続いた（${last.id}）: ${last.label}\n`
      + (this.saved ? `保存済み: ${this.saved}\n` : '') + (interrupt ? '立て直し後も進展がないため中断。再開地点: ' : '次の確認: ') + next;
    this.pending = { output, tab: invocation?.tab, path: typeof call.args.path === 'string' ? call.args.path : undefined };
    return { interrupt, output };
  }
}

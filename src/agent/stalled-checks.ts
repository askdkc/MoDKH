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

type Observation = { key: string; outcome: string; variant?: string; shellCheck?: boolean; sourceRead?: boolean; metric?: string; label: string; id: string };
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

/** Decode only the recorded Browse wrapper. A compound shell command is never skipped. */
function browseScript(call: ToolCall) {
  const command = call.args?.command;
  if (call.name !== 'run_command' || call.args.run_in_background || typeof command !== 'string') return;
  const wrapper = /^cat > ([/\w.-]+) <<'([A-Za-z_]+)'\n([\s\S]*?)\n\2\nbrowse execute --tab ([\w-]+) --json "\$\(cat \1\)"$/.exec(command.trim().replace(/\r\n/g, '\n'));
  if (!wrapper) return;
  try {
    const payload = JSON.parse(wrapper[3]);
    if (typeof payload?.code !== 'string') return;
    const { code, ...options } = payload;
    return { code: code as string, payload, tab: wrapper[4], scope: [call.args.cwd ?? '.', call.args.shell, wrapper[1], wrapper[4], options] };
  } catch { return; }
}

function pageProbe(script: BrowseScript | undefined) {
  if (!script) return;
  const property = /\breturn typeof ((?:[\w$]+\.)*[\w$]+)\s*;?\s*\}/.exec(script.code)?.[1];
  if (!property || /\b(?:click|fill|press|goto|waitForFunction|waitForSelector)\s*\(/.test(script.code)) return;
  return { key: fingerprint(['page-probe', ...script.scope, property]), variant: fingerprint(script.payload) };
}

type BrowseScript = NonNullable<ReturnType<typeof browseScript>>;

// Only compare the simple action + scalar check. Extra evaluate calls, new selectors,
// a different data source or target selection are separate experiments.
function clickCheck(script: BrowseScript) {
  const metric = resultMetric(script.code);
  if (!metric) return;
  const head = script.code.slice(0, metric.offset).trimEnd();
  const action = /await page\.mouse\.click\((\w+)\.x, \1\.y(?:, \{(?:clickCount: 1|button: 'left')\})?\);\s*(?:await page\.waitForTimeout\(\d+\);\s*)?$/.exec(head);
  if (!action) return;
  const target = action[1];
  const setup = head.slice(0, action.index).trimEnd();
  const move = `await page.mouse.move(${target}.x, ${target}.y);`;
  const sampling = (setup.endsWith(move) ? setup.slice(0, -move.length) : setup).trim();
  // Keep the entire sampling expression in the identity. Only allow local collection
  // reads, arithmetic and target logging here; never suppress an extra page action.
  const statements = sampling.split(/;\s*/).filter(Boolean);
  const sample = /^const (\w+) = await page\.evaluate\(\(\) => window\.\w+\(\)\)$/.exec(statements[0] ?? '');
  const select = /^const (\w+) = (\w+)(.*)\[\d+\]$/.exec(statements[1] ?? '');
  const sortCopy = /^\.slice\(\)\.sort\(\((\w+),\s*(\w+)\)\s*=>\s*\2\.(\w+)\s*-\s*\1\.\3\)$/;
  if (!sample || !select || select[1] !== target || select[2] !== sample[1]) return;
  if (select[3] && !sortCopy.test(select[3])) return;
  if (statements.length !== 2 && !(statements.length === 3 &&
    /^console\.log\('[\w -]+', JSON\.stringify\(\w+\)\)$/.test(statements[2]))) return;
  return { key: fingerprint(['click-check', script.scope, statements, metric.field, metric.element]), ...metric };
}

function resultMetric(code: string) {
  const match = /return await page\.evaluate\(\(\) => \(\{(\w+): document\.getElementById\((['"])([\w-]+)\2\)\.textContent\}\)\);?\s*$/.exec(code);
  return match && { field: match[1], element: match[3], offset: match.index };
}

function commandOutput(text: string): string {
  return text.replace(/\r\n/g, '\n')
    .replace(/^(\[exit code: \d+\]\n)\[process scope: (?:process-tree|process-group|cgroup-v2)\]\n/, '$1');
}

function browseOutput(script: BrowseScript, result: ToolResult) {
  if (result.status !== 'ok') return;
  const match = /^\[exit code: (\d+)\]\n--- stdout ---\ntab: ([\w-]+)\n\n([^\n]+)/.exec(commandOutput(result.output));
  if (!match || match[2] !== script.tab) return;
  let values: Record<string, unknown> = {};
  if (match[1] === '0' && match[3].startsWith('{')) {
    try { values = JSON.parse(match[3]); } catch { return; }
  }
  return { line: match[3], values };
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

function observation(call: ToolCall, result: ToolResult, script: BrowseScript | undefined): Observation | undefined {
  const output = commandOutput(result.output.trim());
  if (call.name === 'read_file' && result.status === 'ok' && typeof call.args.path === 'string') {
    return { key: fingerprint(['source', call.args.path]), sourceRead: true, outcome: fingerprint(output),
      label: evidenceExcerpt(call.args.path, 120), id: call.id };
  }
  const click = script && clickCheck(script);
  if (script && click) {
    const value = browseOutput(script, result)?.values[click.field];
    if (typeof value === 'string' || typeof value === 'number') {
      return { key: click.key, metric: fingerprint([script.scope, click.field, click.element]), outcome: fingerprint(String(value)), label: `mouse.click: ${click.field}=${evidenceExcerpt(String(value), 80)}`, id: call.id };
    }
  }
  const invocation = optionInvocation(call, true);
  const probe = pageProbe(script);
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
  private readonly diagnostics = new Map<string, string>();

  get compactEvidence(): string {
    return [...new Set([...this.diagnostics.values(), ...(this.pending?.output.split('\n') ?? [])])].join('\n');
  }

  private remember(script: BrowseScript, result: ToolResult) {
    const output = browseOutput(script, result);
    if (!output) return;
    const { line, values } = output;
    const metric = this.pending?.metric;
    // An alternative check may include both before and after. Compare the final
    // reading with the same visible field, including the recorded change of tactic.
    const after = values.after && typeof values.after === 'object' ? values.after as Record<string, unknown> : values;
    for (const match of script.code.matchAll(/(\w+):\s*document\.getElementById\((['"])([\w-]+)\2\)\.textContent/g)) {
      const value = after[match[1]];
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      const key = fingerprint([script.scope, match[1], match[3]]);
      const outcome = fingerprint(String(value));
      this.recent = this.recent.filter(row => {
        if (row?.metric !== key || row.outcome === outcome) return true;
        this.redirected.delete(row.key);
        return false;
      });
      if (metric?.key === key && metric.outcome !== outcome) this.pending = undefined;
    }
    const findings: string[] = [];
    for (const line of result.output.split('\n')) {
      for (const match of line.matchAll(/"[^"\\\n]{1,80}"\s*:\s*(?:"NaN"|NaN\b)/g)) findings.push(match[0]);
      if (/^args:\s.{0,180}\bundefined\b/.test(line)) findings.push(line);
    }
    if (line.startsWith('Error:')) findings.push(line.replace(/ \(at line .*$/, ''));
    if (script.code.includes('.dispatchEvent(') && Object.hasOwn(values, 'before') && values.before === values.after) {
      findings.push('dispatchEvent: before = after');
    }
    const check = clickCheck(script);
    if (check && ['number', 'string'].includes(typeof values[check.field])) findings.push(`mouse.click: ${check.field}=${values[check.field]}`);
    for (const finding of findings) {
      const label = evidenceExcerpt(finding, 240);
      if (!label) continue;
      const key = fingerprint([script.scope, label]);
      this.diagnostics.delete(key);
      this.diagnostics.set(key, `tab ${script.tab} (${result.callId}): ${label}`);
      if (this.diagnostics.size > windowSize) this.diagnostics.delete(this.diagnostics.keys().next().value!);
    }
  }
  private pending?: { output: string; tab?: string; path?: string;
    metric?: { key: string; field: string; outcome: string; clicked?: boolean } };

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
    const script = browseScript(call);
    if (result.status === 'not-executed' && result.output.startsWith(marker)) {
      const click = script && clickCheck(script);
      const last = click && this.recent.findLast(row => row?.key === click.key);
      const invocation = optionInvocation(call, false);
      this.pending = {
        output: result.output, metric: click && last?.metric ? { key: last.metric, field: click.field, outcome: last.outcome } : undefined,
        tab: script?.tab ?? invocation?.tab, path: typeof call.args.path === 'string' ? call.args.path : undefined,
      };
      for (const old of this.recent) if (old) this.redirected.add(old.key);
      return;
    }
    if (script) this.remember(script, result);
    if (this.pending && result.status === 'ok') {
      const sameTab = call.name === 'browse' && (this.pending.tab === undefined || this.pending.tab === String(call.args.tab));
      const metric = this.pending.metric;
      if (sameTab && metric && call.args.action === 'click') metric.clicked = true;
      let checkedTab = sameTab && ['snapshot', 'screenshot'].includes(String(call.args.action));
      if (checkedTab && metric) {
        // A new snapshot of the same unchanged counter is still a failed check.
        // For a visual-only receipt require a new native interaction on this tab first.
        const reading = new RegExp(`(?:^|[\\s{,])"?${metric.field}"?\\s*:\\s*"?(-?\\d+(?:\\.\\d+)?)"?(?=[\\s,}]|$)`, 'i').exec(result.output);
        checkedTab = reading ? fingerprint(reading[1]) !== metric.outcome : !!metric.clicked;
      }
      const checkedFile = call.name === 'read_file' && call.args.path === this.pending.path;
      const checkedTest = !this.pending.metric && call.name === 'run_command' && checkKey(call) && /^\[exit code: 0\]/.test(result.output);
      if (checkedTab && metric) {
        this.recent = this.recent.filter(row => {
          if (row?.metric !== metric.key) return true;
          this.redirected.delete(row.key);
          return false;
        });
      }
      if (checkedTab || checkedFile || checkedTest) this.pending = undefined;
    }
    if (result.status === 'ok' && ['edit_file', 'create_file'].includes(call.name)) {
      this.lastFile = { path: String(call.args.path), stamp: this.fileStamp(String(call.args.path)) };
      this.saved = evidenceExcerpt(String(call.args.path), 120) + (result.fileDigest ? ' ' + result.fileDigest.slice(0, 12) : '');
      this.recent = [];
      this.redirected.clear();
      return;
    }
    // A dispatched click still needs its outcome. Keep the previous failed attempts
    // available if the next snapshot confirms that the same counter did not change.
    if (this.pending?.metric && call.name === 'browse' && call.args.action === 'click') return;
    if (result.status === 'ok' && call.name === 'browse' && ['navigate', 'reload', 'click', 'fill'].includes(String(call.args.action))) {
      this.recent = [];
      this.redirected.clear();
      return;
    }
    const row = observation(call, result, script);
    const invocation = optionInvocation(call, true);
    if (!row && call.name === 'run_command' && result.status === 'ok' && typeof call.args.command === 'string'
      && !/^(?:(?:cat|ls|head|tail|sed -n|rg|grep|pwd|git status|browse execute --help)(?:[ \t]+[^;&|`$<>\n]+)*)$/u.test(call.args.command.trim())) {
      // An opaque shell command can edit sources outside the last native write.
      for (const item of this.recent) if (item?.shellCheck) this.redirected.delete(item.key);
      this.recent = this.recent.filter(item => !item?.shellCheck);
    }
    const key = row?.key ?? (script && clickCheck(script)?.key) ?? pageProbe(script)?.key ?? (invocation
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
    const script = browseScript(call);
    const probe = pageProbe(script);
    const optionKey = invocation && this.recent.some(row => row?.key === invocation.key) ? invocation.key : undefined;
    const click = script && clickCheck(script);
    const key = unchangedRead && call.name === 'read_file' ? fingerprint(['source', call.args.path])
      : click?.key ?? probe?.key ?? optionKey ?? checkKey(call);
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
    const operation = click ? 'mouse.click → ' + click.field : optionKey && invocation ? evidenceExcerpt([...invocation.prefix, invocation.flag].join(' '), 160)
      : evidenceExcerpt(String(call.args.command ?? call.name), 100);
    const interrupt = this.redirected.has(key);
    // One recovery for an alternating cycle, even when the next request chooses its other half.
    for (const old of this.recent) if (old) this.redirected.add(old.key);
    const next = click ? `直前の診断から入力値と渡し方を確認し、同じ画面の ${click.field} の変化を別の方法で検証する。`
      : unchangedRead ? unchangedRead : invocation?.tab || probe ? '専用の browse ツールで画面を確認し、表示された結果で検証する。'
      : '直前の診断を使い、原因を修正するか、別の手段で未確認の動作を確かめる。';
    const hints = click && script ? [...this.diagnostics.values()].filter(line => line.startsWith('tab ' + script.tab + ' ')).slice(-4) : [];
    const output = `${marker} ${operation} は未実行。同じ結果が続いた（${last.id}）: ${last.label}\n`
      + (this.saved ? `保存済み: ${this.saved}\n` : '') + (interrupt ? '立て直し後も進展がないため中断。再開地点: ' : '次の確認: ') + next + (hints.length ? '\n' + hints.join('\n') : '');
    const metric = click && last.metric ? { key: last.metric, field: click.field, outcome: last.outcome } : undefined;
    this.pending = { output, metric, tab: script?.tab ?? invocation?.tab, path: typeof call.args.path === 'string' ? call.args.path : undefined };
    return { interrupt, output };
  }
}

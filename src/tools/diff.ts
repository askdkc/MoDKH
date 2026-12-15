import { diff } from 'node:util';

export interface DiffLine {
  kind: 'context' | 'add' | 'del';
  text: string;
  noNewline?: boolean;
}

// Keep the final newline significant. A split line cannot itself contain LF.
function splitLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  else lines[lines.length - 1] += '\n';
  return lines;
}

function line(kind: DiffLine['kind'], text: string): DiffLine {
  return text.endsWith('\n') ? { kind, text: text.slice(0, -1), noNewline: true } : { kind, text };
}

// Bound the worst-case edit distance passed to Myers. For large rewrites,
// synchronize on matching lines in order. Every unmatched line stays visible.
function changedLines(a: string[], b: string[]): DiffLine[] {
  if (!a.length) return b.map(text => line('add', text));
  if (!b.length) return a.map(text => line('del', text));
  if (a.length + b.length <= 2048) {
    return diff(a, b).map(([op, text]) => line(op === 1 ? 'del' : op === -1 ? 'add' : 'context', text));
  }
  const out: DiffLine[] = [];
  const positions = new Map<string, number>();
  for (let j = b.length - 1; j >= 0; j--) positions.set(b[j], j);
  let j = 0;
  for (const text of a) {
    const match = text === b[j] ? j : positions.get(text);
    if (match === undefined || match < j) {
      out.push(line('del', text));
      continue;
    }
    while (j < match) out.push(line('add', b[j++]));
    out.push(line('context', b[j++]));
  }
  while (j < b.length) out.push(line('add', b[j++]));
  return out;
}

export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before), b = splitLines(after);
  const limit = Math.min(a.length, b.length);
  let start = 0, end = 0;
  while (start < limit && a[start] === b[start]) start++;
  while (end < limit - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const out: DiffLine[] = [];
  for (let i = 0; i < start; i++) out.push(line('context', a[i]));
  for (const entry of changedLines(a.slice(start, a.length - end), b.slice(start, b.length - end))) out.push(entry);
  for (let i = a.length - end; i < a.length; i++) out.push(line('context', a[i]));
  return out;
}

const CONTEXT = 2;

function hunks(lines: DiffLine[]) {
  const ranges: { start: number; end: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind === 'context') continue;
    const start = Math.max(0, i - CONTEXT);
    const end = Math.min(lines.length, i + CONTEXT + 1);
    const last = ranges.at(-1);
    if (last && start <= last.end) last.end = end;
    else ranges.push({ start, end });
  }
  return ranges;
}

function range(offset: number, length: number): string {
  return `${length ? offset + 1 : offset},${length}`;
}

export function renderDiff(title: string, before: string, after: string): string {
  const lines = diffLines(before, after);
  const parts = [`--- ${title}`, `+++ ${title}`];
  let added = 0, removed = 0;
  for (const { start, end } of hunks(lines)) {
    const from = start - added, to = start - removed;
    const header = parts.length;
    parts.push('');
    for (let i = start; i < end; i++) {
      const entry = lines[i];
      if (entry.kind === 'add') added++;
      if (entry.kind === 'del') removed++;
      parts.push((entry.kind === 'add' ? '+ ' : entry.kind === 'del' ? '- ' : '  ') + entry.text);
      if (entry.noNewline) parts.push('\\ No newline at end of file');
    }
    parts[header] = `@@ -${range(from, end - added - from)} +${range(to, end - removed - to)} @@`;
  }
  return parts.join('\n');
}

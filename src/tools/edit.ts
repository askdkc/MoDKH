import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { ToolError, type Tool, type ToolContext } from '../agent/types.ts';
import { resolveInRoot, assertRealInRoot } from './guard.ts';
import { publishEdit, readSnapshot, withParent } from './descriptor-file.ts';
import { renderDiff } from './diff.ts';
import { safeAnalysis } from './files.ts';

function requireString(v: unknown, name: string): string {
  if (typeof v !== 'string') {
    throw new ToolError('INVALID_ARGS', `${name} は文字列で指定する`);
  }
  return v;
}

/** 未作成部分も含む実際の作成先。等価な親ディレクトリの追加は対象変更にしない。 */
function creationTarget(root: string, abs: string): string {
  assertRealInRoot(root, abs);
  let probe = abs;
  for (;;) {
    try { return path.resolve(fs.realpathSync(probe), path.relative(probe, abs)); }
    catch (e) {
      const parent = path.dirname(probe);
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || parent === probe) throw e;
      probe = parent;
    }
  }
}

// ---------------------------------------------------------------------------
// create_file: 新規作成(既存は拒否)。承認ゲートに内容の差分を見せてから書く。
// ---------------------------------------------------------------------------

export const createFileTool: Tool = {
  name: 'create_file',
  description: '新しいファイルを作る(既存なら失敗)。content は全文。承認を得てから書き込む。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '作るファイル(ルート相対)' },
      content: { type: 'string', description: '書き込む全文' },
    },
    required: ['path', 'content'],
  },
  async execute(args, ctx) {
    const rel = requireString(args.path, 'path');
    const content = requireString(args.content, 'content');
    const abs = resolveInRoot(ctx.root, rel);
    if (fs.existsSync(abs)) {
      throw new ToolError('ALREADY_EXISTS', `既に存在する: ${rel}(edit_file を使う)`);
    }
    // 承認前は検査だけ行い、親ディレクトリも作らない。
    const approvedTarget = creationTarget(ctx.root, abs);
    const diff = renderDiff(rel, '', content);
    const ok = await ctx.approval.approve({
      kind: 'edit',
      title: `新規作成 ${rel}`,
      detail: diff,
      // The target was resolved and proven inside the root above.
      outsideWorkspace: false,
    });
    if (!ok) throw new ToolError('DENIED', `承認されなかったため書き込まない: ${rel}`);
    if (ctx.signal?.aborted) throw new ToolError('NOT_EXECUTED', '中断済みのため書き込まない');
    try {
      if (creationTarget(ctx.root, abs) !== approvedTarget || fs.existsSync(abs)) {
        throw new Error('作成先が変更されたか、既に存在する');
      }
    } catch (e) {
      throw new ToolError('NOT_EXECUTED', `承認後の作成先を確認できないため書き込まない: ${(e as Error).message}`);
    }
    let createdParent = false;
    try {
      const create = () => withParent(ctx.root, approvedTarget, true, (file, created) => {
        createdParent = created;
        if (creationTarget(ctx.root, abs) !== approvedTarget) throw new ToolError('NOT_EXECUTED', '作成先が変更された');
        fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx', flush: true });
      });
      ctx.recheck?.();
      if (ctx.writer) ctx.writer.publish(create); else create();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (createdParent) throw new ToolError('CREATE_CONFLICT', '親ディレクトリは作成したが、競合したファイルには書き込んでいない');
      throw new ToolError('NOT_EXECUTED', '同名ファイルが作成されたため書き込んでいない');
    }
    const notice = ctx.analyze ? await safeAnalysis(() => ctx.analyze!(abs, 'write')) : '';
    return { status: 'ok', fileDigest: createHash('sha256').update(content).digest('hex'),
      output: `${rel} を作成した(${Buffer.byteLength(content, 'utf8')}バイト)${notice ? `\n\n${notice}` : ''}` };
  },
};

const MAX_ADDITIONAL_EDITS = 31;
const replacementFields = {
  old_string: { type: 'string', minLength: 1, description: '置き換える対象(一意に一致すること)' },
  new_string: { type: 'string', description: '置き換え後の文字列' },
};

function replacement(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !Object.hasOwn(replacementFields, key))) {
    throw new ToolError('INVALID_ARGS', '各置換には old_string と new_string だけを指定する');
  }
  const row = value as Record<string, unknown>;
  const before = requireString(row.old_string, 'old_string');
  const after = requireString(row.new_string, 'new_string');
  if (!before) throw new ToolError('INVALID_ARGS', 'old_string は空にできない');
  return { before, after };
}

// All offsets refer to the same original. A replacement can never match text
// inserted by a sibling, and a failed precondition cannot leave a partial edit.
function applyReplacements(old: string, edits: ReturnType<typeof replacement>[]): string {
  const spans = edits.map(({ before, after }, index) => {
    const start = old.indexOf(before);
    const label = edits.length > 1 ? `置換${index + 1}: ` : '';
    if (start < 0) throw new ToolError('MATCH_MISSING', label + 'old_string が見つからない');
    const other = old.indexOf(before, start + 1);
    if (other >= 0) {
      const line = (at: number) => old.slice(0, at).split('\n').length;
      throw new ToolError('MATCH_AMBIGUOUS', label + `old_string が複数箇所で一致する（${line(start)}行目、${line(other)}行目など）。前後の行を含めて一意にしてください`);
    }
    return { start, end: start + before.length, after };
  }).sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let offset = 0;
  for (const span of spans) {
    if (span.start < offset) throw new ToolError('INVALID_ARGS', '置換範囲が重複している');
    parts.push(old.slice(offset, span.start), span.after);
    offset = span.end;
  }
  parts.push(old.slice(offset));
  return parts.join('');
}

export const editFileTool: Tool = {
  name: 'edit_file',
  description:
    'old_string と一致する部分を new_string で置き換える。一致は1回だけ(0回・複数回は失敗)。同じファイルの関連する変更は additional_edits でまとめ、全件の差分を承認後に一度で書き込む。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '編集するファイル(ルート相対)' },
      ...replacementFields,
      additional_edits: {
        type: 'array', maxItems: MAX_ADDITIONAL_EDITS,
        description: '同じ編集前の原文に対する追加の置換。各範囲は一意で重複不可。1件でも失敗すれば全件中止。',
        items: { type: 'object', properties: replacementFields, required: ['old_string', 'new_string'], additionalProperties: false },
      },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  async execute(args, ctx) {
    const rel = requireString(args.path, 'path');
    const extra = args.additional_edits === undefined ? [] : args.additional_edits;
    if (!Array.isArray(extra) || extra.length > MAX_ADDITIONAL_EDITS) {
      throw new ToolError('INVALID_ARGS', `additional_edits は最大${MAX_ADDITIONAL_EDITS}件の配列で指定する`);
    }
    const edits = [replacement({ old_string: args.old_string, new_string: args.new_string }), ...Array.from(extra, replacement)];
    const abs = resolveInRoot(ctx.root, rel);
    const approvedTarget = assertRealInRoot(ctx.root, abs);
    let snapshot: ReturnType<typeof readSnapshot>;
    try {
      snapshot = withParent(ctx.root, approvedTarget, false, file => readSnapshot(file));
    } catch {
      throw new ToolError('NOT_FOUND', `読めないファイル: ${rel}`);
    }
    const updated = applyReplacements(snapshot.content, edits);
    return replaceFileContents(rel, snapshot.content, updated, ctx, approvedTarget, snapshot);
  },
};

/** Apply a complete replacement with the same approval and stale-content checks as edit_file. */
export async function replaceFileContents(rel: string, old: string, updated: string, ctx: ToolContext,
  approvedTarget = assertRealInRoot(ctx.root, resolveInRoot(ctx.root, rel)),
  snapshot = withParent(ctx.root, approvedTarget, false, file => readSnapshot(file))) {
  if (snapshot.content !== old) throw new ToolError('NOT_EXECUTED', '編集前の内容が一致しません');
  const abs = resolveInRoot(ctx.root, rel);
  const diff = renderDiff(rel, old, updated);
  const ok = await ctx.approval.approve({
    kind: 'edit',
    title: `編集 ${rel}`,
    detail: diff,
    outsideWorkspace: false,
  });
  if (!ok) throw new ToolError('DENIED', `承認されなかったため書き込まない: ${rel}`);
  if (ctx.signal?.aborted) throw new ToolError('NOT_EXECUTED', '中断済みのため書き込まない');
  try {
    if (assertRealInRoot(ctx.root, abs) !== approvedTarget || !fs.existsSync(abs)) {
      throw new Error('承認待ちの間に対象が変更された');
    }
  } catch (e) {
    throw new ToolError('NOT_EXECUTED', `承認後の対象を確認できないため書き込まない: ${(e as Error).message}`);
  }
  const replace = () => withParent(ctx.root, approvedTarget, false, file => publishEdit(file, snapshot, updated, () => {
    if (ctx.signal?.aborted || assertRealInRoot(ctx.root, abs) !== approvedTarget) {
      throw new ToolError('NOT_EXECUTED', '対象の変更または中断を検出したため書き込まない');
    }
  }));
  ctx.recheck?.();
  if (ctx.writer) ctx.writer.publish(replace); else replace();
  const notice = ctx.analyze ? await safeAnalysis(() => ctx.analyze!(abs, 'write')) : '';
  return { status: 'ok' as const, fileDigest: createHash('sha256').update(updated).digest('hex'),
    output: `${rel} を編集した${notice ? `\n\n${notice}` : ''}` };
}

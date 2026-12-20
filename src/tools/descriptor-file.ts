// Adapted from askdkc/kiokuko-dsh e623d14c (MIT, see skills/kiokuko-dsh/LICENSE).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ToolError } from '../agent/types.ts';

function directoryPath(fd: number): string {
  if (process.platform === 'linux') return '/proc/self/fd/' + fd;
  if (process.platform === 'darwin') {
    const { dev, ino } = fs.fstatSync(fd, { bigint: true });
    return '/.vol/' + dev + '/' + ino;
  }
  throw new ToolError('UNSUPPORTED_CAPABILITY', 'ファイル操作の対象を固定できないOSです');
}

/** Walk an already canonical target from the workspace. Keep the parent open through publication. */
export function withParent<T>(root: string, target: string, create: boolean, action: (file: string, createdParent: boolean) => T): T {
  const base = fs.realpathSync(root);
  const relative = path.relative(base, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new ToolError('OUT_OF_ROOT', '作業ルート内のファイルを指定してください');
  }
  const parts = relative.split(path.sep);
  const name = parts.pop()!;
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let fd = fs.openSync(base, flags);
  let created = false;
  try {
    for (const part of parts) {
      const next = path.join(directoryPath(fd), part);
      if (create) {
        try { fs.mkdirSync(next); created = true; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      }
      const child = fs.openSync(next, flags);
      fs.closeSync(fd);
      fd = child;
    }
    return action(path.join(directoryPath(fd), name), created);
  } finally { fs.closeSync(fd); }
}

export function readSnapshot(file: string, maxBytes?: number) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new ToolError('READ_FAILED', '通常ファイルだけを読み取れます');
    if (maxBytes !== undefined && stat.size > maxBytes) throw new ToolError('READ_FAILED', '大きすぎるファイル');
    const size = Number(stat.size);
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== size) throw new ToolError('READ_FAILED', '読み取り中にサイズが変わりました');
    return { content: buffer.toString('utf8', 0, offset), mode: Number(stat.mode & 0o777n), id: stat.dev + '/' + stat.ino };
  } finally { fs.closeSync(fd); }
}

/** Stage a complete file beside the target. A hard-linked sibling keeps the original bytes. */
export function publishEdit(file: string, before: ReturnType<typeof readSnapshot>, content: string, validate: () => void): void {
  const temporary = path.join(path.dirname(file), '.modkh-' + randomUUID() + '.tmp');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fchmodSync(fd, before.mode);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    validate();
    const current = readSnapshot(file);
    if (current.id !== before.id || current.content !== before.content || current.mode !== before.mode) {
      throw new ToolError('NOT_EXECUTED', '承認待ちの間に対象が変更されたため書き込まない');
    }
    fs.accessSync(file, fs.constants.W_OK);
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    throw error;
  }
}

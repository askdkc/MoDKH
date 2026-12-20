// Adapted from askdkc/kiokuko-dsh 89a2ef11 (MIT, skills/kiokuko-dsh/LICENSE).
import { constants, type Stats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

export class AgenticReplayError extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.code = code }
}
export async function checkPrivatePath(target: string, directory: boolean): Promise<Stats> {
  const stat = await lstat(target)
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())
    || (process.getuid !== undefined && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
    throw new AgenticReplayError('unsafe_path')
  }
  return stat
}
export async function openPrivateFile(target: string) {
  const before = await checkPrivatePath(target, false)
  const handle = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  const after = await handle.stat()
  if (!after.isFile() || before.ino !== after.ino || before.dev !== after.dev) { await handle.close(); throw new AgenticReplayError('file_changed') }
  return handle
}
export async function readPrivateFile(target: string, limit: number): Promise<Buffer> {
  const handle = await openPrivateFile(target)
  try {
    const stat = await handle.stat()
    if (stat.size > limit) throw new AgenticReplayError('read_limit')
    const buffer = Buffer.alloc(Math.min(stat.size + 1, limit + 1))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== stat.size || (await handle.stat()).size !== stat.size) throw new AgenticReplayError('file_changed')
    return buffer.subarray(0, bytesRead)
  } finally { await handle.close() }
}

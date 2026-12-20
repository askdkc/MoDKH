// Adapted from askdkc/kiokuko-dsh 89a2ef11 (MIT, skills/kiokuko-dsh/LICENSE).
import { createHash } from 'node:crypto'
export const REVIEW_MODES = ['current', 'staged', 'unstaged'] as const
export type ReviewMode = typeof REVIEW_MODES[number]
export type DiffLayer = 'staged' | 'unstaged' | 'untracked'

export interface DiffHunk {
  id: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

export interface DiffFile {
  fileId: string
  layer: DiffLayer
  oldPath?: string
  newPath?: string
  displayPath: string
  kind: 'text' | 'binary' | 'symlink' | 'submodule' | 'mode' | 'conflict' | 'oversized' | 'excluded'
  reason?: string
  oldMode?: string
  newMode?: string
  oldDigest?: string
  newDigest?: string
  hunks: DiffHunk[]
  patch?: string
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export class DiffReviewError extends Error {
  readonly code: string
  constructor(code: string, _status: number) { super(code); this.code = code }
}

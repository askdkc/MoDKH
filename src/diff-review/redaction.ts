// Adapted from askdkc/kiokuko-dsh 89a2ef11 (MIT, skills/kiokuko-dsh/LICENSE).
import { findSecret } from '../memory/secrets.ts'
import type { DiffFile } from './schema.ts'

const SECRET_PATH = /(?:^|\/)(?:\.env(?:\.|$)|\.npmrc$|\.pypirc$|\.netrc$|\.ssh\/|\.aws\/|\.config\/gcloud\/|\.docker\/config\.json$|auth\.json$|id_(?:rsa|ed25519)|[^/]*\.(?:pem|p12|pfx|key|keystore|kdbx)$|credentials?(?:\.|$)|secrets?(?:\.|$))/iu
const GENERATED_PATH = /(?:^|\/)(?:node_modules|dist|build|coverage|\.next)\//u

function isSecretPath(path: string): boolean {
  return SECRET_PATH.test(path) || Boolean(findSecret(path))
}

export function exclusionReason(path: string, content?: string, oldPath?: string): string | undefined {
  if (isSecretPath(path) || (oldPath !== undefined && oldPath !== path && isSecretPath(oldPath))) return 'secret_path'
  if (GENERATED_PATH.test(path)) return 'generated_file'
  if (content !== undefined && findSecret(content)) return 'secret_content'
  return undefined
}

export function sanitizeFile(file: DiffFile): DiffFile {
  const reason = exclusionReason(file.newPath ?? file.oldPath ?? file.displayPath, file.patch, file.oldPath)
  if (reason === undefined) return file
  return {
    fileId: file.fileId, layer: file.layer, displayPath: reason === 'secret_path' ? '[excluded path]' : file.displayPath,
    kind: 'excluded', reason, hunks: [],
  }
}

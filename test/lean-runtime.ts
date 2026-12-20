import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// CLI fixtures run in disposable workspaces. Share only the installed toolchain,
// so the CLI has to find it from --cwd just as it does after installation.
export function mountTestLean(root: string): void {
  const home = fileURLToPath(new URL('../.modkh/elan', import.meta.url));
  if (!fs.existsSync(path.join(home, 'bin', 'lean'))) {
    throw new Error('Lean が必要です。npm run lean:install で導入してください。');
  }
  fs.mkdirSync(path.join(root, '.modkh'), { recursive: true });
  fs.symlinkSync(home, path.join(root, '.modkh', 'elan'), 'dir');
}

import { execFileSync } from 'node:child_process';

if (process.platform === 'darwin' && process.arch === 'arm64') {
  execFileSync(process.execPath, ['scripts/build-policies.mjs', '--mac'], { stdio: 'inherit' });
}

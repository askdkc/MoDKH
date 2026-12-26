import { fileURLToPath } from 'node:url';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative } from 'node:path';
import { ToolError } from '../agent/types.ts';

export function isolationEnabled() {
  return process.env.MODKH_POLICY !== undefined || process.env.MODKH_SANDBOX !== undefined;
}

export interface Launch { file: string; args: string[]; env: NodeJS.ProcessEnv }
function unavailable(): never { throw new ToolError('NOT_EXECUTED', 'OS isolation unavailable'); }

/** Read-only inputs, no inherited credentials or host network. The supervisor stays outside. */
export function isolatedLaunch(directory: string, file: string, args: string[]): Launch {
  const root = realpathSync(directory);
  if (root === '/' || /["\\\p{Cc}]/u.test(root) || !isAbsolute(file)) unavailable();
  const mode = process.env.MODKH_SANDBOX ?? 'native';
  const nodeBin = dirname(realpathSync(process.execPath));
  const env = { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:' + nodeBin, LANG: 'C.UTF-8', HOME: root,
    TMPDIR: '/tmp', OPENSSL_CONF: '/dev/null' };
  let launch: Launch;
  if (mode === 'native' && process.platform === 'darwin') {
    // Same allow-list approach as kiokuko-dsh's protected Lisp host. No writable project mount.
    const runtime = [nodeBin, '/usr/bin', '/bin', '/usr/lib', '/usr/share', '/System/Library', '/System/Cryptexes/OS',
      '/System/Volumes/Preboot/Cryptexes/OS', '/opt/homebrew/bin', '/opt/homebrew/Cellar',
      '/opt/homebrew/lib', '/opt/homebrew/opt', '/usr/local/bin', '/usr/local/lib', '/usr/local/Cellar', root];
    const profile = `(version 1) (deny default)
      (allow process-fork process-exec sysctl-read dynamic-code-generation)
      (allow signal (target self))
      (allow file-read-metadata) (allow file-read-data (literal "/"))
      (allow file-read* file-map-executable ${runtime.map(p => '(subpath "' + p + '")').join(' ')})
      (allow file-read* file-write* (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))`;
    launch = { file: '/usr/bin/sandbox-exec', args: ['-p', profile, file, ...args], env };
  } else if (mode === 'native' && process.platform === 'linux') {
    const extra = nodeBin.startsWith('/usr/') ? [] : [nodeBin];
    const mounts = [...extra, '/usr', '/bin', '/lib', '/lib64', '/etc/ld.so.cache', root]
      .filter(p => existsSync(p)).flatMap(p => ['--ro-bind', p, p]);
    if (!existsSync('/usr/bin/bwrap')) unavailable();
    const helper = fileURLToPath(new URL('../../scripts/linux-sandbox.mjs', import.meta.url));
    launch = { file: process.execPath, args: [helper, '--unshare-all', '--die-with-parent', '--new-session',
      '--cap-drop', 'ALL', '--clearenv', ...Object.entries(env).flatMap(([k,v]) => ['--setenv', k, v]),
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', ...mounts, '--chdir', root, '--', file, ...args], env };
  } else if (mode === 'vm') {
    // Use the operator's dedicated Linux VM. Never pull a tag or pass host credentials into the guest.
    const image = process.env.MODKH_VM_IMAGE ?? '';
    const docker = process.env.MODKH_VM_DOCKER ?? '';
    if (!/^sha256:[a-f0-9]{64}$/.test(image) || !isAbsolute(docker) || root.includes(',')) unavailable();
    launch = { file: docker, args: ['run', '--pull=never', '--rm', '--read-only', '--network=none',
      '--pids-limit=128', '--cpus=2', '--memory=1g', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user=' + (process.getuid?.() || 65534) + ':' + (process.getgid?.() || 65534), '--tmpfs=/tmp:rw,nosuid,nodev,size=64m',
      '--mount', 'type=bind,src=' + root + ',dst=/workspace,readonly', '--workdir=/workspace',
      '--entrypoint', '/usr/bin/timeout', image, '-k', '2s', '30s', file, ...args], env: { PATH: env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST } };
  } else unavailable();
  try { accessSync(launch.file, constants.X_OK); } catch { unavailable(); }
  return launch;
}

export function outsideWorkspace(root: string, file: string) {
  const rel = relative(realpathSync(root), realpathSync(file));
  return rel === '..' || rel.startsWith('../') || isAbsolute(rel);
}

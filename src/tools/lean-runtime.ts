import fs from 'node:fs';
import path from 'node:path';

export const leanInstallHint = '後鬼の Lean が未導入です。このチャットで /lean install を実行してください。導入後は再起動せずに使えます。';
export const leanPathError = '--lean で指定した実行ファイルを確認できません。指定したパスを確認してください。';

export interface LeanRuntime {
  command: string;
  env: NodeJS.ProcessEnv;
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}

export function elanHome(root: string): string {
  return path.resolve(root, '.modkh', 'elan');
}

export function toolchainDir(home: string, toolchain: string): string {
  return path.join(home, 'toolchains', toolchain.replace('/', '--').replace(':', '---'));
}

export function installedElan(root: string) {
  const home = elanHome(root);
  const command = path.join(home, 'bin', 'lean');
  if (!executable(command)) return;
  const settings = path.join(home, 'settings.toml');
  try {
    const stat = fs.lstatSync(settings);
    if (!stat.isFile() || stat.size > 64 * 1024) return;
    const toolchain = /^default_toolchain\s*=\s*"(leanprover\/lean4:v\d+\.\d+\.\d+(?:-rc\d+)?)"\s*$/m
      .exec(fs.readFileSync(settings, 'utf8'))?.[1];
    if (!toolchain) return;
    return { command, env: { ELAN_HOME: home, ELAN_TOOLCHAIN: toolchain } };
  } catch { return; }
}

/** Resolve without launching a workspace program or asking elan to download anything.
 * Keep the stable shim and carry the selected toolchain into the isolated proof directory. */
export function findLean(root: string, explicit?: string): LeanRuntime | undefined {
  const home = elanHome(root);
  const command = path.join(home, 'bin', 'lean');
  if (explicit !== undefined && path.resolve(explicit) !== command) {
    const selected = path.resolve(explicit);
    return executable(selected) ? { command: selected, env: {} } : undefined;
  }
  const runtime = installedElan(root);
  if (!runtime) return;
  const installed = path.join(toolchainDir(home, runtime.env.ELAN_TOOLCHAIN), 'bin', 'lean');
  return executable(installed) ? runtime : undefined;
}

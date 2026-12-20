import fs from 'node:fs';
import path from 'node:path';
import { executeBounded, privateEnvironment, sha256, temporaryDirectory } from '../lisp/runtime.ts';
import { elanHome, findLean, installedElan, leanInstallHint, leanPathError, toolchainDir, type LeanRuntime } from '../tools/lean-runtime.ts';
import { displayText } from './shell-display.ts';
import type { ChatTerminal } from './terminal.ts';
import { ensureWorkspaceIgnores } from './workspace-ignore.ts';

const TOOLCHAIN = 'leanprover/lean4:v4.36.0';
// Official elan v4.4.0 release assets. Verify before extracting or running the installer.
const assets: Record<string, [string, string]> = {
  'darwin-arm64': ['aarch64-apple-darwin', '27af24edeace839730e8c9119783f12d5f694327d4771605021ca09db1ab0a87'],
  'darwin-x64': ['x86_64-apple-darwin', 'a5123096d662216ceaf69d68d6bbabb118c024d20d270bf0d639a830dd4ff97e'],
  'linux-arm64': ['aarch64-unknown-linux-gnu', '45cde3006f82f98804c94cf2ca4949d117060a5f3cc8afa62f523759947ee21f'],
  'linux-x64': ['x86_64-unknown-linux-gnu', '0e8250aa2be86c7af929ade68db617af9edc8b9ccf6eaf5ece228250d0d032e2'],
};

async function checked(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, timeoutMs: number) {
  const result = await executeBounded(command, args, { cwd, env, signal, timeoutMs, inputDigest: '',
    outputOverflow: 'tail', maxOutputBytes: 8192 });
  if (result.state !== 'exited' || result.exitCode !== 0 || result.cleanup !== 'settled') {
    throw new Error(`${path.basename(command)} の実行に失敗しました（${result.state}）\n${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

async function version(runtime: LeanRuntime, signal: AbortSignal): Promise<string> {
  const dir = temporaryDirectory('modkh-lean-version-');
  try {
    const output = await checked(runtime.command, ['--version'], dir, { ...privateEnvironment(dir), ...runtime.env }, signal, 15000);
    if (!/^Lean \(version 4\./.test(output)) throw new Error('Lean 4 の起動を確認できません');
    return output.split('\n')[0];
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function install(root: string, signal: AbortSignal, write: (text: string) => void): Promise<void> {
  const asset = assets[process.platform + '-' + process.arch];
  if (!asset) throw new Error('Lean の自動導入は macOS と Linux の arm64 / x64 に対応しています');
  const [target, digest] = asset;
  const home = elanHome(root);
  const parent = path.dirname(home);
  if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()
    || fs.lstatSync(home, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('シンボリックリンクへの Lean の導入はできません');
  }
  const existing = fs.existsSync(home) && fs.readdirSync(home).length > 0;
  const configured = installedElan(root);
  const toolchain = configured?.env.ELAN_TOOLCHAIN ?? TOOLCHAIN;
  const targetDir = toolchainDir(home, toolchain);
  if (existing && (!configured || fs.lstatSync(targetDir, { throwIfNoEntry: false })
    || fs.lstatSync(path.dirname(targetDir), { throwIfNoEntry: false })?.isSymbolicLink())) {
    throw new Error('既存の .modkh/elan が不完全です。内容を保持しました。');
  }
  ensureWorkspaceIgnores(root);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(parent, 'lean-install-'));
  write(`後鬼用の ${toolchain} を ${home} に導入しています…\n`);
  try {
    const stagedHome = elanHome(stage);
    const env = { ...privateEnvironment(stage), ELAN_HOME: stagedHome };
    const url = `https://github.com/leanprover/elan/releases/download/v4.4.0/elan-${target}.tar.gz`;
    await checked('/usr/bin/curl', ['-q', '--fail', '--silent', '--show-error', '--location', '--proto', '=https',
      '--max-filesize', '8388608', '--retry', '2', '--output', 'elan.tar.gz', url], stage, env, signal, 120000);
    if (sha256(fs.readFileSync(path.join(stage, 'elan.tar.gz'))) !== digest) throw new Error('elan の SHA-256 が一致しません');
    await checked('/usr/bin/tar', ['-xzf', 'elan.tar.gz', 'elan-init'], stage, env, signal, 30000);
    await checked(path.join(stage, 'elan-init'), ['-y', '--no-modify-path', '--default-toolchain', toolchain],
      stage, env, signal, 30000);
    // elan-init sets the default but defers downloading Lean until first use.
    await checked(path.join(stagedHome, 'bin', 'elan'), ['toolchain', 'install', toolchain], stage, env, signal, 1200000);
    const runtime = findLean(stage);
    if (!runtime) throw new Error('elan が Lean を導入できませんでした');
    await version(runtime, signal);
    signal.throwIfAborted();
    if (findLean(root)) return;
    if (existing) {
      // elan-init alone creates a valid home without a compiler. Add only the missing toolchain.
      fs.mkdirSync(path.dirname(targetDir), { recursive: true, mode: 0o700 });
      if (fs.lstatSync(path.dirname(targetDir)).isSymbolicLink()) throw new Error('ツールチェーンの保存先が変更されました');
      fs.renameSync(toolchainDir(stagedHome, toolchain), targetDir);
      return;
    }
    // The installer generates an absolute path to its staging directory. The CLI never sources this file.
    const quoted = "'" + home.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(path.join(stagedHome, 'env'), 'export ELAN_HOME=' + quoted + '\nexport PATH="$ELAN_HOME/bin:$PATH"\n');
    fs.renameSync(stagedHome, home);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

export async function runLeanCommand(action: string, root: string, chat?: Pick<ChatTerminal, 'write' | 'setActivity'>, explicit?: string): Promise<void> {
  if (!['install', 'status'].includes(action)) {
    if (chat) { chat.write('使い方　/lean install で導入、/lean status で確認\n'); return; }
    throw new Error('使い方　modkh lean install | status [--cwd DIR]');
  }
  const write = (text: string) => { if (chat) chat.write(displayText(text)); else process.stdout.write(text); };
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  try {
    let runtime = findLean(root, action === 'status' ? explicit : undefined);
    if (!runtime && action === 'install') {
      chat?.setActivity?.('後鬼の Lean を導入中… Ctrl+C で中止', 'hint');
      await install(root, controller.signal, write);
      runtime = findLean(root);
    }
    if (!runtime) {
      if (chat) { write((explicit !== undefined ? leanPathError : leanInstallHint) + '\n'); return; }
      throw new Error('後鬼の Lean が未導入です。modkh lean install または modkh --install-lean で導入してください。');
    }
    const info = await version(runtime, controller.signal);
    write('後鬼　' + info + '\n' + runtime.command + '\n');
    if (chat && action === 'install') {
      write(explicit === undefined ? 'このまま後鬼を使えます。\n' : 'このセッションでは起動時の --lean 指定が優先されます。\n');
    }
  } catch (error) {
    if (!chat) throw error;
    write(controller.signal.aborted ? 'Lean の操作を中止しました。\n'
      : 'Lean の' + (action === 'install' ? '導入' : '確認') + 'に失敗しました。' + (error as Error).message + '\n');
  } finally {
    process.off('SIGINT', stop);
    chat?.setActivity?.(null);
  }
}

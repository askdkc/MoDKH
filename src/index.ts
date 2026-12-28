#!/usr/bin/env node
// modkh — MoDKH (Mixture of DKH)

import { argumentRoles, macDirectory } from './mac.ts';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_VERSION } from './version.ts';

const VERSION = APP_VERSION;

const HELP = `modkh ${VERSION} — MoDKH (Mixture of DKH)

使い方:
  modkh [--model <provider>/<model>] [--cwd <dir>] [--resume <id>] [--base-url <url>] [--apikey <key>]
      (対話ハーネスを開く。言語別の調査担当は /agents で確認)
  modkh chat --model <provider>/<model> [--cwd <dir>] [--resume <id>] [--base-url <url>] [--apikey <key>]
  modkh --resume <id> --saved-results            保存済みの資料から回答・レポートを仕上げる
  modkh chat --lisp-config agents.lisp --trust-lisp-sha256 SHA256 [--sbcl PATH] [--verification-isolation required|integrity-only]
      [--routing auto] [--lean PATH] [--stateright PATH]
      [--lean-contract FILE.lean --lean-theorem NAME]
  modkh auth login chatgpt
  modkh queue submit|bind|work|resume|cancel|reconcile|status|history|stop|restart [--id KEY] [--plan FILE] [--cwd DIR]
  modkh control status | stop | resume | revoke <agent-id> | acknowledge <worker-id>
  modkh session list
  modkh plugin list | add <directory> | enable <id> | disable <id> | remove <id>
  modkh stateright install | status
  modkh lean install | status [--cwd DIR]      後鬼の Lean を .modkh/elan に導入・確認
  modkh [--cwd DIR] --install-lean             未導入なら Lean を導入してチャット開始
  modkh language status | install [--detected] | retry <id> | update

対話中のコマンド:
  /lean install | status                       後鬼の Lean を導入・確認（再起動不要）
  /compact                                     保存済みの履歴をローカルで圧縮
  /connect                                     検索できるプロバイダー一覧
  /connect openai                              ChatGPT OAuth / APIキーを選択
  /connect chatgpt                             ブラウザで ChatGPT 認証
  /connect opencode                            OpenCode Zen のモデル選択
  /connect opencode-go                         OpenCode Go のモデル選択(同じ OPENCODE_API_KEY)
  /connect local-llm                           Local LLM のURL・任意のAPIキーを入力
  /connect ollama                              Ollama Local のモデル選択
  /connect ollama-cloud                        Ollama Cloud の認証・モデル選択
  /agents                                      子エージェント一覧
  /agents run [ID] [依頼]                       子を選んで限定した仕事を委譲
  /models [検索語]                             接続先からモデル一覧を取得して選択
  /reasoning [レベル] [--save]                  推論レベル off/minimal/low/medium/high/max(既定は前回保存値)
  /connect <provider>/<model> [--base-url <url>]   モデルをその場で接続(AI API / chatgpt / fixed)

接続先:
  fixed/scripted                              固定応答モデル(オフライン検証用)
  openai|anthropic|google|deepseek/<model>    AI SDK アダプター
  opencode|opencode-go/<model>                OpenCode Zen / Go(同じ OPENCODE_API_KEY)
  openrouter|infron|ollama|hermes/<model>     OpenAI互換アダプター
  ollama-cloud/<model>                        Ollama Cloud (OLLAMA_API_KEY)
  groq|xai|lmstudio/<model>                    既存の互換アダプター
  compatible/<model> --base-url <url>         任意のOpenAI互換URL
  chatgpt/<model>                             Sign in with ChatGPT(/connect で認証可能)

モデル一覧は固定値を持たず、/connect と /models のたびに各プロバイダーの一覧APIから取得する。
取得できないときは理由を表示し、モデルIDの直接入力を案内する(古い一覧へのフォールバックはしない)。

--apikey <key> は起動時の接続先に使う。省略すると保存済みキーや環境変数から読む(例: OPENAI_API_KEY, ANTHROPIC_API_KEY,
GOOGLE_GENERATIVE_AI_API_KEY, DEEPSEEK_API_KEY, OPENCODE_API_KEY, OPENROUTER_API_KEY,
INFRON_API_KEY, HERMES_API_KEY, OLLAMA_API_KEY, GROQ_API_KEY, XAI_API_KEY)。
OPENCODE_API_KEY は OpenCode Zen と Go の両方で使う(片方の入力で両方に接続できる)。
接続先URLの差し替え: OPENCODE_BASE_URL (Zen) / OPENCODE_GO_BASE_URL (Go)。

TTYではMODKHロゴ・コマンド補完・検索メニューを表示。↑↓/Enterで選択、Escで戻る。
出力は通常のスクリーンバッファに流れるので、端末のスクロール(マウスホイール等)で履歴を辿れる。
各セッションの記録はワークスペースの .modkh/sessions/<id>.md にも保存される(.git があるワークスペースでは .gitignore に .modkh/ と .agenticreplay/ を追加する)。
timeoutMs(既定600000=10分)は応答の無通信時間の上限。config.json で 5000〜1800000 ms に変更できる。
MODKH_PLAIN=1 modkh で行入力モード(スクリーンリーダー向け)。NO_COLORで色を無効化。
`;

export interface ParsedInvocation {
  cmd: string;
  args: Record<string, string | undefined>;
}

function portableRoles(argv: readonly string[]): string[] {
  const roles: string[] = [];
  let command = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--');
    if (arg === '--help' || arg === '-h') roles.push('help');
    else if (arg === '--version' || arg === '-v') roles.push('version');
    else if (arg === '--install-lean') roles.push('install-lean');
    else if (arg.startsWith('--apikey=')) roles.push('attached');
    else if (arg.startsWith('--')) {
      if (arg === '--apikey') roles.push(value ? 'key' : 'missing');
      else roles.push(value ? 'pair' : 'flag');
      if (value) i++;
    } else {
      roles.push(command ? 'positional' : 'command');
      command = true;
    }
  }
  return roles;
}

export function parseInvocation(argv: readonly string[]): ParsedInvocation {
  const roles = macDirectory ? argumentRoles(argv) : portableRoles(argv);
  const args: Record<string, string | undefined> = {};
  const positional: string[] = [];
  let cmd = 'chat';
  let i = 0;
  for (const role of roles) {
    const arg = argv[i++];
    switch (role) {
      case 'help': case 'version': case 'install-lean': args[role] = 'true'; break;
      case 'key': case 'attached': case 'missing': {
        const key = role === 'key' ? argv[i++] : arg.slice('--apikey='.length);
        if (!key?.trim()) throw Error('--apikey に API キーを指定してください');
        args.apikey = key.trim();
        break;
      }
      case 'flag': args[arg.slice(2)] = 'true'; break;
      case 'pair': args[arg.slice(2)] = argv[i++]; break;
      case 'command': cmd = arg; break;
      case 'positional': positional.push(arg); break;
      default: throw Error('不明な引数の種類です');
    }
  }
  if (i !== argv.length) throw Error('引数の解析に失敗しました');
  args['@positional'] = positional.join(' ');
  return { cmd, args };
}

export function main(argv: readonly string[]): void {
  let invocation: ParsedInvocation;
  try { invocation = parseInvocation(argv); }
  catch (e) {
    process.stderr.write(`エラー: ${(e as Error).message}\n`);
    process.exitCode = 1;
    return;
  }
  const { cmd, args } = invocation;
  if (args['help'] === 'true') {
    process.stdout.write(HELP);
    return;
  }
  if (args['version'] === 'true') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  void dispatch(cmd, args, argv);
}

async function dispatch(cmd: string, args: Record<string, string | undefined>, argv: readonly string[]): Promise<void> {
  try {
    if (cmd === 'queue') {
      const { queueCommand } = await import('./scheduler/worker.ts');
      process.stdout.write(JSON.stringify(await queueCommand(args)) + '\n');
      return;
    }
    if (cmd === 'control') {
      const unknown = Object.keys(args).find(key => !['@positional', 'cwd'].includes(key));
      if (unknown) throw Error('Unknown control option: --' + unknown);
      const { Control } = await import('./policy/control.ts');
      const control = new Control();
      try {
        const [action, id, ...extra] = (args['@positional'] ?? '').split(' ');
        if (extra.length || !['stop','status','resume','revoke','acknowledge'].includes(action) ||
            Boolean(id) !== ['revoke','acknowledge'].includes(action)) throw Error('Invalid control command');
        if (action === 'revoke') control.revoke(id);
        const state = action === 'acknowledge' ? control.acknowledge(id) : control.command(action);
        process.stdout.write(JSON.stringify(state) + '\n');
      } finally { control.db.close(); }
      return;
    }
    if (cmd === 'chat') {
      const { recordChat, formatRecordingDiagnostic } = await import('./cli/agenticreplay.ts');
      if (process.env.MODKH_AGENTICREPLAY_LAUNCH_CWD && process.env.MODKH_AGENTICREPLAY_APIKEY) {
        args.apikey ??= process.env.MODKH_AGENTICREPLAY_APIKEY;
        delete process.env.MODKH_AGENTICREPLAY_APIKEY;
      }
      const recorded = await recordChat(fileURLToPath(import.meta.url), argv, args);
      if (recorded !== undefined) {
        process.exitCode = recorded.exitCode;
        // The conversation's exit code says nothing about whether the recording is whole.
        // Report that separately, once, and only when it actually fell short.
        const diagnostic = recorded.recording ? formatRecordingDiagnostic(recorded.recording) : undefined;
        if (diagnostic) process.stderr.write(diagnostic);
        return;
      }
    }
    // The recorder wrapper returns above. Watch the actual CLI PID, even if it is killed.
    if (process.platform === 'darwin') {
      const helper = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], {
        detached: true, stdio: ['ignore', 'ignore', 'inherit'],
      });
      helper.once('error', error => process.stderr.write(`自動スリープを抑止できません: ${error.message}\n`));
      helper.unref();
    }
    if (cmd === 'chat') {
      const { runChat } = await import('./cli/chat.ts');
      await runChat({ args });
      return;
    }
    if (cmd === 'lean') {
      const { runLeanCommand } = await import('./cli/lean.ts');
      await runLeanCommand(args['@positional'] || 'status', args.cwd ?? process.cwd());
      return;
    }
    if (cmd === 'stateright') {
      const { runStaterightCommand } = await import('./cli/stateright.ts');
      await runStaterightCommand(args['@positional'] ?? 'status');
      return;
    }
    if (cmd === 'language') {
      const { runLanguageCommand } = await import('./cli/language.ts');
      await runLanguageCommand(args['@positional'] ?? '', process.cwd());
      return;
    }
    if (cmd === 'plugin') {
      const { runPluginCommand } = await import('./cli/plugins.ts');
      await runPluginCommand(args['@positional'] ?? '');
      return;
    }
    if (cmd === 'auth') {
      if (args['@positional'] !== 'login chatgpt') {
        process.stderr.write('使い方: modkh auth login chatgpt\n');
        process.exit(1);
      }
      const { loginChatGpt } = await import('./model/chatgpt/login.ts');
      await loginChatGpt();
      process.stdout.write('ログインしました(トークンはハーネス専用の保存先に保存済み)。\n');
      return;
    }
    if (cmd === 'session') {
      const { SessionStore } = await import('./session/store.ts');
      if (args['@positional'] === 'list') {
        const list = new SessionStore().list();
        if (list.length === 0) {
          process.stdout.write('セッションはまだありません。\n');
          return;
        }
        for (const s of list) {
          process.stdout.write(`${s.id}  ${s.status.padEnd(11)}  ${s.createdAt}  ${s.model}  ${s.cwd}\n`);
        }
        return;
      }
      process.stderr.write('使い方: modkh session list\n');
      process.exit(1);
    }
    process.stderr.write(`不明なコマンド: ${cmd}\n\n${HELP}`);
    process.exit(1);
  } catch (e) {
    process.stderr.write(`エラー: ${(e as Error).message}\n`);
    process.exit(1);
  }
}

// 直接起動されたときだけ main を走らせる(import された場合は副作用なし)。
// realpath で比較する(/tmp のようなシンボリックリンク経由の起動に対応)。
const entryArg = process.argv[1];
let isMainModule = false;
if (entryArg !== undefined) {
  try {
    isMainModule = fs.realpathSync(entryArg) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    isMainModule = false;
  }
}
if (isMainModule) main(process.argv.slice(2));

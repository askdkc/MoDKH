# 依存パッケージとLisp環境

## 必須・任意の区別

| 用途 | 必要なもの |
|---|---|
| MoDKHの起動・ビルド | Node.js（package.jsonのengines準拠）、npm。ソース取得にはGit |
| npm依存 | `npm ci` でpackage-lock.jsonどおりに導入。個別のグローバル導入は不要 |
| Lisp担当設定・補助構文診断 | SBCL。ASDF/QuicklispやLSPは設定評価には不要 |
| CL-LSPの構築 | Cコンパイラ、make、tar/bzip2、Git、HTTPS接続。専用領域へRoswell、SBCL、ASDFとaskdkc/cl-lspを導入。Lisp依存はCL-LSPに同梱 |
| 導入時のHTTPS通信 | curl、CA証明書。CL-LSP用のOpenSSL設定やQlotは不要 |
| 前鬼（Stateright） | 導入時にRust/Cargo。`modkh stateright install`。通常のMoDKH起動には不要 |
| 後鬼（Lean） | チャットの `/lean install` で作業ルートの `.modkh/elan` に導入。初回に curl、tar、HTTPS 接続が必要 |
| 文法WASMの再構築 | Tree-sitter CLIとEmscripten。通常buildは同梱用の既存WASMをコピーするため不要 |

npmの直接依存はAI SDK（`ai`、`@ai-sdk/anthropic`、`deepseek`、`google`、`openai`、`openai-compatible`）、`vscode-jsonrpc`、`web-tree-sitter`。開発依存はTypeScript、`@types/node`、`tree-sitter-wasms`です。正確な一覧は[package.json](../package.json)、解決済み推移依存は[package-lock.json](../package-lock.json)を参照してください。

## macOS

```sh
# 未導入の場合のみ
xcode-select --install
brew install node git sbcl curl ca-certificates

# Roswellを手動で使う場合のみ
brew install roswell

# 文法をソースから再構築する開発者のみ
brew install emscripten tree-sitter-cli
```

`cc`・`make`はCommand Line Tools、`tar`・`bzip2`はOSのものを使います。既存のSBCLやQuicklispが動作するなら、削除・再導入する必要はありません。

## Arch Linux

```sh
sudo pacman -Syu --needed base-devel nodejs npm git sbcl curl ca-certificates tar bzip2

# Roswellを手動で使う場合のみ
sudo pacman -S --needed roswell

# 文法をソースから再構築する開発者のみ
sudo pacman -S --needed emscripten tree-sitter-cli
```

上記はArch Linuxの公式パッケージ向けです。Linuxの実CL-LSP・隔離機構をこのREADME更新で実機検証したものではありません。

## Common Lisp

MoDKHは [askdkc/cl-lsp](https://github.com/askdkc/cl-lsp) を専用領域に導入します。同梱の `vendor/` とheadless installerを使用し、別のLem・Qlot・OpenSSL設定は不要です。取得revisionと同梱ソース一覧のdigestを記録し、LSPの初期化・同期・定義応答を確認します。

手動で管理する場合のみ、次を実行します（`~/.roswell` を更新します）。

```sh
ros install askdkc/cl-lsp
~/.roswell/bin/cl-lsp --help
```

Roswellが既存checkoutを再利用して古いコードを読む場合は、そのcheckoutを更新してから再導入します。MoDKHの自動導入は新しい専用checkoutを取得します。

既に動くCL-LSPがある場合は `~/.config/modkh/config.json` の既存設定に次を統合します。

```json
{
  "language": {
    "autoInstall": false,
    "servers": {
      "commonlisp": { "command": "/absolute/path/to/cl-lsp", "args": [] }
    }
  }
}
```

`autoInstall: false` は全言語の自動導入を止めます。CL-MCP-Serverの `run-server.lisp` はMCP用なので、このLSP設定の実行ファイルには指定しません。

## その他の言語・形式検証

必要な言語だけ準備してください。対象プロジェクト自体の依存は、そのプロジェクトの通常の手順で導入します。

| 対象 | MoDKHが使うパッケージ・実行ファイル |
|---|---|
| JS / TS / TSX | `typescript-language-server`、`typescript`（専用npm prefixへ自動導入） |
| Svelte | `svelte-language-server`（自動導入） |
| HTML / CSS | `vscode-langservers-extracted`（自動導入） |
| Tailwind CSS | `@tailwindcss/language-server`（自動導入）、対象側のTailwind設定・依存 |
| Python | `basedpyright`（自動導入）、対象側のPython環境 |
| PHP | PHPantom（対応releaseの自動導入経路あり）、対象側のPHP/Composer依存 |
| Rust | Rust toolchainと `rust-analyzer`（ホスト側で準備） |
| C / C++ | LLVMの `clangd`、対象側のヘッダー・ビルド情報 |
| Ruby | Rubyと `ruby-lsp` gem（ホスト側で準備） |
| Swift | Swift toolchainの `sourcekit-lsp`。macOSではXcodeのtoolchainも利用可能 |

前鬼は `modkh stateright install` で導入します。導入済みなら通常起動で自動登録されます。Java/TLCは不要です。[導入・モデル形式](stateright.md)を参照してください。ソースからテストする開発者もRust/Cargoが必要です（`npm test` が検証器をビルドします）。

### 後鬼の Lean

MoDKH のチャットで `/lean install` を実行すると、未導入の Lean を準備します。モデル未接続でも実行でき、完了後は同じセッションで後鬼を呼べます。`/lean` または `/lean status` で確認できます。

起動時に導入する場合は `modkh --install-lean` を使います。導入先は現在のディレクトリ、または `--cwd DIR` で指定したディレクトリの `.modkh/elan` です。チャットを起動せずに導入・確認する場合は次を実行します。

```sh
modkh lean install
modkh lean status
```

macOS と Linux の arm64 / x64 に対応します。新規導入時は公式の [elan 4.4.0](https://github.com/leanprover/elan/releases/tag/v4.4.0) の SHA-256 を確認し、[Lean 4.36.0](https://github.com/leanprover/lean4/releases/tag/v4.36.0) を取得して起動確認後に配置します。初回は数 GB の空き容量が必要です。シェルの起動設定やグローバルの elan 設定は変更しません。既に導入済みの場合はそのワークスペースの既定版を再利用します。

通常のチャット起動や状態確認ではダウンロードしません。別の Lean 本体を指定する場合は `--lean /path/to/lean` を使います。後鬼が期待命題まで照合するには [期待命題と定理名](features.md#機能要件から前鬼後鬼の検証を始める) を指定します。

開発時は `npm run test:with-lean` で必要な場合だけ導入してから全テストを実行できます。`npm run lean:install` の後に `npm test` を実行しても同じです。Lean が見つからない場合、実検証は失敗します。CI は macOS、Linux ともに導入と起動を確認し、実証明・不合格判定・担当間の連携を含む15件の合格をテスト出力で照合します。

CL/Svelteの実WASMは未同梱であり、Emscriptenを入れるだけでは有効になりません。強いOS検証隔離も未提供です。[機能ごとの検証状況](modkh-verification.md)

公式情報：[Homebrew SBCL](https://formulae.brew.sh/formula/sbcl)・[Roswell](https://formulae.brew.sh/formula/roswell)・[Arch SBCL](https://archlinux.org/packages/extra/x86_64/sbcl/)・[Arch Roswell](https://archlinux.org/packages/extra/x86_64/roswell/)・[CL-LSP](https://github.com/askdkc/cl-lsp)

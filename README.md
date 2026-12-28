# MoDKH

MoDKH（Mixture of DKH）は、Common Lispで専門エージェントを定義し、コードの調査・編集・検証を委譲できるコーディングハーネスです。

[実行制御の設定と検証](docs/control-policy.md)では、Lispect の契約、保護モード、編集排他、緊急停止、永続キューの使い方を説明します。保護モードは明示的に有効にします。

## Mac版（Apple Silicon）

配布版の `modkh` は、[Lispect のコード](native/mac)でコマンドライン引数を解析し、モデルの応答ごとにツール実行、回答、中断、出力上限、エラーを判定します。[13種類の実行制御](native/lispect)も標準で Lispect を使います。端末表示、モデル接続、ツールの実行は Node.js が担当します。

Apple Silicon 用の配布物は arm64 の Node.js を使って Mac でビルドしてください。ビルドには `lispect`（または環境変数 `LISPECT` で指定した実行ファイル）と Z3 が必要です。`npm run build` と `npm pack` は契約を検証し、実行ファイルとハッシュ一覧を `dist/mac/` に生成します。インストール先にコンパイラは不要です。

ビルド後は `node dist/index.js --version` で起動を、`node --test test/mac.test.mjs` で判定結果を確認できます。`node src/index.ts` での開発実行と Intel Mac、Linux では TypeScript 版を使います。

## インストール

Node.js（[対応バージョン](package.json)）とnpmを用意し、リポジトリのルートで実行します。

```sh
npm ci
archive=$(npm pack --silent)
npm install -g "./$archive"
```

作業するプロジェクトで、初回起動前に言語サーバーを導入します。

```sh
modkh language install
modkh
```

起動したら `/connect` で接続先とモデルを選び、作業を依頼します。

> テストが失敗する原因を調べて、修正後にテストを実行して。

`/agents` で利用できる専門エージェントを確認できます。

AgenticReplay を導入している環境では、`modkh` を起動するとモデル API の通信が作業ディレクトリの `.agenticreplay/runs/` に自動で記録されます。AgenticReplay 0.1.32 以降では、ツールの実行状態も同じ実行の `events.jsonl` に保存されます。次のモデル呼び出しを待たずに会話が終了しても、記録を閉じる際に最後のツール結果が取り込まれます。記録を止めて起動するには `MODKH_AGENTICREPLAY=0 modkh` を使います。

実行中のツール状態を別の JSONL にも書き出す場合は、`MODKH_TOOL_RECORD_FILE` に保存先を指定できます。各行にはセッション、ターン、接続試行、call ID、状態、理由コードが入ります。コマンド開始後にプロセスが落ちた場合、最後の状態は `unknown` です。バックグラウンドジョブの受付と終了は同じジョブ ID で追えます。

Git の変更は `/diff` で確認できます。`/diff review` は選択中のモデルに差分を送ります。直前の実行結果から手順を保存するには `/learn`、記憶の参照状況は `/memory`、実行記録の診断は `/replay run_<ID>` を使います。[使い方と kiokuko-dsh との対応状況](docs/kiokuko-dsh.md)

## 前鬼・後鬼による形式検証（任意）

<img src="./enno-oduno.png" alt="役小角と前鬼・後鬼" width="150">

前鬼（Stateright）は有限状態モデルの反例を探し、後鬼（Lean）は定理の証明を検査します。Rust と Cargo を用意し、作業するプロジェクトで次を実行します。

```sh
modkh stateright install
modkh stateright status
modkh
```

起動後に **`/lean install`** と入力すると、作業ルートの `.modkh/elan` に Lean を導入します。モデルへの接続や再起動は不要です。`/lean status` でバージョンと実行ファイルを確認できます。後鬼の利用時に Lean が見つからなければ、チャットに導入方法が表示されます。

通常のチャットで `/enno-oduno <実装したい機能>` と入力すると、親モデルが要件から `Model.json` と `Proof.lean` を作り、前鬼・後鬼に渡します。両方に合格すると親が実装とテストを続けます。[起動例と期待命題の指定](docs/features.md#機能要件から前鬼後鬼の検証を始める)

## ガイド

- [モデルの接続とログイン](docs/models.md) · [画像・PDFを使った依頼](docs/input.md)
- [専門エージェントへの委譲](docs/subagents.md) · [Lisp プリセット](docs/presets.md)
- [OS 別のセットアップ](docs/setup.md) · [言語解析](docs/languages.md) · [前鬼による形式検証](docs/stateright.md)
- [/cyber のセキュリティ点検](docs/features.md#cyber-で点検する任意のツール)（Trivy、OSV-Scanner、Semgrep、Gitleaks、Nmap、Nikto、sqlmap）
- [追加機能と設定](docs/features.md)（通信記録、MCP サーバー、ブラウザ検証など）

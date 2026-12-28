# MoDKH の実行制御

## 適用範囲

同じ `MODKH_HOME` を共有する CLI は、プロジェクトの実パスを基準に SQLite で編集権を取り、停止状態と失効 ID を確認します。通常のチャットでも有効です。従来の `/allow workspace` は作業場所によって確認を省略します。通常モードのコマンドはユーザーの OS 権限で動きます。

次の環境変数は、MoDKH を起動する管理者が設定します。モデルやプラグインに設定変更ツールは渡しません。信頼できるインストール先、制御用のホーム、設定、監査ログはすべて作業ツリーの外に置いてください。

| 設定 | 効果 |
|---|---|
| `MODKH_POLICY=/absolute/profile.json` | 保護モード。操作の許可リスト、予算、期限、子への委譲、隔離を有効にします。未対応のモデルツールは拒否します。 |
| `MODKH_POLICY_DIR=/absolute/policies` | 検証済み Lispect 実行ファイルを呼び出します。ハッシュ、終了状態、出力、ホスト判定のいずれかが合わなければ拒否します。未指定時は Apple Silicon の配布版では同梱の Lispect を使い、それ以外では TypeScript で判定します。 |
| `MODKH_SANDBOX=native` | シェルと固定検証を OS で隔離します。保護モードの既定値です。単独指定も可能です。 |
| `MODKH_SANDBOX=vm` | 管理者が用意した Linux VM 内の Docker を使用します。下記の追加設定が必要です。 |

Apple Silicon 版の引数解析とターン判定は常に同梱の実行ファイルを使います。`MODKH_POLICY_DIR` で差し替える対象は従来の13件の実行制御です。`contracts/turn.checks` では、モデルが正常に応答を終え、ツール要求があり、キャンセル中でも報告中でもない場合に限って実行に進むことを検証します。引数解析は入出力テストの対象です。

## 契約のビルド

Apple Silicon、Lispect、Z3、timeout がある、使い捨ての隔離環境で実行します。`validate` は候補を実行するので、実サービスの認証情報や書き込み可能なホスト資源を渡さないでください。CI は専用の一時ランナーを使います。

```sh
export LISPECT=/absolute/path/to/lispect
export MODKH_POLICY_DIR="$HOME/.config/modkh/policies"
npm run build:policies
MODKH_OS_TEST=1 node --test test/policy.test.ts
```

初回は同じソースを基準に、証明、マニフェスト内の実行例と変異テストを実施します。過去の仕様を保存した証拠にはなりません。レビュー済みの版に全契約が入った後は次を使います。

```sh
REVIEWED_COMMIT="$(git rev-parse REVIEWED_TAG)" npm run verify:policies
```

上の `REVIEWED_TAG` はレビュー済みのタグ名に置き換えます。ビルドでは終了コード、`complete`、`scope=manifest`、`specification_preserved`、対象ソースと実行ファイルの SHA-256 を確認します。実行ファイルと `manifest.json` は管理者専用の場所で一緒に管理します。ハッシュ一覧自体を更新できる主体には対抗できません。リリース更新時は新しいディレクトリでビルドし、成功後に切り替えてください。

各 `native/lispect/*.lisp` の引数は十進整数で、順序は同名の関数のシグネチャに従います。`authorization` は 0 が拒否、1 が許可、2 が個別確認です。`scheduler` は上限、`information-flow` は信頼度、その他は 1 のときだけ条件成立です。ホストは安全な整数だけを渡します。モデルが整数を申告する経路はありません。

前鬼の `test/policy.model.test.ts` は 2 人の書き手と 2 世代の実行順序を探索し、古い所有者による書き込みを混入させると反例が出ることも確認します。後鬼の `contracts/Delegation.lean` は任意長の権限委譲を扱います。証明の範囲はモデル、命題、Lispect の契約です。TypeScript との全入力での同値性、コンパイラの正しさ、OS や DB の動作は別途検証が必要です。既存の Common Lisp 設定には引き続き SBCL を使用します。

## 保護モードを使う

次は一時的なプロファイルの作成例です。作業ルートは選んだプロジェクトに限定してください。コマンドを 1 つ許可し、ファイルの直接編集を `src` 配下に限ります。

```sh
export MODKH_HOME="$HOME/.config/modkh"
mkdir -p "$MODKH_HOME"
export MODKH_POLICY="$MODKH_HOME/control-example.json"
node --input-type=module <<'JS'
import { writeFileSync } from 'node:fs';
const rules = [
  { effect: 'allow', action: 'file.read', resource: '*' },
  { effect: 'allow', action: 'file.write', resource: 'src/**' },
  { effect: 'deny', action: 'file.write', resource: 'src/private/**' },
  { effect: 'allow', action: 'process.exec', resource: JSON.stringify(['sh', '.', 'node --version']) },
  { effect: 'allow', action: 'database.read', resource: 'local' },
  { effect: 'allow', action: 'database.write', resource: 'local' }
];
writeFileSync(process.env.MODKH_POLICY, JSON.stringify({
  expires: Date.now() + 3600000, tokens: 100000, costMicros: 300000, microsPerToken: 3, maxChildren: 8, rules
}, null, 2), { mode: 0o600, flag: 'wx' });
JS
modkh control status
```

- `expires` は Unix 時刻のミリ秒です。トークン・費用枠は親子で共有します。送信前に入力の JSON バイト数と余裕分、最大出力を予約し、報告された使用量で精算します。報告が不完全な場合は予約を残します。単価は運用者が指定する見積もりで、実際の請求上限を保証するにはプロバイダー側の制限も必要です。
- 親は `role` のない規則、子はさらに `role` が担当 ID と一致する規則が必要です。子のツール集合は親、利用者設定、プラグイン定義の共通部分です。明示的な `deny` が優先されます。`ask` は個別確認を求めます。対話できない経路では拒否します。
- パスはルート相対の完全一致、末尾の `/**` は配下、`*` は全体です。リンクを使った対象の変更を拒否します。再帰検索とコマンドには作業ツリー全体の読み取り許可が必要です。機密ファイルを含むルートは渡さないでください。
- `process.exec` の資源はシェル名、省略時は `default`、作業ディレクトリ、コマンド全文をこの順で並べた JSON 配列の文字列です。固定検証では `sh` と `.` を使います。シェルが派生させる個別のプログラムは同じ OS 制限を受けます。保護モードではバックグラウンド化できません。
- `network.connect` は `fetch_url` の URL の origin に一致させます。別 origin への転送は拒否します。`memory.read` と `memory.write` は `lessons` または `kiokuko`、`agent.spawn` はプラグイン ID、`agent.inspect` と `agent.stop` はツール名を指定します。`database.read` と `database.write` はローカルキューの `local` が対象です。
- モデル由来の操作は常に未検証です。保護モードでは副作用や外部への送信に、主体、操作 ID、対象、引数を結び付けた個別確認を要求します。結果には出所とダイジェストを付けます。要約や結合で信頼度を上げません。3 回の拒否後は次の許可対象にも再確認が必要です。承認しても拒否規則や失効は解除できません。
- 推論枠は設定値、空きメモリ、CPU 負荷、応答時間、HTTP 429 に応じて調整します。待機中や承認待ちは推論枠を使いません。親の要求が先で、同じ優先度は受付順です。子の同時実行上限は別に維持されます。
- `/learn history ID` で過去の版を表示します。保存時には根拠と既存版を提示し、承認中の変更は拒否します。有効期限は 90 日で、参照した版の更新や削除、記録した成果物の不一致は派生記憶の参照も止めます。`/learn forget ID` はその記憶の履歴も消去します。旧形式の未検証記憶は自動挿入しません。根拠が自然言語の主張を裏付けるかは人が確認します。

## 隔離と信頼境界

macOS の native は `sandbox-exec`、Linux x64、arm64 は `/usr/bin/bwrap`、名前空間、seccomp を使います。通常コマンドの監督は利用可能なら cgroup v2 を使います。入力は読み取り専用です。環境変数を限定し、ネットワークを許可しません。macOS のプロファイルは実行に必要なシステム領域とファイルのメタデータを読み取れます。隔離の起動に失敗しても通常実行へ戻りません。

VM モードは管理者が別途用意した専用 Linux VM とローカル Docker クライアントを使います。`MODKH_VM_DOCKER` は絶対パス、`MODKH_VM_IMAGE` はローカルの `sha256:…` イメージ ID です。イメージには GNU timeout と実行コマンドが必要です。読み取り専用マウント、ネットワーク無効、権限削除、CPU・メモリ・PID 制限、30 秒の上限を設定します。VM の作成、仮想化方式の検証、クライアント切断後のゲスト停止確認は運用側の責任です。Windows ネイティブのプロセス監督には対応していません。

保護モードはプロジェクト MCP と外部プラグインを無効化します。CLI 本体、同梱プラグイン、管理者が信頼した Lisp 設定、ユーザーが直接指定した添付ファイル、モデル接続と Kiokuko のサーバーは信頼境界に残ります。ホストの全プロセスを隔離する機能ではありません。汎用ブラウザー、任意の外部コマンドを伴う言語・証明ツールなど、保護モードの規則で表現していない操作はモデルから呼び出せません。

## 監査、資格情報、トレース

`auditSocket` を指定すると副作用の前に監査サービスの永続化応答を要求します。実行後に応答が得られないときは結果不明として扱います。通常の AgenticReplay とは独立しています。

```sh
node scripts/policy-audit.mjs serve /protected/new-log.jsonl /run/modkh/audit.sock
node scripts/policy-audit.mjs verify /protected/new-log.jsonl "$TRUSTED_HEAD"
```

専用ユーザーで起動し、ログを読めないハーネスにもソケットへの接続だけを許可します。新規ログのみ作成します。検査は未完了の操作を表示します。外部に保管した末尾ハッシュがない場合、末尾の削除や全体の再計算は検知できません。`traceSocket` は OTLP/HTTP JSON の `/v1/traces` を受ける Unix ソケットです。トレース転送の失敗は監査の成否とは別です。

監査、トレース、ブローカーの各ソケット設定には、絶対パスの代わりに HTTPS の origin も指定できます。その場合は作業ツリーの外にある CA 証明書、クライアント証明書、秘密鍵の絶対パスを `MODKH_MTLS_CA`、`MODKH_MTLS_CERT`、`MODKH_MTLS_KEY` に設定します。サーバー側でもクライアント証明書を必須にしてください。

保護モードのオンラインの子には `brokerSocket` が必須です。`credential.use` の資源はモデル参照と接続先 URL の JSON 配列で、省略された URL は null です。Unix ソケット上で HTTP POST `/issue` に session、agent、role、epoch、traceId、service、ttlMs を送り、同じ agent と service、id、token、expires を要求します。最長 60 秒で、ストリームが終了したら `/revoke` に id と主体を送り、応答の revoked と id の一致を確認します。プロバイダーの資格情報を発行する実サービス、相互認証、委譲元の確認、ソケット所有者と接続元の検証は運用環境で用意します。ChatGPT と Hermes の子はこの方式では起動しません。

## 停止と復旧

```sh
modkh control stop
modkh control status
modkh control revoke AGENT_ID
modkh control acknowledge WORKER_ID
modkh control resume
```

停止すると世代が進みます。各 CLI は操作前と 250 ミリ秒ごとに確認し、子とジョブを中断します。未確認のワーカーが残ると `draining` です。異常終了後、外部操作と子プロセスの停止を別途確認した場合にだけ `acknowledge` を使います。生存中の PID は確認済みにできません。再開には `stopped` からの明示的な `resume` が必要です。

編集権は実パスごとに SQLite の即時トランザクションで取得します。一般の writer は作業ツリー全体、スナップショット編集は対象ファイルを予約します。10 秒間隔で更新し、30 秒で失効します。プロセスが生存中の期限切れ予約は勝手に横取りしません。組み込み編集は公開時に所有者、世代、期限、停止状態を再照合します。別のホームを使う CLI や一般のエディター、通常モードのシェルが直接行うファイル操作にはこの検査は及びません。

## SQLite の永続キュー

ジョブは `MODKH_HOME` 内の `control.sqlite` に保存します。同じマシンで同じ制御ホームを使う複数のプロセスがキューを共有できます。Node.js 内蔵の SQLite を使用するため、DB サーバーの準備は不要です。

実行計画は文字列のコマンドまたは `{"model":"opencode/example","prompt":"調査内容"}` の配列です。ワーカーが独立に選んだ計画と完全に一致するジョブだけを処理します。上記の設定例では次の確認ができます。

```sh
printf '%s\n' '["node --version","node --version"]' > "$MODKH_HOME/plan.json"
modkh queue submit --plan "$MODKH_HOME/plan.json" --id check1 --priority 10
modkh queue work --plan "$MODKH_HOME/plan.json"
modkh queue resume --id check1
modkh queue work --plan "$MODKH_HOME/plan.json"
modkh queue status
modkh queue history --id check1
```

1 回の work で 1 ステップを実行し、中間点は `suspended` として資源を解放します。エージェントは `agent.spawn` の `worker` と、同じ role の資格情報・読み取り権限を必要とします。読み取りと一覧だけを公開し、最大 32 ターンです。会話はワーカーのローカルセッションに保存し、キューには会話のダイジェストを保存します。引き継ぎ単位は完了した手順です。

`queue history --id ID` で、投入から各試行の結果、停止要求、復旧時の判断までを記録順に確認できます。`events` の各行には記録順の `seq`、Unix 秒の `at`、遷移前後の `previous` と `phase` が入ります。`step` は操作対象の手順番号（0 始まり）、`checkpoint` は操作後の完了手順数です。同じ手順を再試行すると `owner` が変わります。

`result` にはその時点で確定した記録だけが入ります。ワーカーが返した結果のダイジェストや、照合時の `operator:completed` などです。期限切れで結果が届かなかった場合は `null` です。コマンドの出力本文や会話本文は履歴に含めません。既存ジョブの履歴は更新後の最初の状態変化から記録します。

`queue cancel --id ID` は個別のジョブを停止します。`queue stop` と `queue restart` はローカルキュー全体を対象にします。チャットも含めて停止する場合は `control stop` を使います。

期限切れの実行は次のキューアクセスで `unknown` に移ります。元のワーカーや子プロセスが操作を続けていないことと外部状態を確認してから、`queue status` の id、step、owner と、投入時と同じ計画ファイルを用いて照合します。

```sh
modkh queue reconcile --id ID --plan FILE --key ID/STEP/OWNER --outcome completed
modkh queue resume --id ID
```

`completed` は照合した工程の成功を確定し、`step` を 1 進めます。残りの工程があれば `suspended` になり、`resume` 後の `work` は次の工程を実行します。最終工程ならジョブも `completed` になります。`failed` はその工程でジョブを終了します。副作用がなかったと確認できた場合は `no-effect` を指定し、`resume` 後の `work` で同じ工程を再試行できます。外部サービスの冪等性や exactly-once 実行を保証する仕組みではありません。

### 作業ディレクトリの照合と旧ジョブの移行

投入時と実行時に同じ `--cwd DIR` を指定します。省略時は現在のディレクトリです。実パスの SHA-256（入力は `JSON.stringify(['modkh.workspace.v1', realpathSync(cwd)])`）を `workspace` に保存します。同じ実パスの別名は一致し、別の worktree は区別されます。同じ場所でのディレクトリの置き換えや内容の変化は検知できません。

ID はホーム全体で一意です。同じ ID の再投入は計画と workspace が両方一致する場合に限ります。`work --id ID` は対象をさらに限定します。省略時は一致するジョブを優先度順に取得します。`resume`、`reconcile`、`cancel` にも同じ cwd が必要です。閲覧、期限切れの検出、停止と再起動はホーム全体が対象です。ワーカーの権限は従来どおり実行時に検査します。DB を直接変更できるユーザー間の隔離には使用できません。

1. 新規投入と自動起動を止め、進行中の操作を確認して旧版で `modkh queue stop` を実行します。全プロセスを終了し、SQLite のバックアップ機能で control.sqlite を保全します。旧版は workspace を検査しないため、全ワーカーを同時に更新します。
2. 新版の `modkh queue status` がスキーマを更新します。既存のジョブと履歴では workspace が NULL です。status の jobs は最大 1000 件なので、全件の確認には次の読み取り専用クエリを使います。

   ```sh
   sqlite3 -readonly "$MODKH_HOME/control.sqlite" 'SELECT id,plan,phase,step,owner FROM modkh_queue WHERE workspace IS NULL'
   ```

3. 投入記録や実行ログで元の作業場所と過去の各工程の実行先を確認します。計画、現在地、旧履歴だけからは確定できません。終了済みの行はそのまま残します。確認できた未終了ジョブだけを停止中に一度だけ紐づけます。

   ```sh
   modkh queue bind --id ID --plan FILE --cwd DIR
   modkh queue history --id ID
   ```

   bind は元の計画を照合し、同じ phase の履歴を 1 件追加します。過去のイベント、step、owner、結果、停止フラグは保持します。running は紐づけできません。旧プロセスの終了を確認し、期限後に status で unknown へ移します。
4. unknown と reconciling は、実際の実行先と副作用を調査し、上記の reconcile に `--cwd DIR` を付けて確定します。不明な場合は保留します。未確定の試行が残る間はホーム全体の restart が禁止されます。根拠のない no-effect や新 ID での再投入は避けます。
5. `modkh queue restart` 後、queued はそのまま取得できます。suspended と retryable は `modkh queue resume --id ID --cwd DIR` で再開します。未割り当ての行は取得されません。

## 検証方法と運用上の限界

```sh
npm run typecheck
npm run build
npm run build:stateright
npm run lean:install
ELAN_HOME="$PWD/.modkh/elan" .modkh/elan/bin/lean -DwarningAsError=true contracts/Delegation.lean
MODKH_OS_TEST=1 node --test test/policy*.test.ts test/policy*.test.mjs
MODKH_HOME="$(mktemp -d)" MODKH_OS_TEST=1 MODKH_TEST_REAL_AGENTICREPLAY=1 npm test
```

最後のコマンドは一時ディレクトリを制御ホームにして全体試験を実行します。OpenSSL、Poppler、AgenticReplay も PATH に必要です。試験用の認証情報とプロファイルを使い、実運用の環境変数を引き継がないでください。

| 領域 | 実装と検証の境界 |
|---|---|
| 役割、並列実行、負荷調整 | 既存の担当設定と上限を保持し、保護モードで推論待ちを優先順位付きで処理します。429 は一定時間の抑制に使います。外部 API の残量は推定しません。 |
| 編集排他 | 同じ制御ホームの別プロセス間で競合を検査します。複数ホストから同じファイルシステムを直接編集する経路は対象外です。 |
| ローカル実行、復旧 | SQLite での複数プロセスによる同時取得、世代交代、期限切れ回収を試験します。ワーカーは明示的に起動します。外部サービスの処理済み状態の照合は運用者が行います。 |
| 資格情報、認可、委譲 | 既存の親モデル認証と子の短命キーを分離します。接続先による実際の権限範囲、失効と本人確認は外部の発行基盤に依存します。 |
| 隔離 | 読み取り専用の作業領域を渡すシェルと固定検証を対象にします。隔離した任意のプラグインを実行する機能はなく、保護モードで外部プラグインを拒否します。 |
| 情報伝播、記憶 | 根拠の版、実行結果、成果物の照合を使います。自然言語の含意や別の題名を持つ相互矛盾を自動証明しません。 |
| 記録、監査、トレース | JSONL 履歴とは別に操作の開始・終了を監査します。改ざん検知は独立した保管先と外部チェックポイントに依存します。トレースはツール単位で、外部サービス内部まで自動計装しません。 |
| 異常検知、停止 | 既存の反復検出に加え、重複委譲、拒否の反復、予算超過を扱います。通信断中の即時停止は保証できません。失効・世代確認と未確認状態で扱います。 |

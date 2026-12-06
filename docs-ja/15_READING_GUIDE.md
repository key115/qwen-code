# 15　コードを自力で読むためのロードマップ

四段階を通じて同じ題材を使う。利用者が一覧を求め、モデルが `list_directory` を選び、CLI が結果を返す。各段階で「観測した事実」「その理由についての仮説」「仮説を区別するテスト」を一つずつ書く。Java の業務システムで Controller から Service を追う経験を生かせるが、ここでは外部モデルの返信が次の処理を決め、同じ入力でも返信内容が変わり得る。この変動を固定するのが統合テストの模擬モデルである。[テストで指定するツール名、引数、最終応答](../integration-tests/cli/list_directory.test.ts#L16)

## 初級　どのプログラムの何を読んでいるか

**目標と読む順番**

1. `package.json` の `start`、`dev`、`bin` とビルド定義を比べる。次に `scripts/start.js` の `nodeArgs` と `spawn` を読む。端末で入力したコマンド、OS のプロセス、JavaScript のモジュールを描き分ける。[実行スクリプト](../package.json#L45)・[開発ランチャー](../scripts/start.js#L69)
2. `packages/cli/index.ts` の `startup` で引数の分岐と動的 import を読む。`runCliEntryPoint`、`resolveBootstrapRoute` を検索し、version 表示に会話の初期化が必須か調べる。配布時にはバンドラの entry 設定も見る。[開発入口](../packages/cli/index.ts#L11)・[ルーティング](../packages/cli/src/cli.ts#L354)・[ビルド時の入口](../esbuild.config.js#L209)
3. 期待する振る舞いを先に読む。`runListDirectoryScenario` の戻り値が「テスト用ディレクトリの生の一覧」か「模擬サーバーが受信したメッセージから取り出した本文」かを判定する。[統合テスト](../integration-tests/cli/list_directory.test.ts#L31)
4. `packages/qwen` の依存と `main.ts` の `runCli` を確認する。ソース検索で Harness 側の同名クラスが見つかった場合に帰るべき入口を一つ選べるようにする。[別系統の起動](../packages/qwen/src/main.ts)

**見る技術**　ES Modules、動的 import、argv、標準入出力、workspace とバンドル。[12章](12_TYPESCRIPT_NODEJS.md)

**理解度確認**

- `npm start` の親プロセスを見ただけで、LLM リクエストを送る関数が分かるか。
- `--version` の成功で、成果物のどこまでが検証できるか。ツール実行を観測するにはテストのどの行を読むべきか。

**実践と進級条件**　ルートから `rg -n 'runCliEntryPoint|resolveBootstrapRoute' packages/cli/src/cli.ts packages/cli/index.ts` を実行し、入口と定義位置を線で結ぶ。「バージョン表示」「設定読み込み」「モデルとの往復」に必要な依存を分け、version 表示だけでは認証やツール動作を確認できない理由を説明できれば次へ進む。

## 中級　設定からファイル一覧までを分解する

**目標と読む順番**

1. `loadSettings` で設定を取り込む境界を見てから、`parseArguments` と `loadCliConfig` の引数・戻り値を見る。設定ファイルの値と、実行時に `Config` が返す値を区別する。[設定スコープ](../packages/cli/src/config/settings.ts#L1168)・[引数の解析](../packages/cli/src/config/config.ts#L581)・[組み立て](../packages/cli/src/config/config.ts#L1659)
2. `Config.isLsToolEnabled` → 通常のツール登録分岐 → `LSTool` のコンストラクターを読む。この設定が変えるものを「モデルへ提示できる能力」として記録する。[有効化条件](../packages/core/src/config/config.ts#L11323)・[通常の登録箇所](../packages/core/src/config/config.ts#L14440)・[宣言の引数スキーマ](../packages/core/src/tools/ls.ts#L317)
3. `BaseDeclarativeTool.build` → `validateToolParamValues` → `createInvocation` を読み、相対パスがどこで拒まれるか確かめる。スキーマ上の型が string であっても、絶対パスという追加条件を満たす必要がある。[構築](../packages/core/src/tools/tools.ts#L526)・[値の検証](../packages/core/src/tools/ls.ts#L369)
4. `LSToolInvocation.getDefaultPermission` と `listDirectory` を別々に読む。前者の入力は対象パスと workspace 等の文脈、後者の入力には中断信号もある。正常時の `llmContent` と `returnDisplay`、失敗時の `error.type` を表にする。[権限](../packages/core/src/tools/ls.ts#L133)・[失敗値](../packages/core/src/tools/ls.ts#L150)・[成功値](../packages/core/src/tools/ls.ts#L298)

**理解度確認**

- ツールの「有効化」「引数が正しい」「確認なしで実行可能」のうち、どれが他の二つを保証するか。
- ファイル名が表示件数を超えたとき、全件数、モデルが読む一覧、人が読む表示はどう違うか。[上限の計算](../packages/core/src/tools/ls.ts#L258)

**実践と進級条件**　「有効で workspace 内の絶対パス」「無効」「有効で相対パス」「有効で通常の workspace 外の絶対パス」の四行に、登録・構築・既定権限・I/O の各列を作る。停止した段階より後は空欄にする。設定による登録除外と、権限判定での `ask` を混同せず、テストの該当する入力と照合できたら次へ進む。[単体テストの入力例](../packages/core/src/tools/ls.test.ts#L71)

## 上級　ツール応答が次のモデル入力になる理由を追う

**目標と読む順番**

1. `runNonInteractive` のラウンド処理から読む。`runAgentLoop` を一ラウンドずつ呼ぶ分岐と、従来の `llmClient.sendMessageStream` の分岐に印を付ける。一回のユーザー入力に対しモデルを何回呼び得るか考える。[呼び出し側](../packages/cli/src/nonInteractiveCli.ts#L3270)・[従来経路](../packages/cli/src/nonInteractiveCli.ts#L3364)
2. `AgentLoopStopReason` と `runAgentLoop` を読み、`useEventBus` を選んだ場合は `runAgentLoopOnBus` の先に進む。非バス経路の for 文を全モード共通の実行履歴にしない。[停止理由と結果型](../packages/core/src/core/agent-loop.ts#L46)・[分岐とラウンド境界](../packages/core/src/core/agent-loop.ts#L316)・[バス経路](../packages/core/src/event-bus/adapter.ts#L34)
3. `LlmClient.sendMessageStream`、`Turn.run`、`LlmChat`、`ContentGenerator.generateContentStream` を行き来する。イベントの受け手からプロバイダー呼び出しへ逆向きにも辿る。[クライアント](../packages/core/src/core/client.ts#L4057)・[Turn](../packages/core/src/core/turn.ts#L839)・[送信境界](../packages/core/src/core/llm-chat.ts#L6566)・[共通契約](../packages/core/src/core/contentGenerator.ts#L40)
4. ツール応答の変換点と `next_round` の再投入を追う。内容だけでなく呼び出し ID を記録する。二つの呼び出しで名前が同じでも、応答の対応付けが必要になる。[応答への変換](../packages/core/src/core/coreToolScheduler.ts#L1108)・[要求と ID](../packages/core/src/core/turn.ts#L220)・[呼び出し元へ返す parts](../packages/core/src/core/agent-loop.ts#L359)

**理解度確認**

- ユーザーに最終回答を出す `completed` と、ツール結果がまだ送られていない `next_round` はどこで区別できるか。
- 一覧ツールが成功しても二回目の API 通信が失敗し得る。この場合、どのテスト観測点が「ローカル実行済み」と「モデルに到達済み」を識別するか。
- 単にチャンクを二重表示した場合と、同じツール要求 ID が再度届いた場合で、影響はどう違うか。[重複検出に関する結果型](../packages/core/src/core/agent-loop.ts#L90)

**実践と進級条件**　「user の文 → ツール要求 → invocation → ToolResult → プロバイダー向け tool メッセージ → 最終文」を六行に書く。それぞれに型または実データ、生成者、消費者、停止条件を一つ付ける。模擬サーバーの test rig がどの段階を外から検証できるか説明できれば次へ進む。[17章](17_CALL_GRAPH.md)・[18章](18_DATA_FLOW.md)

## 発展　権限を保ったまま改善を設計する

**目標と読む順番**

1. `PermissionManager.evaluate` の戻り値と `PermissionDecision` の選択肢を確認する。次に `getDefaultPermission` に戻り、ツール単体の既定判断と上位ポリシーを分ける。[判断の型](../packages/core/src/permissions/types.ts#L14)・[評価器](../packages/core/src/permissions/permission-manager.ts#L378)
2. `executeSandbox` の委譲先を読み、アプリの承認と OS の実行制約を図で描き分ける。続いて `McpClient` の発見処理を読み、内蔵ツールとは別の主体が説明文・結果を供給する境界を加える。[隔離実行の入口](../packages/core/src/sandbox/execute-sandbox.ts#L20)・[外部ツールの発見](../packages/core/src/tools/mcp-client.ts#L1637)
3. `LSToolInvocation.listDirectory` の中断、一覧順、出力の打ち切りを読み、外部仕様をテストの expect から列挙する。異常系では、単一エントリの stat 失敗と一覧全体の失敗で戻り方が異なる。[一件の失敗](../packages/core/src/tools/ls.ts#L244)・[全体の失敗と中断](../packages/core/src/tools/ls.ts#L302)・[対応するテスト](../packages/core/src/tools/ls.test.ts#L328)

**理解度確認**

- 偽モデルを使った統合テストが通れば、どの OS でもファイル隔離が効くと判断してよいか。追加する観測対象を一つ挙げる。
- もし表示専用の要約を変更するなら、何を同じに保つべきか。ログに入力や結果を丸ごと残さず、どの識別子と境界の状態で不具合を絞るか。
- 新しいツールをレビューするとき、宣言がモデルに見えること、入力値の検証、認可、履歴への書き戻しをどのテスト層に割り当てるか。

**実践と到達条件**　架空の要望「表示上の一覧件数に、省略した件数も含めたい」を紙上で設計する。① `returnDisplay` の変更例、② `llmContent` の互換性、③ 空・上限丁度・上限超過の期待値、④ 権限判断と I/O が影響を受けない根拠、⑤ 貢献時の対象テストを一枚にまとめる。ここでの課題は設計と検証計画まで。別の人がその一枚だけで対象関数に到達し、挙動が変わった箇所をテストで見分けられれば達成。[08章](08_TOOL_SYSTEM.md)・[10章](10_SECURITY.md)・[13章](13_TESTING.md)・[14章](14_DEVELOPMENT_GUIDE.md)

### 自己採点の手掛かり

- 初級では起動成功とモデル往復の証拠を分ける。模擬サーバー受信内容まで確認するのは統合テスト。
- 中級では workspace 外の絶対パスでも構築は可能で、通常の外部パスへの既定判断は `ask`。skills、extensions、memory などの実装上の例外を考慮する。
- 上級では `next_round` に `parts` があり、呼び出し元が次回の入力に載せる点と、失敗が起こり得る通信境界を書けること。
- 発展では `returnDisplay` の変更をモデル入力の仕様変更に波及させず、OS・バックエンド固有の保証には対応する検証を要求できること。

### Java 経験者向けの応用問題　HTTP 202 の後を追う

Managed Agent で手動の履歴圧縮を要求した場面を、Java と TypeScript の境界をまたいで読む。成功を何で判定するか、各段階で同じ operation ID が何を識別するかを書き込む。

1. Java の `ContextCompressionCoordinator.deliver` は操作のリースを取得し、新しい要求なら送信準備、ストアへの送信済み記録、`submission.submit()` の順に進む。リースを取得できない場合の return と区別する。[制御プレーン](../packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/ContextCompressionCoordinator.java#L69)
2. `QwenHostedHarnessConnector.prepareContextCompression` が準備する処理から、Java SDK の `HostedHarnessClient.compressContext` に進む。ここでプロセス内のメソッド呼び出しが HTTP POST になる。[接続アダプター](../packages/managed-agent-server/adapters/src/main/java/com/alibaba/qwen/code/managedagent/harness/QwenHostedHarnessConnector.java#L1217)・[Java SDK](../packages/sdk-java/qwencode/src/main/java/com/alibaba/qwen/code/daemon/HostedHarnessClient.java#L1213)
3. サーバー側の `/session/:id/context/compress` は TypeScript の `packages/cli/src/serve` にある。引数の検査と `compressionFor(session).admit(...)` の後に HTTP 202 を返す。ここでモデルの圧縮が完了したとは確定しない。[Hosted ルート](../packages/cli/src/serve/hosted-harness-session/lifecycle-routes.ts#L231)
4. `HostedContextCompression.admit`、`resume`、`executeOwned` を辿る。要求を記録してから非同期に実行を進め、既存の候補がない場合に圧縮を呼び出す。Java 側に戻り、永続化された証拠の phase をいつ確認するかを読む。[受付](../packages/cli/src/serve/hosted-context-compression.ts#L191)・[再開](../packages/cli/src/serve/hosted-context-compression.ts#L318)・[実行](../packages/cli/src/serve/hosted-context-compression.ts#L519)・[完了判断](../packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/ContextCompressionCoordinator.java#L110)

**問い**　監視画面に「送信済み」と「圧縮完了」を別々に表示するなら、どの観測点を使うか。POST が成功してから完了通知までにプロセスが失われた場合にも、両者を区別できるか。コードから説明できる遷移と、クラスタで障害試験をしないと評価できない復旧時間を分けて答える。

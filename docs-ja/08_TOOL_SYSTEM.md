# 08　ツールシステム ── 関数の提案からファイル操作まで

「このディレクトリには何があるか」と尋ねたとき、モデルが返すのはファイル名そのものとは限らない。モデルは関数名と引数を提案し、Qwen Code はローカルの実装を引き当て、検証と権限判定を経て実行する。本章は `packages/cli` の非対話 CLI と `packages/core` の通常のローカル実行を中心に、`list_directory` を一往復だけ追う。このツールを明示的に有効にしたケースと、既定で無効のケースが、ローカルの模擬モデルを用いる統合テストに用意されている。[runListDirectoryScenario と二つのテスト](../integration-tests/cli/list_directory.test.ts#L16)

## 一つの名前に四つの段階がある

| 段階           | ここで答える問い                                         | 実装上の境界                                                                                                                                                                                                                                                                             |
| -------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 登録           | このセッションで使える種類か                             | `Config.createToolRegistry` が構成と機能フラグで候補を作る。`isLsToolEnabled` は個別の有効化と `coreTools` の指定を調べる。[登録箇所](../packages/core/src/config/config.ts#L14440)・[有効化の判定](../packages/core/src/config/config.ts#L11323)                                        |
| 宣言           | 今回のモデルにどんな形を見せるか                         | `DeclarativeTool.schema` は名前、説明、`parametersJsonSchema` を生成する。`getFunctionDeclarations` は利用可能性、遅延公開、ツールモードなどを反映する。[schema](../packages/core/src/tools/tools.ts#L348)・[getFunctionDeclarations](../packages/core/src/tools/tool-registry.ts#L1041) |
| 呼び出しの構築 | 届いた引数から実行単位を作れるか                         | `ToolCallRequestInfo.args` は `Record<string, unknown>`。検証後に個々の `ToolInvocation` が作られる。[リクエスト型](../packages/core/src/core/turn.ts#L220)・[BaseDeclarativeTool.build](../packages/core/src/tools/tools.ts#L526)                                                       |
| 承認と実行     | この引数、この場所、この実行主体で副作用を起こしてよいか | `evaluatePermissionFlow` がツール既定値とルールを評価する。スケジューラが確認要求と実行状態を扱う。[evaluatePermissionFlow](../packages/core/src/core/permissionFlow.ts#L64)・[handleConfirmationResponse](../packages/core/src/core/coreToolScheduler.ts#L5526)                         |

登録の遅延と宣言の遅延は別々に観察できる。`registerLazyTool` は登録状態に応じて通常または遅延公開のファクトリを登録し、無効なら登録しない。`ensureTool` はファクトリを実行してインスタンスをキャッシュする。一方、すでに生成済みでも、遅延公開対象のスキーマは初期リクエストから外れ得る。`LlmClient.setTools` が `warmAll` を経て宣言を得る順序を追うと違いが分かる。通常経路には遅延ツールの発見・呼び出し用の `tool_search` と `tool_call` もある。[registerLazyTool](../packages/core/src/config/config.ts#L13952)・[ensureTool](../packages/core/src/tools/tool-registry.ts#L610)・[setTools](../packages/core/src/core/client.ts#L1649)・[メタツールの登録](../packages/core/src/config/config.ts#L14396)

## ディレクトリ一覧を一往復させる

以下は正常時の因果関係である。イベントの受信、同一バッチの集約、実行開始を別の矢印にした。モデルに操作権を渡す箇所はない。

```mermaid
sequenceDiagram
    participant T as Turn
    participant C as 非対話CLI
    participant S as CoreToolScheduler
    participant R as ToolRegistry
    participant D as LSTool
    participant I as LSToolInvocation
    participant F as ファイルシステム
    T-->>C: ToolCallRequest と callId
    C->>S: executeToolCall を経て schedule
    S->>R: ensureTool
    R-->>S: LSTool
    S->>D: build で引数を検証
    D-->>S: invocation
    S->>I: 権限評価時に getDefaultPermission
    Note over C,S: 判定が確認要求なら承認を待つ
    S->>I: execute
    I->>F: stat と readdir
    I-->>S: llmContent と returnDisplay
    S-->>C: callId に対応する responseParts
    Note over C: 継続時は次の要求の parts に格納
```

1. **受信する。** `Turn.run` はプロバイダ由来の関数呼び出しを `handlePendingFunctionCall` に渡す。ここで `callId`、`providerCallId`、`prompt_id` と引数を結び付け、保留リストへ入れ、型付きイベントを返す。不完全な引数を示す印も引き継ぐ。[Turn.run](../packages/core/src/core/turn.ts#L1002)・[handlePendingFunctionCall](../packages/core/src/core/turn.ts#L1136)
2. **実行候補を作る。** 非対話 CLI が要求を集めて `processToolCallBatch` に渡す。`executeToolCall` は完了を受け取るコールバックとスケジューラを組み立てる。スケジューラは名前を解決し、利用可否を確かめてツールを取得する。未知の名前も既知のツールの拒否もエラーになり得るが、両者は異なる段階で生じる。[バッチへの引き渡し](../packages/cli/src/nonInteractiveCli.ts#L3464)・[executeToolCall の呼び出し](../packages/cli/src/nonInteractiveCli.ts#L2413)・[executeToolCall](../packages/core/src/core/nonInteractiveToolExecutor.ts#L36)・[名前の解決後の照会](../packages/core/src/core/coreToolScheduler.ts#L3809)
3. **形式と値を順に検査する。** `buildInvocation` は引数を `structuredClone` してから `tool.build` を呼ぶ。`BaseDeclarativeTool` はスキーマを検証し、成功すればツール固有の値検査へ進む。一覧では `path` が必須で、空白・エスケープを正規化し、絶対パスかを検査する。検証済みの値から `new LSToolInvocation(config, params)` が作られる。引数が相対パスならここで停止する。[buildInvocation](../packages/core/src/core/coreToolScheduler.ts#L3061)・[二段階の検証](../packages/core/src/tools/tools.ts#L526)・[LSTool のスキーマ](../packages/core/src/tools/ls.ts#L317)・[値検査と生成](../packages/core/src/tools/ls.ts#L369)
4. **副作用を許可するか判定する。** 絶対パスとして正しくても、自動で一覧を取得できるとは限らない。`LSToolInvocation.getDefaultPermission` はワークスペースや指定されたスキル・拡張・メモリ領域に属するかを評価し、該当しなければ `ask` とする。スケジューラ側ではルールや対話要件を併せて評価する。確認が完了する前に `execute` を呼ぶ構造ではない。[getDefaultPermission](../packages/core/src/tools/ls.ts#L133)・[評価呼び出し](../packages/core/src/core/coreToolScheduler.ts#L4231)
5. **実行順を決める。** 同じターン中でも全部の要求が並行に実行されるわけではない。`executeScheduledCalls` は各呼び出しが実行待ちか終端になることを確認する。`partitionToolCalls` の結果を使い、並行可能な一群と順次処理する呼び出しに分ける。実行の境界で状態を `executing` にし、停止シグナルと必要に応じて途中出力コールバックを渡す。[executeScheduledCalls](../packages/core/src/core/coreToolScheduler.ts#L6066)・[invocation.execute](../packages/core/src/core/coreToolScheduler.ts#L7005)
6. **OS から結果を得る。** `listDirectory` は `fs.stat` でディレクトリであることを確かめ、`fs.readdir` で直下を列挙する。フィルタ、子要素の情報取得、ディレクトリ優先のソート、出力件数制限を経る。空の一覧も正常な結果である。ファイルを指す場合は `PATH_IS_NOT_A_DIRECTORY`、読み取り中の一般的な例外は `LS_EXECUTION_ERROR` になる。中止シグナルを受けた場合は catch 内でも中止を再送出する。[LSToolInvocation.execute / listDirectory](../packages/core/src/tools/ls.ts#L171)・[ソートと結果生成](../packages/core/src/tools/ls.ts#L251)
7. **結果を二つの読者に渡す。** 通常の一覧で `llmContent` は項目名を含み、`returnDisplay` は件数等を表示する。スケジューラはモデル用の内容を `convertToFunctionResponse` で対応する呼び出しの応答パートに変換する。CLI は継続時にそのパートを次の入力に載せる。ローカル表現が `role: 'user'` でも内容はツール応答であり、プロバイダ別の送信形式とは区別する。[ToolResult](../packages/core/src/tools/tools.ts#L603)・[一覧の二つの出力](../packages/core/src/tools/ls.ts#L298)・[応答の生成](../packages/core/src/core/coreToolScheduler.ts#L7813)・[currentMessages](../packages/cli/src/nonInteractiveCli.ts#L3534)・[第6章](06_LLM_INTEGRATION.md)

**検証の限界。** 共通の `SchemaValidator.validate` は Ajv でスキーマをコンパイルする。コンパイルできないスキーマを受けた場合は警告を出して `null` を返し、共通の形状検証をスキップする。これはツール固有の値検査や権限判定と別の判断である。外部提供スキーマと組み込みスキーマを読む際は、各呼び出し元がどの検証 API を選ぶか確認したい。[SchemaValidator.validate](../packages/core/src/utils/schemaValidator.ts#L304)・[BaseDeclarativeTool.validateToolParams](../packages/core/src/tools/tools.ts#L534)・[第9章](09_MCP.md)

## 読む・書く・実行する場合の違い

| 操作         | 入力から結果までに特有の処理                                                                                                                                                                                                                                                                    | 調査の手がかり                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read_file`  | パス、行オフセット、行数、PDF ページ指定等を検証する。通常の読取で `executeContent` は読み取りキャッシュの状態を見て、必要に応じて `processSingleFileContent` に範囲・メディア条件・停止シグナルを渡す。`withReadFile` を提供するファイルサービスでは、そのコールバックに読取を委譲する。       | [ReadFileTool.validateToolParamValues](../packages/core/src/tools/read-file.ts#L776)・[ReadFileToolInvocation.execute](../packages/core/src/tools/read-file.ts#L145)・[コンテンツ変換の呼び出し](../packages/core/src/tools/read-file.ts#L282)                                                                                                                     |
| `write_file` | 一般の書き込みは既定で確認を求め、特定のメモリ領域は別扱い。既読検査が有効なら `checkPriorRead` で失敗を返せる。既存ファイルなら文字コード・改行・BOM を考慮し、直前の検査を経て、委譲先の mutation、プロジェクトメモリ専用経路、通常の `writeRuntimeFile` に分岐する。                         | [WriteFileToolInvocation.getDefaultPermission](../packages/core/src/tools/write-file.ts#L164)・[executeObserved の既読検査](../packages/core/src/tools/write-file.ts#L419)・[直前の検査と書き込み](../packages/core/src/tools/write-file.ts#L579)                                                                                                                  |
| シェル       | パラメータの妥当性に加え、作業ディレクトリやコマンド解析結果が既定権限を左右する。前景では `executeRuntimeShell` に作業場所、出力イベントの受け手、停止シグナルを渡す。ポリシーありなら sandbox の実行経路、ない場合は `ShellExecutionService` に進み、PTY または子プロセスのパイプを使用する。 | [ShellTool.validateToolParamValues](../packages/core/src/tools/shell.ts#L7147)・[getDefaultPermission](../packages/core/src/tools/shell.ts#L3314)・[前景実行](../packages/core/src/tools/shell.ts#L3975)・[executeRuntimeShell](../packages/core/src/sandbox/runtime-shell.ts#L22)・[executeInternal](../packages/core/src/services/shellExecutionService.ts#L895) |

**実行環境による違い。** 同じ `packages/core` でも managed セッションは `createToolRegistry` の先頭で `registerManagedRuntimeTools` を呼び、対応する実行環境で包んだツールを登録して早期に戻る。別パッケージ `packages/harness/core` の `Config.createToolRegistry` は `ReadFileTool` 等を明示的に生成して登録する。新しいツールの掲載場所を決めるには、起動するパッケージと実行エンジンの両方を特定する。[managed の分岐](../packages/core/src/config/config.ts#L14174)・[registerManagedRuntimeTools](../packages/core/src/config/config.ts#L13997)・[Harness 側の createToolRegistry](../packages/harness/core/src/config/config.ts#L7443)

## 組み込みツールを追加する際の読み順

ここでは設計演習として、ワークスペース内の一ファイルの行数を返すツールを想定する。以下は既存実装から導いた変更候補である。

1. **公開契約を決める。** 安定した内部名、表示名、必要な引数、読み取り対象、返却情報、負荷の上限を紙に書く。`ToolNames.LS` と表示用の `ToolDisplayNames.LS` が異なるように、既存の内部名は永続化された権限ルールやモデルとの契約にも影響する。[ToolNames](../packages/core/src/tools/tool-names.ts#L20)・[ToolDisplayNames](../packages/core/src/tools/tool-names.ts#L114)
2. **宣言と実行単位を分ける。** 引数型と JSON Schema を対応させる。`BaseDeclarativeTool` に業務上の値検査と `createInvocation` を、`BaseToolInvocation` に処理、既定の権限、結果の表現を置く。ファイル内容を送る必要のない仕様なら、行数だけを返す。読み取りが外部ファイルや委譲先へ及ぶ際の既定権限は、既存の読み取り処理を参照する。[LSTool](../packages/core/src/tools/ls.ts#L317)・[ReadFileToolInvocation.getDefaultPermission](../packages/core/src/tools/read-file.ts#L137)
3. **登録対象を明示する。** 通常・bare・managed・Harness を実際の提供範囲に照らして選ぶ。通常の組み込みなら `registerLazy` にコンストラクタを返すファクトリを登録し、機能フラグや遅延公開の必要性を判断する。ヘッドレスと対話 UI が必要とする結果の違いも確かめる。[Config.createToolRegistry](../packages/core/src/config/config.ts#L14174)・[LSTool の登録例](../packages/core/src/config/config.ts#L14440)
4. **契約ごとにテストする。** 宣言に必須引数が載るか、異常値が構築時に失敗するか、作業領域外で確認を求めるか、中止時に I/O が進まないか、空ファイルで行数の定義が一貫するかを分けて調べる。最後に模擬モデルの呼び出しに応じた結果が次のモデル入力へ実際に届くことを確認する。[LSTool の単体テスト](../packages/core/src/tools/ls.test.ts#L71)・[list_directory の統合テスト](../integration-tests/cli/list_directory.test.ts#L54)・[第13章](13_TESTING.md)

**読解問題。** 外部ディレクトリを指す絶対パスが `build` に通ったのに、その後で確認が必要になるのはなぜか。次に、ツール一覧に名前が載るのに初回のモデル宣言に現れない例を一つ挙げよう。前者は値検査と操作権限の違い、後者は登録とモデルへの公開の違いから説明できる。[LSTool の境界テスト](../packages/core/src/tools/ls.test.ts#L84)・[ToolRegistry.getFunctionDeclarations](../packages/core/src/tools/tool-registry.ts#L1041)

## 前段階の日本語コメントを検証する

`learning-ja` の `ls.ts` は `getDescription` の元コメントがファイル読み取りについて述べている点を指摘している。対象コミットの本体では `params.path` を `getTargetDir()` 基準で相対化し、表示用に短縮して返すだけで、OS への読み取りは `listDirectory` まで起こらない。この指摘は本体と整合する。元コメントがどこから流用されたかは本体からは確定できない。[前段階の注記](https://github.com/key115/qwen-code/blob/6bed25a7b454448f5e9cb37e521f6b0285eea231/packages/core/src/tools/ls.ts#L168)・[LSToolInvocation.getDescription](../packages/core/src/tools/ls.ts#L121)

同じ前段階のコメントは、四種類の許可対象を正しく列挙する一方、「ユーザー確認を必須にする」と説明している。この関数が返すのは `ask` という**既定値**までである。実際の処理では `evaluatePermissionRules` と `requiresUserInteraction` を経て有効な判定が決まる。既定の確認要求と、ルールがあっても手動操作が必須という要件を区別して読む。[前段階の記述](https://github.com/key115/qwen-code/blob/6bed25a7b454448f5e9cb37e521f6b0285eea231/packages/core/src/tools/ls.ts#L185)・[LSToolInvocation.getDefaultPermission](../packages/core/src/tools/ls.ts#L133)・[evaluatePermissionFlow](../packages/core/src/core/permissionFlow.ts#L72)

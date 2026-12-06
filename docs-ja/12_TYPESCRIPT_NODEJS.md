# 12　Java の経験から TypeScript と Node.js のコードに入る

実装を読む練習として、次の三つの問いを起点にする。コンパイラが保証するのはどこまでか。関数が戻った時点で I/O は完了しているか。OS のハンドルや購読を誰が解放するか。Qwen Code は、この三つが同時に問題になる例を含んでいる。

## 型の「形」と、外部入力の検査

Java のインターフェースは通常、型が宣言上何を実装しているかで適合を判定する。TypeScript では必要なメンバーの形がそろえば代入できる。実装例では `ContentGenerator` が三つのメソッドを要求し、`LoggingContentGenerator` がその契約を明示している。テストでは軽量なオブジェクトに必要な関数を持たせる方法も取れる。リポジトリの `strict` と `strictNullChecks` は、初期化と欠損値を含む静的な読み解きに関わる。[ContentGenerator](../packages/core/src/core/contentGenerator.ts#L40)・[LoggingContentGenerator](../packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts#L184)・[ルート tsconfig](../tsconfig.json#L3)

| ソースの記法                                          | Java 経験者の読み方                               | このリポジトリで見落としやすい点                                                                                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `interface ToolCallRequestInfo`                       | フィールドからなる契約                            | `providerCallId?` は欠落し得る。内部の `callId` と提供元の ID の扱いを混同しない。[ToolCallRequestInfo](../packages/core/src/core/turn.ts#L220)                                                   |
| `type ToolCall = A \| B …`                            | sealed interface と各実装をまとめて扱う感覚に近い | JavaScript オブジェクト自身には Java のサブクラス識別子はない。`status` の値で候補を絞る。[ToolCall](../packages/core/src/core/coreToolScheduler.ts#L833)                                         |
| `Record<string, unknown>`                             | 外部から来るキー値の集合                          | `unknown` の値に任意のメソッドは呼べない。`as` による型の主張は受信した JSON を検査しない。[Turn.handlePendingFunctionCall](../packages/core/src/core/turn.ts#L1136)                              |
| `ToolInvocation<TParams, TResult>`                    | 境界付き型引数を持つ契約                          | `TParams extends object` と `TResult extends ToolResult` を満たす具体型を差し込むことで、`params` と `execute` の結果が対になる。[ToolInvocation](../packages/core/src/tools/tools.ts#L24)        |
| `E extends keyof AgentEventMap` と `AgentEventMap[E]` | 名前を指定した時点で payload 型まで確定する仕組み | イベントのキーを引数にすればコールバックの型も決まる。実行時は同じ EventEmitter の上を流れる。[AgentEventListener と AgentEventEmitter](../packages/core/src/agents/runtime/agent-events.ts#L292) |

### 型注釈が消える境界を読む

`Turn.handlePendingFunctionCall` の抜粋は次の一行である。

```ts
const args = (fnCall.args || {}) as Record<string, unknown>;
```

これで TypeScript が後続コードを検査できる一方、モデルが指定した `path` が絶対パスだと実行時に証明したことにはならない。実際の値の契約はツールの `build` で JSON Schema と個別条件を検査する。Java の DTO マッピングと Bean Validation の境界を思い出すと追いやすい。ランタイム検証器がスキーマ自体を処理できない場合の挙動も別途確認する。[受信時の型アサーション](../packages/core/src/core/turn.ts#L1144)・[build の検証](../packages/core/src/tools/tools.ts#L526)・[実行時の Ajv 検証](../packages/core/src/utils/schemaValidator.ts#L304)

### Union 型から読める状態の制約

スケジューラの `WaitingToolCall` は `status: 'awaiting_approval'` と `confirmationDetails` を一緒に持つ。OpenTUI は `if (call.status !== 'awaiting_approval') continue` を通過した後に `call.confirmationDetails` を使う。これが判別可能な Union の型絞り込みである。Java で全状態共通の DTO に任意項目を大量に足すと「成功なのに確認項目だけ入っている」組合せも表現できるが、この型の読み方なら、その状態で読めるプロパティをコードレビュー時に確認できる。[WaitingToolCall / ToolCall](../packages/core/src/core/coreToolScheduler.ts#L821)・[clientToolEvents の絞り込み](../packages/cli/src/ui/opentui/client-tool-run.ts#L87)

## Promise とイベントループ ── 何を待っているか

`Promise<T>` は完了値か失敗を一度受け取る約束で、Java の `CompletionStage<T>` に近い。`async` 関数の戻り値は Promise になり、`await` はその関数の続きだけを保留する。非同期関数と書くだけでは CPU の重い計算を別スレッドに移せない。I/O 完了時のコールバックをイベントループが処理し、Promise の解決後に `await` の続きが実行可能になる。

- **Promise に完了条件を与える。** 非対話実行の `executeToolCall` は通常の経路で `new Promise<ToolCallResponseInfo>` を返す。スケジューラの完了コールバックが `resolve(completedToolCalls[0].response)` し、スケジュール処理の失敗は `.catch(reject)` へ流れる。ツールの失敗を含む正常に構築された応答が届く場合と、Promise 自体が reject される場合を区別する。[executeToolCall](../packages/core/src/core/nonInteractiveToolExecutor.ts#L76)・[ErroredToolCall](../packages/core/src/core/coreToolScheduler.ts#L748)
- **同時開始と結果集約。** `ToolRegistry.warmAll` は名前ごとに `ensureTool` を開始して `Promise.allSettled` で全件の結果を受ける。失敗も列挙できるため、strict の指定に応じて再送出するか警告に留めるかを実装できる。非同期に進む複数の I/O と、複数 CPU での並列実行は別の性質である。[warmAll](../packages/core/src/tools/tool-registry.ts#L652)
- **停止を伝える。** `raceWithAbort<T>` は通常の結果と、中止時に拒否される Promise を `race` し、`finally` でリスナーを外す。外側が待たなくなることだけでは内側のディスク I/O は止まらない。一覧取得の実装は別途 `await fs.stat` や `await fs.readdir` の後に `signal.throwIfAborted()` を置き、その後の処理を止める。[raceWithAbort](../packages/core/src/utils/race-with-abort.ts#L8)・[LSToolInvocation.listDirectory](../packages/core/src/tools/ls.ts#L175)

**手で追う練習。** 一覧取得の最初の `stat` が完了する前に中止が届いたとする。呼び出し元は先に中止を観測し得る。後で `stat` が解決しても、その直後の `throwIfAborted` が次の `readdir` を止める。この二つの時点を区別すると「中止したのにカーネル上の処理が直ちに消えない」という現象を説明できる。[中止を扱う LSTool テスト](../packages/core/src/tools/ls.test.ts#L107)

## 一件を待つ、列挙する、購読する

| インターフェース                                   | 時間の意味                                                                                                                   | コード上の例                                                                                                                                                                                                                    |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Promise<GenerateContentResponse>`                 | 完成した応答一件を待つ                                                                                                       | [ContentGenerator.generateContent](../packages/core/src/core/contentGenerator.ts#L40)                                                                                                                                           |
| `Promise<AsyncGenerator<GenerateContentResponse>>` | まずストリームを取得し、それから応答断片を順番に待つ。取得と列挙のどちらでも失敗し得る                                       | [ContentGenerator.generateContentStream](../packages/core/src/core/contentGenerator.ts#L46)・[LoggingContentGenerator.generateContentStream](../packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts#L608) |
| `AsyncGenerator<ServerLlmStreamEvent>`             | 生成側が `yield` するたびに、利用側が `for await` で一件ずつ扱う                                                             | [Turn.run](../packages/core/src/core/turn.ts#L839)・[チャンク処理](../packages/core/src/core/turn.ts#L896)・[非対話 CLI の列挙](../packages/cli/src/nonInteractiveCli.ts#L3376)                                                 |
| `EventEmitter.on / off / emit`                     | 登録済みの受け手に送信側が通知する。通常の `emit` は登録関数を同期的に呼ぶ。非同期リスナーの完了をまとめて待つ意味は持たない | [AgentEventEmitter](../packages/core/src/agents/runtime/agent-events.ts#L298)                                                                                                                                                   |
| Node の Readable の `data`                         | 子プロセスの標準出力・標準エラーがバイト列の断片として到着する。断片の境界が一行や一文字の終端とは限らない                   | [ShellExecutionService の二つのデコーダ](../packages/core/src/services/shellExecutionService.ts#L1032)・[ストリーム登録](../packages/core/src/services/shellExecutionService.ts#L1462)                                          |

LLM のストリームも OS のパイプも「少しずつ届く」が、データの単位が違う。`Turn.run` はチャンクを読んでユーザー中止、テキスト、ツール要求などのイベントに変えて公開する。非対話 CLI は `event.type` を調べてツール要求なら配列に積み、テキストならプレビューに加える。`yield` 一回を「ツールが一回動いた」「一ターン終わった」と読み替えないこと。[Turn のツール要求生成](../packages/core/src/core/turn.ts#L1002)・[非対話 CLI の分岐](../packages/cli/src/nonInteractiveCli.ts#L3402)

## ファイル I/O とプロセスの寿命

**所有者が後片付けする。** `StandardFileSystemService.withReadFile<T>` は処理をコールバックで受け取る。パスを渡す分岐と、開いたファイル記述子・stat 情報を渡す分岐があり、後者では `return await operation(...)` の後に `finally` で `fileHandle.close()` する。ここでの `await` は重要である。未完了の Promise をそのまま return してしまうと、コールバックの非同期処理が記述子を使い終える前に finally が実行され得る。Java の try-with-resources と同じく、資源の寿命を利用範囲に一致させている。[StandardFileSystemService.withReadFile](../packages/core/src/services/fileSystemService.ts#L396)・[解放の finally](../packages/core/src/services/fileSystemService.ts#L430)

**親プロセスの終了と子プロセスの終了を結び付ける。** 開発用起動スクリプトは `spawn('node', nodeArgs, ...)` で CLI を子として起動し、`stdio: 'inherit'` で入出力を親につなぐ。`close` で警告ファイルを片付け、通常なら終了コードを転送し、シグナル終了なら親にもそのシグナルを送る。Java の `ProcessBuilder` に似た役割だが、Node では `waitFor()` のブロッキング待ちを置く代わりにイベントを購読して後続処理を登録している。[scripts/start.js の spawn](../scripts/start.js#L91)・[close ハンドラ](../scripts/start.js#L97)

モデルが要求したシェル操作はこれとは別のプロセス管理である。パイプを使う経路の `childProcessFallback` は `cpSpawn` で起動し、stdout と stderr を別々に購読し、`abort`、`exit`、`close` のハンドラを管理する。`exit` で子の終了、`close` で関連する標準入出力の閉鎖を観測するので、出力を全て受け取ったかを調べる際はどのイベントを確認したかが重要になる。[childProcessFallback](../packages/core/src/services/shellExecutionService.ts#L973)・[終了イベントの購読](../packages/core/src/services/shellExecutionService.ts#L1874)

## モジュール・ビルド・パッケージを結び付ける

1. ルートの `package.json` で `"type": "module"`、固定版の pnpm、Node の要求バージョンを確認する。ルート tsconfig の `module: NodeNext` と `moduleResolution: nodenext` を合わせて読む。TypeScript ソース内の相対 import が `.js` を指すのは、生成されたコードを Node の ESM として解決することと整合する。[package.json](../package.json#L5)・[tsconfig.json](../tsconfig.json#L25)・[runtime-shell.ts の import](../packages/core/src/sandbox/runtime-shell.ts#L7)
2. `import type` は型検査で使われ、JavaScript の実行時依存としては消える。一方 `await import(...)` は実行時の非同期ロードで、失敗すればその呼び出し元で観測される。ファイル間の依存図で両者を一律の起動時依存と扱うと重いモジュールがいつ読まれるかを見誤る。[型だけの Config 依存](../packages/core/src/sandbox/runtime-shell.ts#L7)・[動的な生成器ロード](../packages/core/src/core/contentGenerator.ts#L587)
3. `packages/core/package.json` の `exports` は型宣言と実行用 JS の配置を指定する。ソースツリーにファイルがあることと、パッケージ利用側が import できることは別である。Java のマルチモジュール構成に慣れている場合は、各パッケージの manifest と `dist` の生成順から読むと見通しがよい。[core package の exports](../packages/core/package.json#L12)・[CLI の core 依存](../packages/cli/package.json#L65)
4. ワークスペースの範囲、hoisted な node_modules、パッチ適用時にストア内容を保つコピー方式は `pnpm-workspace.yaml` にある。公式の開発手順は `corepack pnpm install --frozen-lockfile`。リポジトリが `npm run build` を使っていても依存解決の基準は固定された pnpm とロックファイルである。[ワークスペース設定](../pnpm-workspace.yaml#L4)・[nodeLinker / packageImportMethod](../pnpm-workspace.yaml#L38)・[CONTRIBUTING](../CONTRIBUTING.md#L178)・[scripts/build.js](../scripts/build.js#L33)

## 読解チェック

1. `as Record<string, unknown>` を通過した相対パスが、どのクラスで初めて拒否されるか。**確認点**は静的型とツール固有の値検査の違い。[LSTool.validateToolParamValues](../packages/core/src/tools/ls.ts#L369)
2. テストでストリーム生成メソッドから iterator を得たところで終えたら、何を見落とすか。**確認点**は列挙中のエラー、中止、ツール要求から次の入力が組み立てられるまで。[Turn.run](../packages/core/src/core/turn.ts#L896)・[processToolCallBatch の呼び出し](../packages/cli/src/nonInteractiveCli.ts#L3464)
3. `withReadFile` のコールバックが例外を投げたら、どの finally がハンドルを解放するか。**演習**として、通常完了、例外、中止の三本の時系列を紙に描き、利用者側と所有者側を分けよう。[StandardFileSystemService](../packages/core/src/services/fileSystemService.ts#L430)・[ReadFileToolInvocation.execute](../packages/core/src/tools/read-file.ts#L145)

# 05　エージェントの内部構造

モデルが「ディレクトリを列挙したい」と応答しても、その時点ではファイルシステムはまだ読まれていない。モデルは操作候補を返し、ランタイムが実行可否と順序を決め、結果を再びモデルへ渡す。この章では、その間に**誰が何を覚えているか**を追う。特記しない箇所は調査コミットの実装で確認した挙動である。

## 三つのループを分けて考える

| 範囲                                     | 担当                                                              | ここで決めること                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 一つのフロントエンドで受け付けた入力     | `runNonInteractive`、Ink の `useLlmStream`、ACP の `Session` など | 誰の入力をいつ受理するか、表示・中断・出力形式、別の要求をいつ取り込めるか。headless の主ループは `maxRounds: 1` で共通部に委譲して `next_round` を受け取る。これは一問で使える API 回数の上限 1 を意味しない。[headless の委譲](../packages/cli/src/nonInteractiveCli.ts#L3270) · [Ink の復帰点](../packages/cli/src/ui/hooks/use-llm-stream.ts#L7546)                                                                                               |
| モデルラウンドとツールバッチ             | `runAgentLoop`、`runModelRound`、`runToolBatch`                   | 要求を蓄積、実行結果を整列、停止理由を返す。手続き版とイベントバス版が同じ作業関数を使う。[手続き版](../packages/core/src/core/agent-loop.ts#L316) · [バス版](../packages/core/src/event-bus/adapter.ts#L34)                                                                                                                                                                                                                                          |
| 一回の送信・ストリーム、必要に応じた継続 | `LlmClient`、`Turn`、`LlmChat`                                    | 履歴・コンテキスト・予算を適用し、API の生の応答をランタイムイベントに直す。Stop フックや次の話者の判定によって、クライアント内部から `sendMessageStream` を再開する経路もある。そのためループのカウンターと HTTP リクエスト数は一致を仮定できない。[sendMessageStream](../packages/core/src/core/client.ts#L4057) · [Stop フック後の再送](../packages/core/src/core/client.ts#L6178) · [checkNextSpeaker](../packages/core/src/core/client.ts#L6433) |

### コミットに固定した既定値

`UNIFIED_SURFACE_DEFAULTS` と `EVENT_BUS_SURFACE_DEFAULTS` は別テーブルである。順に両方有効なら kernel、前者だけなら shared、前者無効なら legacy が基本になる。headless と Ink、agent-core は両方有効。ACP と OpenTUI は共通ループだけが有効。hosted と speculation は既定で共通ループが無効。環境変数による対象別上書き、明示設定、組み込み値の順で決まる。現場のスタックトレースをこの表だけで断定せず、`getAgentLoopPath` と入口の実際の分岐を確認する。[既定表](../packages/core/src/config/agent-loop-rollout.ts#L40) · [resolveAgentLoopSwitch](../packages/core/src/config/agent-loop-rollout.ts#L133) · [headless 側の選択](../packages/cli/src/nonInteractiveCli.ts#L2777)

**子エージェント。** `AgentCore.runReasoningLoop` は独立した推論ループを持ち、内側で回数制限、ラウンド用の子 AbortController、利用可能なツール、送信内容を用意する。共通経路は `runSharedRound` が `runAgentLoop` に接続する。親セッションの UI コンポーネントを再生成する仕組みとは異なる。親のツール集合がそのまま子の権限になると解釈せず、親からの継承候補を作る処理と実際の実行制御を併読する。[AgentCore.runReasoningLoop](../packages/core/src/agents/runtime/agent-core.ts#L983) · [サブラウンド](../packages/core/src/agents/runtime/agent-core.ts#L1122) · [runSharedRound](../packages/core/src/agents/runtime/agent-core.ts#L1779) · [継承候補](../packages/core/src/agents/runtime/agent-core.ts#L265)

## 一ラウンドの状態遷移

図は `ConversationHandler` の状態を読解用に命名したもの。各矢印のイベント名・判定は実装に対応する。状態ラベルがすべて TypeScript の列挙値として定義されるわけではない。

```mermaid
stateDiagram-v2
    [*] --> Model: loop.started / llm.request
    Model --> Done: llm.settled / stop または要求なし
    Model --> Tools: llm.settled / tool.request
    Tools --> Done: tool.settled / stop
    Tools --> ToHost: tool.settled / maxRounds 到達
    Tools --> Model: tool.settled / 次の llm.request
    ToHost --> [*]: next_round と parts
    Done --> [*]: loop.finished
```

`runAgentLoopOnBus` は runId を生成して `LoopRunState` を作り、`loop.started` を publish して Promise を待つ。`LlmHandler` はモデルラウンドを実行して `llm.settled` を通知し、`ToolHandler` はバッチを実行して `tool.settled` を通知する。`ConversationHandler` が stop、要求数、ラウンド数を判断して次のイベントを選ぶ。`currentRound` の検査は遅れて届いた別ラウンドの結果を適用しないためにある。終了時には `finally` で購読・タイマー・状態を解放する。`handler.failed` は元のエラーで Promise を reject する。[アダプター](../packages/core/src/event-bus/adapter.ts#L34) · [ConversationHandler.handle](../packages/core/src/event-bus/conversation.ts#L54) · [LlmHandler](../packages/core/src/event-bus/llm.ts#L23) · [ToolHandler](../packages/core/src/event-bus/tool.ts#L26) · [currentRound](../packages/core/src/event-bus/state.ts#L91)

## 選択・実行・再投入

1. **モデルに見える候補を決める。** `Config.createToolRegistry` が実行環境で使えるツールを登録し、`startChat` が宣言と履歴を準備する。例えば `list_directory` は有効化条件がある。レジストリ中の全機能が常にモデルへ初回から見えるわけではない。動的なツール宣言の更新は `LlmClient.setTools` に辿れる。[createToolRegistry](../packages/core/src/config/config.ts#L14174) · [list_directory の条件](../packages/core/src/config/config.ts#L14439) · [setTools](../packages/core/src/core/client.ts#L1649)
2. **候補からモデルが関数呼び出しを返す。** 正規化済み `functionCall` を `Turn.handlePendingFunctionCall` が `callId`、`providerCallId`、`name`、`args`、`prompt_id` 等に投影する。名前と引数の存在は実行許可の証拠ではない。`Turn` は要求を `pendingToolCalls` に保管し、`ToolCallRequest` イベントを出す。[Turn.handlePendingFunctionCall](../packages/core/src/core/turn.ts#L1136)
3. **応答が確定するまで保持する。** `runModelRound` はイベントを host に転送しつつ tool call を集める。`Retry` や `ModelFallback` の場合はその試行で積んだ呼び出しをまとめて取り除く。チャンク受信中に個々の要求を即実行する方式だと、採用されなかった応答でも副作用が残ってしまう。[runModelRound](../packages/core/src/core/agent-loop.ts#L453)
4. **バッチの実行対象を確定する。** `runToolBatch` は履歴に基づく既処理 ID・指紋と今回の集合を照合し、再送・重複・スキップ・実行済みを区別する。host の `selectCalls` は structured output 等で候補をさらに絞れる。既定 executor は `CoreToolScheduler` を構築。ツールの解決、引数検証、権限評価、必要な承認を経て `invocation.execute` に進む。[runToolBatch](../packages/core/src/core/agent-loop.ts#L538) · [headless の selectCalls](../packages/cli/src/nonInteractiveCli.ts#L2988) · [scheduler の引数エラー処理](../packages/core/src/core/coreToolScheduler.ts#L3982) · [invocation 実行](../packages/core/src/core/coreToolScheduler.ts#L6967)
5. **順序を保って結果をまとめる。** 連続した並行実行可能な操作を一群にし、副作用を直列に扱うべき操作で群を区切る。例として、読み取り、読み取り、編集、読み取りの順なら、後続の読み取りを編集より先に動かさない。`runToolBatch` は完了順に返す代わりに元の要求順に対応付けて `finalizeToolResponses` を呼ぶ。`functionResponse` を含む `parts` は次のモデル入力へ、表示内容や実行状態は記録・UI へ渡る。[partitionByConcurrencySafety](../packages/core/src/core/coreToolScheduler.ts#L1902) · [順序の復元・記録](../packages/core/src/core/agent-loop.ts#L737) · [headless での再投入](../packages/cli/src/nonInteractiveCli.ts#L3322)

## 状態の寿命とタスク管理

| 状態                                   | 所有者・寿命                                                                                                                   | 読み違えやすい点                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `promptId`、`runId`、ツールの `callId` | 入力またはその継続／共通ループ起動／個別の関数呼び出しをそれぞれ関連付ける                                                     | ツール結果を同じ会話に記録できても、別の tool call に対応付けたら履歴が壊れる。runId はバス版が個別に発行する。[runAgentLoopOnBus](../packages/core/src/event-bus/adapter.ts#L42) · [handlePendingFunctionCall](../packages/core/src/core/turn.ts#L1136)                                                                                                               |
| `pendingToolCalls` と `LoopRunState`   | `Turn` 内のモデル要求、およびイベント処理一回の状態                                                                            | `loop.finished` 後に store から消える。過去のセッションを復元する永続ストアには使わない。[Turn](../packages/core/src/core/turn.ts#L814) · [LoopRunState](../packages/core/src/event-bus/state.ts#L36) · [解放](../packages/core/src/event-bus/adapter.ts#L94)                                                                                                          |
| 会話履歴と記録                         | `LlmChat` がメモリ上に履歴を持ち、`ChatRecordingService` がセッション単位の JSONL を扱う                                       | API にそのまま再送する履歴、表示した内容、非同期で記録された内容を分ける。`flush` は書き込み完了を待つ境界。[LlmChat の履歴更新](../packages/core/src/core/llm-chat.ts#L4462) · [ファイルパス](../packages/core/src/services/chatRecordingService.ts#L1748) · [flush](../packages/core/src/services/chatRecordingService.ts#L3319)                                     |
| 個別セッションの作業リスト             | `TodoWriteToolInvocation.execute` が sessionId で以前の計画を読み、検証・更新後に保存する                                      | `todo_write` の保存後にフックが失敗する場合がある。レスポンスの失敗理由と保存済み状態を区別して再試行を判断する。[todo のパス](../packages/core/src/tools/todoWrite.ts#L97) · [保存と後続フック](../packages/core/src/tools/todoWrite.ts#L513)                                                                                                                         |
| チームのタスク                         | `TaskCreateTool` の呼び出しがチームを解決し、`createTask` が `status: 'pending'`、`blocks`、`blockedBy` 等を持つファイルを作る | 同時作成で同じ ID を取らないよう排他的に空ファイルを確保してから atomic write する。アクティブなチームがなければ作成失敗。これは一ラウンドの state とは別に残る。[TaskCreateTool の実行](../packages/core/src/tools/task-create.ts#L100) · [createTask](../packages/core/src/agents/team/tasks.ts#L245) · [updateTask](../packages/core/src/agents/team/tasks.ts#L409) |

## 止まる理由を読む

- **要求なし。** モデルラウンドが終わり、stop 理由がなく `calls.length === 0` なら共通ループは `completed` を返す。`LlmEventType.Finished` はモデル応答の完了イベントで、未処理のツールや上位の継続判断があるため、これだけではターン全体の終了を決めない。[Turn.run の Finished 判定](../packages/core/src/core/turn.ts#L1012) · [ConversationHandler の空判定](../packages/core/src/event-bus/conversation.ts#L98)
- **境界に到達。** モデル側のセッション回数・トークン上限、禁止されたプロンプト、反復検出を stop reason で区別する。ツールバッチの `hook_stopped` はフックが継続を止めた場合、`tool_ended_turn` はツールの終了要求を host が受け入れた場合。`next_round` は実行枠を使い切った引き渡しであり、結果パーツには未送信の内容が残る。[AgentLoopStopReason](../packages/core/src/core/agent-loop.ts#L46) · [stopReasonOf](../packages/core/src/core/agent-loop.ts#L408) · [バッチ末尾](../packages/core/src/core/agent-loop.ts#L791)
- **中断と異常終了。** AbortSignal はモデルとツールに伝播し、バス版では `loop.cancelled` の処理が保留中の実行を考慮して終了させる。既にファイル操作が走った場合の取り消しはトランザクションのロールバックではない。再開時に同じ命令を再度送る前に tool call の状態・記録・実ファイルを確認する。[中断時の処理](../packages/core/src/event-bus/conversation.ts#L72) · [CompletedToolCall の型](../packages/core/src/core/coreToolScheduler.ts#L842)
- **設計上の考察。** ラウンドを戻り値で区切るため、UI、SDK、headless が同じ呼び出し照合を利用しつつ、それぞれ必要なタイミングで中断・表示できる。一方、進捗を調べるには「共通ループが返った」「上位のターンが終わった」「ユーザーの長期目標が完了した」のどの時点なのかを区別する必要がある。Goal の状態管理は `createGoalRuntime` に独立している。[GoalRuntime](../packages/core/src/goals/goal-runtime.ts#L231)

**理解度確認。** `list_directory` の結果は返ったが回答が表示されない状況を考える。まず `runToolBatch` の `parts`、次に `result.reason`、次に `currentMessages[0].parts` を追うと、ツールの実行失敗と、結果を次ラウンドへ渡す失敗を切り分けられる。`Retry` の前に受けた tool call が実行されない理由を説明できたら、[ツールシステム](08_TOOL_SYSTEM.md) の権限・実行制御へ進む。

# 07　プロンプトを構成する三つの入力

ローカル CLI の主会話で「モデルに何を渡したか」を答えるには、**システム指示、メッセージ履歴、ツール宣言**の三つを調べる。最終的な HTTP 要求はプロバイダー別に変換される。たとえば Chat Completions ではシステム指示と履歴が `messages` に並び、ツールの名前・説明・引数は別の `tools` フィールドに入る。この区別があると、文面だけ直してもツールが使えない理由を説明できる。[LlmChat.makeApiCallAndProcessStream](../packages/core/src/core/llm-chat.ts#L6458) · [convertLlmRequestToOpenAI](../packages/core/src/core/openaiContentGenerator/converter.ts#L526) · [convertLlmToolsToOpenAI](../packages/core/src/core/openaiContentGenerator/converter.ts#L415)

## 1　セッションのシステム指示を組み立てる

1. `LlmClient.startChat` がレジストリを準備し、起動時に宣言できるツール名をスナップショットにする。履歴に登場する遅延ツールの再公開や、予算に収まる宣言の先読みもここで行う。以前の履歴にあるツール名を手がかりに調べるときは、現在の宣言セットも合わせて確認する。[startChat](../packages/core/src/core/client.ts#L3168) · [setPromptToolSnapshot を呼ぶ箇所](../packages/core/src/core/client.ts#L3227)
2. `getMainSessionBaseSystemPrompt` は明示的なシステム指示があれば正規化し、通常は `getCoreSystemPrompt` へ進む。`resolveInteractionMode` は Zed 統合または stream-json 入力を ACP と判定し、残りを対話 / ヘッドレスに分ける。ホストが質問に応答できるかで案内文が変わる。[getMainSessionBaseSystemPrompt](../packages/core/src/core/client.ts#L688) · [resolveInteractionMode](../packages/core/src/core/prompts.ts#L34)
3. 既定本文の `buildDefaultBasePrompt` はアイデンティティ、行動規範、作業手順、ツールの使い方、対話のしかた、実行環境や Git の扱い等を組み合わせる。Todo の有効化、コードモード、利用可能な宣言などによって記述を選ぶ。プロンプト内のサンドボックス説明はモデルへの情報であり、OS 側の制限を設定するコードは別にある。[buildDefaultBasePrompt](../packages/core/src/core/prompts.ts#L513) · [ツールを選ぶ条件](../packages/core/src/core/prompts.ts#L271) · [実行境界](10_SECURITY.md)
4. 最終的な `systemInstruction` は下表の順序で結合する。空の追加層は区切りも含めて省く。先頭の安定部分を記録し、セッション間で再利用しやすくする意図がコードコメントにも現れる。実際のキャッシュ命中はモデル・エンドポイントに依存する。[getMainSessionSystemInstruction](../packages/core/src/core/client.ts#L2425) · [assembleSystemPrompt](../packages/core/src/core/prompts.ts#L895)

| 順序 | スロット        | 内容と供給元                                                                                                                                                                       |
| ---- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `base`          | 上記で選んだ主指示。既定本文では出力スタイルもここに反映される。                                                                                                                   |
| 2    | `mediaGuidance` | マルチモーダル入力の縮小・省略などをどう解釈するかの案内。構成に応じて追加。                                                                                                       |
| 3    | `contextFiles`  | `config.getUserMemory()` の内容。階層的なコンテキストファイルの読込みは `Config.refreshHierarchicalMemory` を追う。[設定への取り込み](../packages/core/src/config/config.ts#L5751) |
| 4    | `appendPrompt`  | 利用者が追加したシステム指示。ベースに続く追記として扱う。                                                                                                                         |
| 5    | `autoMemory`    | `config.getAutoMemoryPrompt()` の戻り値。上の安定部分と区別して末尾に置く。                                                                                                        |

**前段階のコメントへの補足。** `learning-ja` の `prompts.ts` 冒頭には `QWEN_SYSTEM_MD` を「プロンプト全体の置き換え」とする説明がある。対象コミットの実装で差し替わる範囲はベース本文である。この分岐では既定のスタイルやアイデンティティは加えず、外側の組立てでメモリや追記などが引き続き合成される。また、有効にしたファイルが存在しない場合は `loadCoreSystemPromptSource` が例外を投げる。誤ったファイル指定はモデルに問い合わせる前に調べられる。[ファイルを読む処理](../packages/core/src/core/prompts.ts#L728) · [ベース選択](../packages/core/src/core/prompts.ts#L800) · [外側での合成](../packages/core/src/core/client.ts#L2439)

## 2　時々刻々変わる情報を履歴へ入れる

```mermaid
flowchart TD
  A["Config・ツール一覧・実行モード"] --> B["getMainSessionSystemInstruction"]
  B --> C["LlmChat の systemInstruction"]
  A --> D["getInitialChatHistory"]
  D --> E["起動時の user エントリーと過去の履歴"]
  F["ユーザー入力・IDE 差分・条件付きリマインダー"] --> G["LlmClient.sendMessageStream"]
  G --> H["今回の user parts"]
  E --> I["getRequestHistory が作る送信用履歴"]
  H --> I
  J["ToolRegistry の functionDeclarations"] --> K["LlmChat.setTools"]
  C --> L["ContentGenerator に渡す要求"]
  I --> L
  K --> L
```

`getInitialChatHistory` は MCP サーバー案内、利用可能スキル、起動時の環境、Git 状態、遅延ツールという順で、存在する要素だけを `Part[]` に詰める。これを `role: 'user'` の前置き一件として復帰履歴の前に置く。全要素が空なら前置きも空である。Git 状態のようにリポジトリごとに変わる情報を、固定のシステム指示から分離している。[getInitialChatHistory](../packages/core/src/core/environmentContext.ts#L709) · [前置きの具体的な順序](../packages/core/src/core/environmentContext.ts#L754)

各ターンの `LlmClient.sendMessageStream` では、元の要求から `requestToSend` を作る。IDE 情報を使う場合は差分等をテキスト Part に差し込み、該当するターンにリマインダーを加える。日付の案内は既に通知したか確認する。ツール結果の後にメモリを足す経路では、結果が先頭に必要というプロトコル上の理由で末尾へ加える。最後に `Turn.run` の引数が決まる。「リマインダーがある」という文字列検索だけでは、実際にそのターンで送られたかは判定できない。[requestToSend の構築](../packages/core/src/core/client.ts#L5307) · [条件付きの挿入](../packages/core/src/core/client.ts#L5456) · [ツール結果ターン](../packages/core/src/core/client.ts#L5666) · [Turn.run への引渡し](../packages/core/src/core/client.ts#L5800)

さらに `LlmChat.getRequestHistory` は送信用コピーを作り、必要な場合に `movePromptContextAheadOfUserText` を適用する。各 user エントリーで利用者本文の**後ろに連続した**注入コンテキストを本文の前に移す。先頭の関数結果、再添付画像用の境界以後など、位置を動かせない部分がある。この処理により、transcript に記録された Part の順序と、HTTP 側でモデルが最後に読む Part の順序が異なり得る。リマインダー形式は整形・並べ替えの目印で、文字列自体が権限の証明になる設計ではない。[getRequestHistory](../packages/core/src/core/llm-chat.ts#L3173) · [movePromptContextAheadOfUserText](../packages/core/src/core/prompt-context-order.ts#L67)

## 3　ツールの説明と宣言を一致させる

`LlmClient.setTools` は起動後にもレジストリから宣言を取り直し、列が空なら空配列、あれば `[{ functionDeclarations: ... }]` をチャットに設定する。MCP の追加案内も更新する。一方で起動時のツール説明文を決めるスナップショットは、遅延ツールを一つ公開するたびには作り直さない。ここでのトレードオフは、変化するツール一覧を届けることと、長いシステム指示の先頭を安定させることの両立である。[setTools](../packages/core/src/core/client.ts#L1649) · [起動時スナップショットの用途](../packages/core/src/core/client.ts#L3209) · [外部ツールの検出](09_MCP.md)

**読解例。** ユーザーが「現在のディレクトリの一覧を表示して」と入力し、テスト設定で `list_directory` を有効にしたとする。システム指示にはツール利用方針、履歴の最新 user メッセージには依頼、宣言には名前と引数スキーマが入る。モデルが返す function call は次に実行を評価するための提案である。既存の統合テストでは模擬モデルから同じ呼び出しを返し、有効な場合は一覧が結果に含まれ、既定設定では利用不可を示す内容になることを確認している。指示文・宣言・実行可能性を切り分ける例になる。[list_directory テスト](../integration-tests/cli/list_directory.test.ts#L55) · [処理されたデータをたどる](18_DATA_FLOW.md)

## 別の実装を読むとき

要約生成には専用の `getCompressionPrompt` がある。主会話への回答と違い、次回の文脈復元に必要な事項をまとめるためのものだ。Harness の実装にも別の組立てがあり、`resolveEffectivePromptSource` がソースを解決し、`buildSystemPromptResultForTurn` が既定の assembler や選択済みの固定本文を使う。既定経路では stable、dynamic のセクションを分け、SDK と他の呼び出し元で append の扱いを分岐する。設定名が似ていても、対象の入口がどちらの関数を呼ぶかを先に確かめたい。[getCompressionPrompt](../packages/core/src/core/prompts.ts#L933) · [resolveEffectivePromptSource](../packages/harness/core/src/prompts/effective-prompt.ts#L26) · [buildSystemPromptResultForTurn](../packages/harness/core/src/prompts/build-system-prompt.ts#L60)

**理解度確認。** 「Git 状態を変えたので systemInstruction が変わったはず」と言われたらどこを読むか。まず `getInitialChatHistory` の Git 状態 Part と `getMainSessionSystemInstruction` の層一覧を照合する。次に、確認したい時点がセッションの開始時か、既存セッションの送信時かを分ける。ここまでできれば、変更すべきテストの層も決められる。

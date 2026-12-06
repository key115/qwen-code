# 11　設計パターンを実行時の境界から読む

機能追加の場所を判断するには、**どの時点で、誰が、どの値を持てるか**を調べるとよい。たとえば `LSTool` は利用者に見せる宣言を持ち、`LSToolInvocation` は今回のパスを持ち、スケジューラは他の呼び出しとの実行順を知っている。同じ一覧取得に関係する三者でも、変更に必要な情報は異なる。以下のパターン名は実装を説明するための分類であり、「設計上の効果」とした記述はコードからの解釈である。[LSTool](../packages/core/src/tools/ls.ts#L317)・[LSToolInvocation](../packages/core/src/tools/ls.ts#L85)・[CoreToolScheduler.executeScheduledCalls](../packages/core/src/core/coreToolScheduler.ts#L6066)

## 宣言するオブジェクトと一回分の Command

```mermaid
classDiagram
    class ToolBuilder {
        <<interface>>
        +build(params)
    }
    class DeclarativeTool {
        +schema
        +build(params)
    }
    class BaseDeclarativeTool {
        +build(params)
        +validateToolParams(params)
        #createInvocation(params)
    }
    class LSTool {
        #validateToolParamValues(params)
        #createInvocation(params)
    }
    class ToolInvocation {
        <<interface>>
        +getDefaultPermission()
        +execute(signal)
    }
    class BaseToolInvocation {
        +params
        +getDefaultPermission()
    }
    class LSToolInvocation {
        +getDefaultPermission()
        +execute(signal)
    }
    ToolBuilder <|.. DeclarativeTool
    DeclarativeTool <|-- BaseDeclarativeTool
    BaseDeclarativeTool <|-- LSTool
    ToolInvocation <|.. BaseToolInvocation
    BaseToolInvocation <|-- LSToolInvocation
    LSTool ..> LSToolInvocation : createInvocation
    CoreToolScheduler ..> ToolInvocation : execute
```

`BaseDeclarativeTool.build` は **Template Method** として読める。順序は「引数検証 → 成功したら個別の呼び出しを組み立てる」で共通、値検査と組み立て方はサブクラスに委ねる。`LSTool.validateToolParamValues` が相対パスを拒み、`createInvocation` が `Config` と確定した引数を渡す。実行の依頼を一個の値としてキューに保持できるので、これは Command の具体例にもなる。Java のサービスで共有されるメンバー変数に「今回のパス」を保存すると、二件目が一件目を上書きし得る。ここではレジストリに残る宣言オブジェクトを共有しても、呼び出しごとに別の invocation を持てる。[BaseDeclarativeTool.build](../packages/core/src/tools/tools.ts#L526)・[LSTool.createInvocation](../packages/core/src/tools/ls.ts#L381)・[ScheduledToolCall](../packages/core/src/core/coreToolScheduler.ts#L735)

**設計上の効果と代償。** 検証・権限・実行を個別にテストできる。その反面、単純な一覧取得でも宣言、実行単位、登録、出力の四箇所を読む必要がある。また、`buildAndExecute` は実装上 `build` の直後に `execute` する便宜メソッドである。これを直接呼んで緑になるテストは、ホストが承認や拒否を正しく処理した証拠にはならない。[DeclarativeTool.buildAndExecute](../packages/core/src/tools/tools.ts#L447)・[権限評価の呼び出し](../packages/core/src/core/coreToolScheduler.ts#L4231)・[単体テストの呼び出し方](../packages/core/src/tools/ls.test.ts#L24)

## Registry と非同期 Factory

通常の一覧ツールの登録箇所は `new LSTool(this)` をクロージャに包み、`registerLazy` に渡す。`ToolRegistry` は「名前から生成関数」「名前から作成済み実体」「今進行中の生成」の三種類を区別する。`ensureTool` ではキャッシュに続いて進行中の Promise を確認する。成功時は実体を登録しファクトリと進行中の記録を消し、失敗時は進行中の記録を消して例外を再送出する。後続の呼び出しが再試行できる。これは同期の `Map.computeIfAbsent` だけでは表しにくい非同期の競合で、二つの呼び出しが一度しか生成しないことを検査するテストがある。[登録するクロージャ](../packages/core/src/config/config.ts#L14440)・[ToolRegistry.ensureTool](../packages/core/src/tools/tool-registry.ts#L610)・[並行要求のテスト](../packages/core/src/tools/tool-registry.test.ts#L1776)

**トレードオフ。** 読み込みを後回しにでき、必要なら `warmAll` でまとめて初期化できる。一方、未ロードの名前の一覧と実体の一覧は異なる。宣言を一括で取得するコードがキャッシュ済みだけを読めば結果を欠くため、`LlmClient.setTools` は明示的に `warmAll` を待つ。障害調査では、名前が登録済みか、ファクトリが成功したか、公開フィルタに残ったかを順番に確認すると、どの段階で消えたかが分かる。[warmAll](../packages/core/src/tools/tool-registry.ts#L652)・[getFunctionDeclarations](../packages/core/src/tools/tool-registry.ts#L1041)・[setTools](../packages/core/src/core/client.ts#L1649)

## 交換可能な実装と横断的な観測

`ContentGenerator` は単発生成、ストリーム生成、埋め込みの三つを宣言する。`createContentGenerator` は認証種別等に応じて実装を選ぶため、呼び出し側は共通の契約を使える。例として Anthropic 用の生成器と Gemini / Vertex 系の生成器は別々のモジュールから動的にロードされる。設計上は処理方式を差し替える Strategy と、選択・組み立てを引き受ける Factory の組み合わせとして読める。[ContentGenerator](../packages/core/src/core/contentGenerator.ts#L40)・[createContentGenerator](../packages/core/src/core/contentGenerator.ts#L521)・[プロバイダごとの選択](../packages/core/src/core/contentGenerator.ts#L587)

同じ型を実装しても `LazyContentGenerator` と `LoggingContentGenerator` の役目は異なる。前者はロード用 Promise を保持し、初回利用時などに実体を準備する Proxy として働く。後者は観測を加えつつ元の実装に委譲する Decorator である。生成時の戻り値を追うと、外側が Lazy、ロード後に Logging、その内側がプロバイダという順序になる。UI のボタン一つから毎回実体を作り直す必要はない。[LazyContentGenerator.getGenerator](../packages/core/src/core/contentGenerator.ts#L447)・[ラッパーの組み立て](../packages/core/src/core/contentGenerator.ts#L613)・[LoggingContentGenerator.generateContentStream の委譲](../packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts#L699)

**テストで分けたい失敗。** 生成器を入手する際のロード失敗、API 呼び出し失敗、ストリーム列挙中の失敗は、それぞれ異なる時点で観測される。完了値一個を返すモックでは途中のチャンクや中止時の記録を検証できない。単一応答と列挙可能な応答を使い分ける。ラッパーが付くことで観測処理にも時間と機密情報の取り扱いが発生する。[ContentGenerator の二つの戻り型](../packages/core/src/core/contentGenerator.ts#L40)・[観測用ストリーム処理](../packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts#L608)・[第10章](10_SECURITY.md)

## 依存性注入と構成の集約

`LSTool(config)` の引数は、依存関係を外から渡すコンストラクタ注入である。個別の呼び出しはそこから `getFileService()`、`getWorkspaceContext()` などを参照する。依存を一か所で配線できる一方、コンストラクタの引数だけを見ても必要な能力を列挙できない。Java の DI コンテナが自動注入することを前提とせず、どのファクトリが `Config` を渡すかまで追うとよい。テスト用の `Config` に必要なスタブが並ぶのは、この依存範囲の裏返しである。[LSTool コンストラクタ](../packages/core/src/tools/ls.ts#L320)・[ファイルフィルタへの委譲](../packages/core/src/tools/ls.ts#L213)・[ls.test.ts の構成](../packages/core/src/tools/ls.test.ts#L43)

さらに `FileSystemService` のように、I/O の契約自体を交換できる場所もある。`StandardFileSystemService` は標準の実装、`Config.setFileSystemService` は別実装を設定する場所で、内部 sandbox と委譲サービスの併用は明示的に拒否する。`ReadFileToolInvocation.execute` はオプションの `withReadFile` が存在すればその所有下で操作を実行する。能力の有無を見て動作を変えるため、両方の分岐をテストしないと一方だけが壊れ得る。全ファイル I/O がこのインターフェースを通るわけではなく、一覧ツール自身は Node の `fs` を使う。[FileSystemService](../packages/core/src/services/fileSystemService.ts#L153)・[StandardFileSystemService](../packages/core/src/services/fileSystemService.ts#L396)・[setFileSystemService](../packages/core/src/config/config.ts#L13032)・[ReadFileToolInvocation.execute](../packages/core/src/tools/read-file.ts#L145)・[LSToolInvocation.listDirectory](../packages/core/src/tools/ls.ts#L175)

## UI を交換できる通知境界

スケジューラは `onToolCallsUpdate` や `onAllToolCallsComplete` を受け取り、状態更新や完了をホストに知らせる。非対話処理側は完了時に Promise を解決する。OpenTUI のクライアントツール実行では、同じスケジューラに別の関数を渡し、`awaiting_approval` を待機表示に変換する。後者は OpenTUI のクライアント起点呼び出しの例であり、すべての UI 処理がここを通るという意味ではない。[CoreToolSchedulerOptions](../packages/core/src/core/coreToolScheduler.ts#L1644)・[executeToolCall の完了処理](../packages/core/src/core/nonInteractiveToolExecutor.ts#L76)・[clientToolEvents](../packages/cli/src/ui/opentui/client-tool-run.ts#L56)

**設計上の効果と代償。** コアは画面部品に依存せず、テストでコールバックを差し替えられる。一方、状態変化と終端を別々に通知するため、「最終状態の表示」「Promise の解決」「ツールが副作用を起こした時点」を同一視すると調査を誤る。`onAllToolCallsComplete` 自体が非同期であれば、スケジューラはその完了も待つ。[完了通知の await](../packages/core/src/core/coreToolScheduler.ts#L8981)・[状態通知](../packages/core/src/core/coreToolScheduler.ts#L9234)

## どの層に変更を入れるか

| 課題                                                 | 最初に調べる実装                                                                                                                                             | 理由                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| 入力値の形式は一緒だが、一覧の表示件数だけ調整したい | [LSToolInvocation.listDirectory](../packages/core/src/tools/ls.ts#L258)                                                                                      | ドメイン処理にツール固有の件数と設定値を組み合わせる箇所がある       |
| API が正常でもプロバイダ横断の観測に時刻を追加したい | [LoggingContentGenerator](../packages/core/src/core/loggingContentGenerator/loggingContentGenerator.ts#L184)                                                 | 生成 API ごとに処理と観測を分けられる。何を保存するかは検討が必要    |
| ツールの結果は正しいが、承認待ちを表示できない       | [clientToolEvents の待機通知](../packages/cli/src/ui/opentui/client-tool-run.ts#L87)・[WaitingToolCall](../packages/core/src/core/coreToolScheduler.ts#L821) | 状態が作られたか、通知されたか、表示側が受け取ったかを切り分けられる |

**理解度確認。** テストで `ensureTool` を並行に二回呼ぶとき、「戻った実体が同じ」だけで十分だろうか。副作用を持つファクトリであれば生成回数自体も重要である。続いて、`Config` の偽物を使うテストと、一時ディレクトリに実際にファイルを作るテストがそれぞれ何を保証するか説明してみよう。[並行初期化テスト](../packages/core/src/tools/tool-registry.test.ts#L1776)・[ファイルシステムを使う一覧テスト](../packages/core/src/tools/ls.test.ts#L20)

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookDiagnosticsSnapshot } from '@qwen-code/core';

/**
 * 会话与宿主之间的通道：出站事件 + 反向请求。
 *
 * 会话负责「发生了什么」，宿主负责「这在 wire 上长什么样」：会话不构造帧、不认识 subtype
 * 字符串、不做 request_id 关联；宿主不碰会话内部状态、不决定排队与 turn 时序。
 *
 * 日本語
 * セッションとホストの間の通信路: 送出イベント + 逆方向リクエスト。
 *
 * セッションは「何が起きたか」を、ホストは「それが wire 上でどう見えるか」を担当する。
 * セッションはフレームを組み立てず、subtype 文字列を知らず、request_id の対応付けもしない。
 * ホストはセッション内部状態に触れず、キューイングやターンのタイミングを決めない。
 *
 * 【補足】このファイルの役割: ThreadSession（thread-session/threadSession.ts）とホスト
 * （SDK の stream-json 接続層や daemon 接続層など、wire プロトコルを話す側）の境界となる型を
 * すべて定義する。主な型:
 * - ThreadEvent / ThreadNotice: セッション → ホストへ流すイベント（ホストが wire フレームに変換）
 * - ThreadHostRequests: セッション → ホストへの逆方向リクエスト（権限確認、hook 実行、MCP 転送など）
 * - ThreadHost / ThreadCallContext: セッション単位 / 呼び出し単位の 2 つのスコープ
 * Java でいえば「ポート（port）」に当たる interface 群で、アダプタ実装はホスト側にある。
 * `{ kind: 'xxx'; ... } | { kind: 'yyy'; ... }` は判別可能ユニオン（discriminated union）で、
 * `kind` を switch すると各分岐で型が自動的に絞り込まれる（Java の sealed interface + パターンマッチに近い）。
 */

import type {
  Config,
  PermissionPolicySnapshot,
  SDKMessage,
} from '@qwen-code/core';
import type { ThreadSessionDeclarations } from './threadSessionTypes.js';

// ===========================================================================
// 终止原因
// 終了理由
// ===========================================================================

/**
 * 会话自行终止的原因。turn 级错误不在这里——那是 `turnFailed` 事件，会话仍然活着；
 * 这里只有「会话本身已经结束」的情形。翻译成上游形状（如退出码）是宿主的责任。
 *
 * 日本語
 * セッションが自ら終了した理由。ターン単位のエラーはここに含めない（それは `turnFailed`
 * イベントで、セッションは生きている）。ここには「セッション自体が終わった」ケースだけがある。
 * 上流の形（終了コードなど）への変換はホストの責任。
 */
export type ThreadTerminationReason =
  /** 会话自行正常收尾（例如上游输入流结束）。 （セッションが自ら正常に終了した（例: 上流の入力ストリームが終わった）） */
  | { kind: 'ended' }
  /** 逃逸出会话主循环的不可恢复错误：装配失败、协议错误、未捕获异常。 （セッションのメインループから漏れ出た回復不能なエラー: 組み立て失敗、プロトコルエラー、未捕捉の例外） */
  | { kind: 'runtime_error'; error: Error };

// ===========================================================================
// 出站：会话产出，宿主装帧
// 送出方向: セッションが生成し、ホストがフレームに組み立てる
// ===========================================================================

/**
 * 命令生命周期状态。队列派发、turn 循环与 teardown 都可能对同一命令报终态，
 * 去重是会话的责任：宿主收到的每次状态转移恰好一次，因此无需自己维护状态。
 *
 * 日本語
 * コマンドのライフサイクル状態。キューのディスパッチ、ターンループ、teardown のいずれもが
 * 同じコマンドの終端状態を報告し得るが、重複排除はセッションの責任。ホストは各状態遷移を
 * ちょうど 1 回だけ受け取るので、自分で状態を管理する必要はない
 * （重複排除の実装は command/commandLifecycle.ts の CommandLifecycleDedupe）。
 * 【補足】queued → started → completed / cancelled、または queued → discarded（実行されずに破棄）。
 */
export type ThreadCommandState =
  | 'queued'
  | 'started'
  | 'completed'
  | 'cancelled'
  | 'discarded';

/**
 * 会话能力快照。宿主把它帧化成上游的「会话已就绪」通知（SDK 下是 `system/init`）；
 * 不发就等于把能力全关掉，时机由会话决定（握手回包前与每轮提交前），因此它是事件
 * 而不只是 `initialize` 的返回值。
 *
 * 日本語
 * セッションの機能スナップショット。ホストはこれを上流向けの「セッション準備完了」通知
 * （SDK では `system/init`）にフレーム化する。送らなければ機能をすべて無効にしたのと同じで、
 * 送るタイミングはセッションが決める（ハンドシェイク応答の前と各ターン送信の前）。そのため
 * これは `initialize` の戻り値ではなくイベントとして扱う。
 */
export interface ThreadSessionSnapshot {
  readonly sessionId: string;
  readonly cwd: string;
  readonly model: string;
  readonly permissionMode: string;
  readonly tools: readonly string[];
  readonly mcpServers: ReadonlyArray<{ name: string; status: string }>;
  readonly slashCommands: readonly string[];
  readonly skills: readonly string[];
  readonly agents: readonly string[];
  readonly plugins: ReadonlyArray<{ name: string; path: string }>;
  readonly outputStyle: string;
  readonly apiKeySource: string | undefined;
  readonly version: string;
}

/** 前台 Shell 的有界输出预览；不改变工具执行或最终结果。 （フォアグラウンド Shell の上限付き出力プレビュー。ツールの実行や最終結果には影響しない） */
export interface SessionToolProgress {
  kind: 'toolProgress';
  parentToolUseId?: string;
  toolUseId: string;
  toolName: string;
  executionId: string;
  sequence: number;
  phase: 'running' | 'ended';
  startedAtMs: number;
  elapsedMs: number;
  output: string;
  totalBytes?: number;
  totalLines?: number;
  previewTruncated?: boolean;
}

/**
 * 会话级状态通知。宿主决定各自的 wire 形状（subtype 字符串、字段名、能力位门禁）。
 * 载荷一律是产品数据而非 wire 投影，且每个成员必须带齐渲染该帧所需的全部字段——
 * 宿主拿不到会话状态，少一个字段就是静默丢失的 wire 字段。
 *
 * 日本語
 * セッション単位の状態通知。それぞれの wire 上の形（subtype 文字列、フィールド名、機能ビットに
 * よる送出可否）はホストが決める。ペイロードはすべて wire 投影ではなくプロダクトのデータで、
 * 各メンバーはそのフレームの描画に必要なフィールドをすべて揃えなければならない。ホストは
 * セッション状態を参照できないので、フィールドが 1 つ欠けるとそれは黙って失われた wire フィールドになる。
 */
export type ThreadNotice =
  | { kind: 'permissionPolicyChanged'; policy: PermissionPolicySnapshot }
  | { kind: 'hookDiagnostics'; snapshot: HookDiagnosticsSnapshot }
  /** 前台命令执行进度，载荷由宿主转换为对应通知。 （フォアグラウンドコマンドの実行進捗。ペイロードはホストが対応する通知に変換する） */
  | SessionToolProgress
  /** 可用模型目录或当前模型变了。 （利用可能なモデル一覧、または現在のモデルが変わった） */
  | {
      kind: 'availableModelsChanged';
      models: readonly unknown[];
      currentModel: string | undefined;
    }
  /** 命令目录变了。载荷是目录快照，宿主负责投影成 wire 的 commands 形状。 （コマンド一覧が変わった。ペイロードは一覧のスナップショットで、wire の commands 形式への投影はホストが担う） */
  | { kind: 'commandsChanged'; commands: readonly unknown[] }
  /** 会话产物快照变了；changedArtifacts 只包含本次观察新增或更新的产物。 （セッション成果物（artifact）のスナップショットが変わった。changedArtifacts は今回の観測で追加・更新された成果物だけを含む） */
  | {
      kind: 'artifactsChanged';
      artifacts: readonly unknown[];
      changedArtifacts?: readonly unknown[];
    }
  /**
   * 权限模式视图变了。wire 上这一帧的 `status` 恒为 null、真正的内容在
   * `permissionMode`，且取原始视图还是 SDK 映射视图由会话按控制面形态决定后才交出来。
   *
   * 日本語
   * 権限モードの見え方が変わった。wire 上のこのフレームの `status` は常に null で、実際の内容は
   * `permissionMode` にある。元のビューと SDK 向けにマッピングしたビューのどちらを渡すかは、
   * 制御方式に応じてセッションが決めてから渡す。
   */
  | { kind: 'statusChanged'; permissionMode: string }
  | { kind: 'planModeChanged'; active: boolean }
  | { kind: 'goalChanged'; goal: unknown; reason?: string }
  | { kind: 'goalCleared'; goalId: string; reason?: string }
  | { kind: 'taskNotification'; notification: unknown }
  /** 三类 hook 事件：载荷就是 core 的 hook 事件负载，原样带出。 （3 種類の hook イベント: ペイロードは core の hook イベントのペイロードそのままで、手を加えずに渡す） */
  | { kind: 'hookStarted'; payload: unknown }
  | { kind: 'hookProgress'; payload: unknown }
  | { kind: 'hookResponse'; payload: unknown }
  /** 记忆与技能演进：载荷是 `{ result }` 里的那个 result。 （記憶とスキル進化（skill evolution）: ペイロードは `{ result }` の中の result） */
  | { kind: 'memoryGeneration'; payload: unknown }
  | { kind: 'memoryConsumption'; payload: unknown }
  | { kind: 'skillEvolution'; payload: unknown }
  /** MCP 授权流要用户补充输入时，先给上游一个「正在询问」的通知。 （MCP 認可フローでユーザーに追加入力が必要なとき、先に上流へ「問い合わせ中」の通知を送る） */
  | { kind: 'elicitationRequested'; payload: unknown }
  /** 上面那次询问结束（无论批准还是取消）。 （上記の問い合わせが終わった（承認・取消のどちらでも）） */
  | { kind: 'elicitationCompleted'; payload: unknown }
  /** 会话内某个 MCP server 的目录变了；宿主据此刷新工具列表。 （セッション内のある MCP サーバーの一覧（ツール等）が変わった。ホストはこれを見てツール一覧を更新する） */
  | {
      kind: 'mcpServerUpdated';
      serverName: string;
      change: 'tools' | 'resources' | 'prompts' | 'status';
      toolsCount?: number;
    };

/**
 * 会话产出的一切。kind 按产出方命名而不是按载荷格式命名（`threadMessage` 是「会话
 * 吐出的一条消息」），载荷格式另见字段注释。载荷直接复用 core 的 `SDKMessage`：再造
 * 一层中立类型双向映射只是纯仪式，两套 schema 一旦漂移就是静默的数据错误。
 *
 * 日本語
 * セッションが生成するすべてのもの。kind はペイロードの形式ではなく生成元に基づいて命名する
 * （`threadMessage` は「セッションが吐き出した 1 件のメッセージ」）。ペイロード形式は各フィールドの
 * コメントを参照。ペイロードは core の `SDKMessage` をそのまま再利用する: 中立な型をもう 1 層
 * 作って双方向に変換するのは単なる儀式で、2 つのスキーマがずれた瞬間に気付かれないデータ誤りになる。
 *
 * 【補足】ThreadEventSink.emit() にこの型の値を渡すと、ホストが wire フレームに変換して送る。
 */
export type ThreadEvent =
  /**
   * 执行内核投影出的一条消息（assistant / user / result / stream_event / system …）。
   * 格式是 `SDKMessage`。
   *
   * 日本語
   * 実行カーネルが投影した 1 件のメッセージ（assistant / user / result / stream_event / system …）。
   * 形式は `SDKMessage`。
   */
  | { kind: 'threadMessage'; message: SDKMessage }
  /** 命令生命周期转移，已按 commandUuid 去重。 （コマンドのライフサイクル遷移。commandUuid で重複排除済み） */
  | {
      kind: 'commandLifecycle';
      commandUuid: string;
      state: ThreadCommandState;
    }
  /** 会话能力快照。 （セッションの機能スナップショット） */
  | { kind: 'sessionSnapshot'; snapshot: ThreadSessionSnapshot }
  /** 会话级状态通知。 （セッション単位の状態通知） */
  | { kind: 'notice'; notice: ThreadNotice }
  /** 一轮对话因不可恢复异常中止；会话仍然活着。 （1 ターンの対話が回復不能な例外で中断した。セッションは生きている） */
  | { kind: 'turnFailed'; error: unknown }
  /** transcript 落盘镜像。 （transcript（会話記録）のディスク書き込みのミラー） */
  | {
      kind: 'transcriptMirror';
      filePath: string;
      entries: readonly unknown[];
    }
  /**
   * 按回放规则回显一条用户消息（worker 的 isReplay user 帧）。两个发起点：
   * 正常轮次派发时的 echo（threadSession.runTurn，宿主拿帧上的 uuid 做
   * checkpoint/rewind 归属），以及上游重发已见过消息时的回执
   * （sessionCommandManager）。出不出一帧由宿主按 --replay-user-messages 门禁。
   *
   * 这是最后一个成员。曾经还有一个 `mcpControlResponse`（MCP 控制面的异步回包），
   * 它只为「handler 返回之后才能写出的回包」而存在、经注入的 writeControlResponse sink
   * 交回宿主。会话链的 MCP 控制模块（`thread-manager/mcp/sessionControl.ts`）八个 handler 全部在
   * 返回前给出结果，那个 sink 连同这个事件一起删了——留着一条没人发射的事件种类，
   * 读的人会以为存在一条异步回包路径。
   *
   * 日本語
   * 再生（replay）ルールに従ってユーザーメッセージを 1 件エコーする（worker の isReplay な user
   * フレーム）。発生源は 2 つ: 通常のターンをディスパッチするときのエコー（threadSession.runTurn。
   * ホストはフレーム上の uuid を checkpoint/rewind の帰属に使う）と、上流が既に見たメッセージを
   * 再送したときの受領通知（sessionCommandManager）。フレームを実際に出すかどうかは、ホストが
   * --replay-user-messages で制御する。
   *
   * これが最後のメンバー。以前は `mcpControlResponse`（MCP コントロールプレーンの非同期応答）も
   * あった。これは「handler が戻った後でしか書き出せない応答」のためだけに存在し、注入された
   * writeControlResponse シンク経由でホストに返していた。セッションチェーンの MCP 制御モジュール
   * （`thread-manager/mcp/sessionControl.ts`）の 8 つの handler はすべて戻る前に結果を出すので、
   * そのシンクはこのイベントごと削除された。誰も発行しないイベント種別を残しておくと、読む人が
   * 非同期の応答経路があると誤解するため。
   */
  | { kind: 'messageReplay'; message: unknown; commandUuid: string };

// 【補足】イベントの受け口。ホストが実装し、ThreadHost.events として渡す。
export interface ThreadEventSink {
  emit(event: ThreadEvent): void;
}

// ===========================================================================
// 反向：会话向宿主要东西
// 逆方向: セッションがホストに何かを要求する
// ===========================================================================

/**
 * 会话可以向上游发起的八种反向请求。参数与返回值刻意让 `unknown` 与具名结构体并存：
 * `canUseTool` 的出入参是产品语义，值得强类型；其余 payload 形状由各自的上游协议定义，
 * 会话只透传，强类型化会把协议形状钉进中立层。
 *
 * 日本語
 * セッションが上流に対して発行できる 8 種類の逆方向リクエスト。引数と戻り値では意図的に
 * `unknown` と名前付きの構造体を併用している: `canUseTool` の入出力はプロダクトの意味を持つので
 * 強く型付けする価値があるが、それ以外のペイロードの形は各上流プロトコルが定義し、セッションは
 * 素通しするだけ。強く型付けするとプロトコルの形を中立層に固定してしまう。
 *
 * 【補足】メソッド名の後ろの `?`（例: `changeModel?(...)`）は「実装しなくてもよい任意メソッド」。
 * 呼び出し側は `host.requests.changeModel?.(...)` のようにオプショナルチェーンで呼ぶ。
 * 必須の 8 種類は elicit / runHookCallback / getModelPolicy / resolveSessionArtifacts /
 * sendMcpMessage / shouldGenerateMemory / shouldReviewSkillEvolution と canUseTool 系【推測】。
 */
export interface ThreadHostRequests {
  /** Optional host model switch implementation; absent hosts write Config directly. */
  // 任意のホスト側モデル切り替え処理。提供しないホストは Config に直接書き込む。
  changeModel?(input: {
    config: Config;
    model: string;
    isTemporary?: boolean;
    persisted?: boolean;
  }): Promise<boolean>;

  /**
   * 会话推理就绪前的身份准备。凭据从哪来、要不要登录属于宿主；缺省视为该宿主不需要
   * 认证（例如基础 ACP），不回退到任何产品实现。
   *
   * 日本語
   * セッションの推論準備が整う前の認証準備。認証情報をどこから得るか、ログインが必要かは
   * ホストの責務。未提供ならそのホストは認証不要（例: 基本的な ACP）とみなし、プロダクト側の
   * 実装へのフォールバックもしない。
   */
  ensureAuthReady?(): Promise<void>;

  /**
   * 会话推理面准备：刷新会话 Config 的推理身份、等待产品模型目录、按目录归一会话模型。
   * 全部是宿主产品逻辑，缺省视为无需额外准备。
   *
   * 日本語
   * セッションの推論面の準備: セッション Config の推論用認証情報を更新し、プロダクトのモデル
   * カタログを待ち、カタログに合わせてセッションのモデルを正規化する。すべてホスト側の
   * プロダクトロジックで、未提供なら追加の準備は不要とみなす。
   */
  prepareInference?(input: ThreadInferencePreparation): Promise<void>;

  /**
   * 执行内核捕获的原始错误（诊断用，不产生 wire）。宿主可按自己的输出形态补充诊断，
   * 缺省即忽略；中止不触发。
   *
   * 日本語
   * 実行カーネルが捕捉した生のエラー（診断用で、wire には何も出さない）。ホストは自分の出力形態に
   * 応じて診断を補ってよく、未提供なら無視する。中断（abort）ではこれは呼ばれない。
   */
  reportQueryError?(error: unknown): void;

  /** 产品网络运行时的代理重建；会话只负责校验入参并写 Config。 （プロダクトのネットワークランタイムのプロキシ再構築。セッションは入力の検証と Config への書き込みだけを担う） */
  prepareProxy?(input: { config: Config; proxy?: string }): Promise<void>;

  /** SDK memory / skill evolution 的宿主实现；未提供表示宿主不启用该能力。 （SDK の memory / skill evolution のホスト実装。未提供ならホストはその機能を有効にしない） */
  memory?: ThreadMemoryHost;

  /**
   * 工具执行前的许可询问，会话阻塞等判决。由宿主决定是否提供：缺席表示没有人可以
   * 应答，会话不装 can_use_tool 控制通道，交给 PermissionRequest hook 串行裁决
   * （无裁决即拒绝）。是否提供属于宿主的参数层判断，会话不解析 argv。
   *
   * 日本語
   * ツール実行前の許可確認で、セッションは判定が出るまでブロックして待つ。提供するかはホストが
   * 決める: 無い場合は応答できる者がいないことを意味し、セッションは can_use_tool 制御チャネルを
   * 設置せず、PermissionRequest hook に順番に判定を委ねる（判定が無ければ拒否）。提供するか否かは
   * ホストが引数レベルで判断することで、セッションは argv を解析しない。
   */
  canUseTool?: ThreadCanUseToolHandler;

  /**
   * 权限询问通道身份，只用于 ask 指标归因：`named_tool` 是第三方审批服务，
   * `stdio_control` 是控制通道。与 `canUseTool` 一起由宿主声明。
   *
   * 日本語
   * 権限確認チャネルの識別子。ask 指標（メトリクス）の帰属付けにのみ使う: `named_tool` は
   * サードパーティの承認サービス、`stdio_control` は制御チャネル。`canUseTool` と一緒にホストが宣言する。
   */
  permissionPromptChannel?: 'stdio_control' | 'named_tool';

  /**
   * 仅作宿主审批通道、不应暴露给模型与 init 快照的工具名（例如
   * `--permission-prompt-tool <tool>` 指定的 MCP 工具）。由宿主按参数层决定。
   *
   * 日本語
   * ホストの承認チャネルとしてだけ使い、モデルや init スナップショットには公開すべきでない
   * ツール名（例: `--permission-prompt-tool <tool>` で指定した MCP ツール）。ホストが引数レベルで決める。
   */
  hiddenToolName?: string;

  /** MCP 授权流需要用户补充输入。 （MCP 認可フローでユーザーの追加入力が必要） */
  elicit(
    payload: unknown,
    options?: ThreadReverseRequestOptions,
  ): Promise<unknown>;

  /** 执行一个上游注册的 hook，回它的输出。 （上流が登録した hook を実行し、その出力を返す） */
  runHookCallback(
    hookName: string,
    payload: unknown,
    options?: ThreadReverseRequestOptions,
  ): Promise<unknown>;

  /** 拉取式模型策略：问上游本次请求该用哪个模型。 （プル型のモデルポリシー: 今回のリクエストでどのモデルを使うべきか上流に尋ねる） */
  getModelPolicy(
    payload: unknown,
    options?: ThreadReverseRequestOptions,
  ): Promise<unknown>;

  /** 让上游解析会话产物快照。 （セッション成果物のスナップショットの解決を上流に依頼する） */
  resolveSessionArtifacts(
    payload: unknown,
    options?: ThreadReverseRequestOptions,
  ): Promise<unknown>;

  /** 把一条 MCP 协议消息转给上游的 in-process MCP server。 （MCP プロトコルメッセージ 1 件を上流のプロセス内（in-process）MCP サーバーへ転送する） */
  sendMcpMessage(
    payload: unknown,
    options?: ThreadReverseRequestOptions,
  ): Promise<unknown>;

  /** 记忆生成门禁：问上游这一轮要不要生成记忆。 （記憶生成のゲート: このターンで記憶を生成すべきか上流に尋ねる） */
  shouldGenerateMemory(
    request: ThreadGateRequest,
    options?: ThreadReverseRequestOptions,
  ): Promise<unknown>;

  /** 技能演进门禁：问上游这一轮要不要做演进复核。 （スキル進化のゲート: このターンで進化レビューを行うべきか上流に尋ねる） */
  shouldReviewSkillEvolution(
    request: ThreadGateRequest,
    options?: ThreadReverseRequestOptions,
  ): Promise<unknown>;
}

// 【補足】memory 用システムプロンプトの更新指示。owner='none' は SDK が関与しない、
// owner='sdk' は SDK 側のプロンプトを使う（単一の prompt か、バンドル種別 full / lean ごとの prompt）。
export type ThreadMemoryPromptUpdate =
  | { readonly owner: 'none' }
  | { readonly owner: 'sdk'; readonly prompt: string }
  | {
      readonly owner: 'sdk';
      readonly promptsByBundle: Readonly<Record<'full' | 'lean', string>>;
    };

export interface ThreadMemoryPreparation {
  readonly memoryEnabled: boolean;
  readonly skillEvolutionEnabled: boolean;
  readonly effectiveMemory?: Record<string, unknown>;
  readonly effectiveSkillEvolution?: Record<string, unknown>;
  readonly memoryPromptUpdate?: ThreadMemoryPromptUpdate;
}

// 【補足】SDK の memory / skill evolution 機能のホスト実装。prepare() で initialize 宣言を
// 解釈し、refresh / flush / drain でセッション中・終了時の記憶生成や反映を行う【推測】。
export interface ThreadMemoryHost {
  prepare(input: {
    readonly declarations: ThreadSessionDeclarations;
    readonly config: Config;
  }): Promise<ThreadMemoryPreparation>;
  refreshMemory(): Promise<void>;
  flushMemory(): Promise<void>;
  flushSkillEvolution(): Promise<void>;
  drain(): Promise<void>;
}

export interface ThreadInferencePreparation {
  readonly config: Config;
  /** settings 里用户选择的 auth type 原文；缺席时宿主按自己的默认策略解析。 （settings でユーザーが選んだ auth type の原文。無い場合はホストが自分の既定方針で解決する） */
  readonly selectedAuthType?: string;
  /** 宿主在 initialize 声明了 catalog-ready initialize。 （ホストが initialize で catalog-ready initialize（モデルカタログ準備後に応答する方式）を宣言した） */
  readonly catalogReadyInitialize: boolean;
  readonly signal: AbortSignal;
}

/**
 * 反向请求的调用选项。`signal` 是取消在途反向请求的唯一机制：会话 abort turn 控制器
 * 即可，宿主挂在信号上的等待自己失败，会话不需要认识任何 wire 标识；缺省时由宿主兜
 * 会话级信号。
 *
 * 日本語
 * 逆方向リクエストの呼び出しオプション。実行中の逆方向リクエストを取り消す唯一の仕組みは
 * `signal`: セッションはターンの AbortController を abort するだけでよく、ホストがシグナルに
 * 結び付けた待機が自ら失敗する。セッションは wire 上の識別子を一切知る必要がない。
 * 省略時はホストがセッション単位のシグナルで補う。
 */
export interface ThreadReverseRequestOptions {
  readonly signal?: AbortSignal;
  /**
   * 逐次超时覆盖。宿主把门禁声明里的等待上界（`ThreadGateRequest.timeoutMs` /
   * `timeoutDescription`）映射到这里，由连接层到点补发 cancel 帧并按超时失败，晚到的
   * 回执被丢弃。缺省按声明策略兜底（门禁类不超时），静态缺省会静默盖掉上游声明。
   *
   * 日本語
   * 呼び出しごとのタイムアウト上書き。ホストはゲート宣言の待機上限（`ThreadGateRequest.timeoutMs` /
   * `timeoutDescription`）をここへ写し、接続層が期限到達時に cancel フレームを追加送信して
   * タイムアウトで失敗させる。遅れて届いた応答は破棄する。省略時は宣言されたポリシーで補う
   * （ゲート系はタイムアウトしない）。静的な既定値を置くと上流の宣言を黙って上書きしてしまう。
   */
  readonly timeout?: { readonly ms: number; readonly description: string };
  /**
   * 本次请求发出于 SessionEnd 收尾窗口内。会话 terminated 后出站一律拒绝，唯一例外是
   * `close()` 里执行的 SessionEnd hook——帧出不去，宿主视角里 hook 就从未触发。标记只在
   * 窗口打开期间、只对 hook 回调通道打，宿主还需校验窗口确实开着。
   *
   * 日本語
   * このリクエストが SessionEnd の後始末ウィンドウ内で発行されたことを示す。セッションが
   * terminated になった後の送出はすべて拒否されるが、唯一の例外が `close()` 内で実行する
   * SessionEnd hook である（フレームが出ていかないと、ホストから見て hook は一度も発火しなかった
   * ことになる）。このマークはウィンドウが開いている間、hook コールバックチャネルに対してだけ付け、
   * ホストもウィンドウが本当に開いているかを検証する必要がある。
   */
  readonly sessionEndCloseout?: boolean;
}

/**
 * 一次「问上游要不要做某件事」的门禁请求。判别信息在 `ThreadHostRequests` 的方法名里；
 * `timeoutMs` / `timeoutDescription` 交给宿主执行——超时是 wire 侧的等待策略，会话只
 * 声明「最多等多久、超时怎么描述」。
 *
 * 日本語
 * 「これをやるべきか」を上流に尋ねる 1 回のゲート（門番）リクエスト。何についての問い合わせかは
 * `ThreadHostRequests` のメソッド名で区別する。`timeoutMs` / `timeoutDescription` の実施はホストに
 * 任せる: タイムアウトは wire 側の待機ポリシーであり、セッションは「最大どれだけ待つか、
 * タイムアウトをどう説明するか」を宣言するだけ。
 */
export interface ThreadGateRequest {
  /** 上游在 initialize 里声明的回调 ID；缺失时仍照发，由宿主自己判定。 （上流が initialize で宣言したコールバック ID。無い場合もそのまま送り、ホストが自分で判断する） */
  readonly callbackId?: string;
  readonly input: Record<string, unknown>;
  readonly timeoutMs: number;
  readonly timeoutDescription: string;
}

/** 记忆与技能演进三类通知的 kind。会话按 kind 产通知，subtype 字符串归宿主。 （記憶とスキル進化の 3 種類の通知の kind。セッションは kind ごとに通知を生成し、subtype 文字列はホストが決める） */
export type ThreadMemoryNoticeKind =
  | 'memoryGeneration'
  | 'memoryConsumption'
  | 'skillEvolution';

/** 一次门禁询问的调用形状；判别信息在方法名里，超时策略由宿主执行。 （1 回のゲート問い合わせの呼び出し形。何の問い合わせかはメソッド名で区別し、タイムアウト方針はホストが実施する） */
export type ThreadGate = (request: ThreadGateRequest) => Promise<unknown>;

// 【補足】ツール実行許可の問い合わせ内容。threadSession 側の権限処理が組み立て、
// ThreadHostRequests.canUseTool に渡す。ホストはこれを SDK の can_use_tool control_request にする。
export interface ThreadCanUseToolRequest {
  readonly toolName: string;
  readonly input: unknown;
  readonly suggestions: readonly unknown[];
  readonly blockedPath: unknown;
  readonly title: string | undefined;
  readonly description: string | undefined;
  /**
   * 本次征询对应的 tool_use 块 id。宿主用它把批准/拒绝归属到会话流里的某一次调用；
   * 缺了它 SDK 的 `canUseTool` 回调只能收到 `undefined`。
   *
   * 日本語
   * この問い合わせに対応する tool_use ブロックの id。ホストはこれで承認/拒否をセッションの
   * ストリーム内のどの呼び出しに属するか結び付ける。無いと SDK の `canUseTool` コールバックは
   * `undefined` しか受け取れない。
   */
  readonly toolUseId: string;
  /** 工具展示名；没有工具定义时回落到 toolName。 （ツールの表示名。ツール定義が無い場合は toolName にフォールバックする） */
  readonly displayName: string;
  /** 权限提示详情，原样上帧；由会话侧的 buildCanUseToolPromptDetails 算好。 （権限プロンプトの詳細。そのままフレームに載せる。セッション側の buildCanUseToolPromptDetails が算出する） */
  readonly details: unknown;
  /**
   * 产品级询问种类。doom-loop 续跑确认用 `repeated_tool_call`，宿主据此渲染专属
   * 提示而不是普通权限卡片；普通权限询问缺席。
   *
   * 日本語
   * プロダクトレベルの問い合わせ種別。doom-loop（同じツール呼び出しの繰り返し）続行の確認では
   * `repeated_tool_call` を使い、ホストはこれを見て通常の権限カードではなく専用の案内を描画する。
   * 通常の権限確認では省略される。
   */
  readonly permissionKind?: 'repeated_tool_call';
  /** 宿主可展示的选项，随 details 一起上帧。 （ホストが表示できる選択肢。details と一緒にフレームに載せる） */
  readonly options?: readonly ThreadCanUseToolPermissionOption[];
}

export interface ThreadCanUseToolPermissionOption {
  readonly outcome:
    | 'proceed_once'
    | 'proceed_always'
    | 'proceed_always_and_save'
    | 'cancel';
  readonly name: string;
  readonly allowed: boolean;
}

// 【補足】許可確認の判定結果。behavior で allow / deny を判別するユニオン型。
// deny の interrupt=true はターン自体を中断することを意味する【推測】。
export type ThreadCanUseToolDecision =
  | {
      behavior: 'allow';
      updatedInput: unknown;
      /**
       * 批准作用域。doom-loop 续跑确认靠它区分「仅此次」与「本次会话内都允许」；
       * 普通权限询问的会话级规则仍走 updatedPermissions，由宿主落进 Config。
       *
       * 日本語
       * 承認のスコープ。doom-loop 続行確認では、これで「今回だけ」と「このセッション中はずっと許可」を
       * 区別する。通常の権限確認でのセッション単位ルールは引き続き updatedPermissions を通り、
       * ホストが Config に反映する。
       */
      permissionScope?: 'once' | 'session' | 'persist';
    }
  | { behavior: 'deny'; message: string; interrupt: boolean };

/** 宿主的许可询问回调；是否提供它决定会话装不装 can_use_tool 控制通道。 （ホストの許可確認コールバック。これを提供するかどうかで、セッションが can_use_tool 制御チャネルを設置するかが決まる） */
export type ThreadCanUseToolHandler = (
  request: ThreadCanUseToolRequest,
  options?: ThreadReverseRequestOptions,
) => Promise<ThreadCanUseToolDecision>;

// ===========================================================================
// 两个作用域
// 2 つのスコープ
// ===========================================================================

/** 会话级宿主通道：构造时给一次。 （セッション単位のホスト通信路: 構築時に 1 回だけ渡す） */
export interface ThreadHost {
  readonly events: ThreadEventSink;
  readonly requests: ThreadHostRequests;
}

/**
 * 调用级上下文：每次能力调用传入，只带本次调用的中止信号与宿主通道。刻意不带「回包」
 * 能力——能力方法用返回值表达结果，会话因此不需要知道 request_id 的存在。
 *
 * 日本語
 * 呼び出し単位のコンテキスト: 機能呼び出しのたびに渡され、その呼び出しの中断シグナルとホスト
 * 通信路だけを持つ。「応答を返す」機能は意図的に持たせていない — 機能メソッドは戻り値で結果を
 * 表すので、セッションは request_id の存在を知る必要がない。
 */
export interface ThreadCallContext {
  /** 本次调用的中止信号；上游取消或连接断开时 abort。 （この呼び出しの中断シグナル。上流の取消や接続断で abort される） */
  readonly signal: AbortSignal;
  readonly host: ThreadHost;
  /**
   * 报告本次调用的执行进度。`side_question` 执行过程中要发进度通知，而该通知在 wire 上
   * 带本次请求的 request_id——会话不知道它，所以进度经 ctx 交回宿主补信封。缺省表示
   * 本次调用不需要进度。
   *
   * 日本語
   * この呼び出しの実行進捗を報告する。`side_question` は実行中に進捗通知を送る必要があり、その
   * 通知は wire 上でこのリクエストの request_id を持つ — セッションはそれを知らないので、進捗は
   * ctx 経由でホストに返し、ホストがエンベロープ（封筒）を補う。省略時はこの呼び出しに進捗は不要。
   */
  readonly progress?: (status: string, retry?: Record<string, unknown>) => void;
}

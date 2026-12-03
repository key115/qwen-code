/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话能力面的数据类型：入参、返回值、队列与声明的形状。
 *
 * 方法签名在 `threadSession.ts` 的具体类上，这里只放跨层流动的数据形状，宿主与会话都
 * import 它，改字段等于改协议映射。命名一律用产品语义而不是 wire 语义
 * （`userMessageId` 而非 `user_message_id`），蛇形到驼峰的转换由宿主编解码器负责。
 *
 * 日本語
 * セッションの機能面で使うデータ型: 引数、戻り値、キュー、宣言の形。
 *
 * メソッドのシグネチャは `threadSession.ts` の具象クラス側にあり、ここには層をまたいで流れる
 * データの形だけを置く。ホストとセッションの両方がこれを import するので、フィールドを変えることは
 * プロトコルのマッピングを変えることに等しい。命名は wire ではなくプロダクトの意味に揃える
 * （`user_message_id` ではなく `userMessageId`）。スネークケースからキャメルケースへの変換は
 * ホストのエンコーダ/デコーダ（codec）が担う。
 *
 * 【補足】このファイルの役割: ThreadSession の公開メソッド（submitMessage / interrupt /
 * initialize / setGoal / mcp_* など）の入出力型の置き場。handlers/*.ts が戻り値型として使い、
 * ホスト側（SDK の stream-json 接続層など）がこれを wire フレームへ変換する。
 */

import type { PermissionPolicySnapshot, InboundUserMessage } from '@qwen-code/core';
import type { McpControlResult } from '../../mcp/sessionControl.js';

/** 插话优先级。`now` 打断当前 turn，`next` 排在本轮之后，`later` 排在队尾。 （割り込みメッセージの優先度。`now` は現在のターンを中断し、`next` は今のターンの直後、`later` はキューの末尾に並ぶ） */
export type ThreadMessagePriority = 'now' | 'next' | 'later';

/**
 * 一条待投递的用户消息。直接复用 core 的 `InboundUserMessage`，不另发明中立输入类型：
 * 它与会话的标准输出结构 `SDKMessage` 同为引擎 I/O 层的产物，再造一层再双向映射只是
 * 纯仪式。字段因此是蛇形，由宿主编解码从自己的 wire 形状映射；`uuid` 是命令生命周期的
 * 归组身份，由宿主从帧上取好再传进来，会话不生成也不解释它。
 *
 * 日本語
 * 配送待ちのユーザーメッセージ 1 件。core の `InboundUserMessage` をそのまま再利用し、中立な入力型は
 * 新たに作らない: これはセッションの標準出力構造 `SDKMessage` と同じくエンジン I/O 層の産物で、
 * もう 1 層作って双方向変換するのは単なる儀式。そのためフィールドはスネークケースで、ホストの
 * codec が自分の wire 形から写像する。`uuid` はコマンドライフサイクルをまとめる識別子で、ホストが
 * フレームから取り出して渡す。セッションはこれを生成も解釈もしない。
 */
export type ThreadUserMessage = InboundUserMessage;

/**
 * `submitMessage` 的即时结果，不是 turn 的结果——turn 的进度与终态经事件报出。
 * `rejected`：输入已拒绝，终态已通过事件发出、不进入执行队列。`duplicate`：uuid 已见过
 * （引擎已持久化或队列已接受过），不会为它跑一轮，宿主只会收到补发的 completed 终态与
 * （开了回放时的）一帧 replay。
 *
 * 日本語
 * `submitMessage` の即時結果で、ターンの結果ではない — ターンの進捗と終端状態はイベントで報告する。
 * `rejected`: 入力は拒否され、終端状態はイベントで送出済みで、実行キューには入らない。
 * `duplicate`: uuid は既に見たもの（エンジンが永続化済み、またはキューが受理済み）で、そのために
 * ターンは実行しない。ホストは補完送信される completed 終端状態と、（再生が有効なら）replay
 * フレーム 1 つだけを受け取る。
 */
export interface ThreadSubmission {
  readonly commandUuid: string | undefined;
  readonly disposition: 'queued' | 'duplicate' | 'rejected';
}

/**
 * `interrupt` 的结果。`cancelled` 只在请求了「连带作废排队命令」时出现，此时
 * `stillQueued` 必为空；否则 `stillQueued` 报告打断后仍排着的命令，`cancelled` 为
 * undefined。两个列表的元素都是 commandUuid。
 *
 * 日本語
 * `interrupt` の結果。`cancelled` は「キュー待ちコマンドも一緒に無効化する」ことを要求したときだけ
 * 現れ、そのとき `stillQueued` は必ず空。そうでなければ `stillQueued` が割り込み後もキューに残る
 * コマンドを報告し、`cancelled` は undefined。どちらのリストの要素も commandUuid。
 */
export interface ThreadInterruptResult {
  readonly stillQueued: readonly string[];
  readonly cancelled: readonly string[] | undefined;
}

/**
 * `initialize` 的声明袋：上游在握手时一次性声明本会话要开哪些能力，会话据此改变装配。
 * 字段名一律是产品中立名，宿主胶水负责 wire → 中立的映射，本模块只读中立字段。保持
 * 开放索引签名让宿主透传未映射的键，但本模块消费的每个键都必须在这里点名。多数字段
 * 刻意是 `unknown`：合法值由消费点校验，收窄类型只会把校验挪到编译期。
 *
 * 日本語
 * `initialize` の宣言バッグ: 上流はハンドシェイク時に、このセッションで有効にする機能を一度に宣言し、
 * セッションはそれに応じて組み立てを変える。フィールド名はすべてプロダクト中立の名前で、wire →
 * 中立名の写像はホストのつなぎ層が担い、本モジュールは中立名のフィールドだけを読む。開いた
 * インデックスシグネチャ（`[key: string]: unknown`）を残してホストが未写像のキーも素通しできるように
 * しているが、本モジュールが消費するキーはすべてここに明記しなければならない。多くのフィールドは
 * 意図的に `unknown`: 正しい値かどうかは消費する箇所で検証し、型を狭めても検証がコンパイル時に
 * 移るだけ（実行時の wire 入力は保証されない）。
 *
 * 【補足】消費箇所は主に handlers/initializeHandlers.ts と threadSession.ts の
 * applyInitializeDeclarations()。
 */
export interface ThreadSessionDeclarations {
  // ── 控制面形态 ──
  // ── 制御方式 ──
  readonly permissionMode?: string;
  readonly planMode?: boolean;
  readonly independentPlanModeControls?: boolean;
  readonly promptSuggestions?: boolean;
  // ── 装配开关与能力声明 ──
  // ── 組み立てのスイッチと機能宣言 ──
  readonly goalMaxTurns?: unknown;
  readonly modelPolicyProvider?: boolean;
  readonly resolveSessionArtifacts?: boolean;
  /** Host 是否支持由会话主动交付 Artifact。 （ホストがセッションからの能動的な Artifact 配信に対応しているか） */
  readonly artifactPresentation?: boolean;
  readonly supportsCatalogReadyInitialize?: boolean;
  readonly initializeTimeoutMs?: unknown;
  readonly supportsAvailableModelsUpdate?: boolean;
  readonly supportsCommandsChanged?: boolean;
  /** 宿主能展示异步问题并以普通用户消息回传答案；启用整套异步提问与 Sleep 策略。 （ホストが非同期の質問を表示でき、回答を通常のユーザーメッセージとして返せる。非同期質問と Sleep ポリシー一式を有効にする） */
  readonly asyncUserInteraction?: unknown;
  // ── 提示词与模型 ──
  // ── プロンプトとモデル ──
  readonly systemPrompt?: unknown;
  readonly appendSystemPrompt?: unknown;
  readonly model?: unknown;
  readonly reasoningEffort?: unknown;
  /** wire 上蛇形 `reasoning_effort` 显式为 null 表示「清掉」，由宿主映射成这个标志。 （wire 上のスネークケース `reasoning_effort` が明示的に null なら「クリア」を意味し、ホストがこのフラグに写像する） */
  readonly clearReasoningEffort?: boolean;
  readonly contextWindow?: unknown;
  readonly includePartialMessages?: unknown;
  readonly includeShellProgress?: boolean;
  readonly modelRequestPatches?: unknown;
  readonly skills?: unknown;
  // ── 能力注入 ──
  // ── 機能の注入 ──
  readonly memory?: unknown;
  readonly skillEvolution?: unknown;
  readonly hooks?: unknown;
  readonly mcpServers?: unknown;
  readonly mcpToolOverrides?: unknown;
  /** Runtime config overrides for injected SDK servers, keyed by server name. */
  // 注入した SDK サーバー用の実行時設定の上書き。キーはサーバー名。
  readonly mcpServerConfigOverrides?: unknown;
  /** Per-query `_meta` merged into this session's MCP requests. */
  // このセッションの MCP 要求に統合する、クエリごとの `_meta`。
  readonly mcpRequestMeta?: unknown;
  readonly agents?: unknown;
  readonly [key: string]: unknown;
}

/**
 * `initialize` 的产品快照：回包主体的全部产品事实，由 `sessionInitializeSnapshot.ts`
 * 采集（memory / skillEvolution 两块声明产物由会话在 applyInitializeDeclarations 之后
 * 并入）。wire 回包体不在这里成型：蛇形键名、模型与账号投影、协议能力常量与 `pid`
 * 都由宿主的 initialize 胶水组装，换上游协议时本快照原样复用。
 *
 * 日本語
 * `initialize` のプロダクトスナップショット: 応答本体のプロダクト上の事実すべて。
 * `sessionInitializeSnapshot.ts` が収集する（memory / skillEvolution の 2 つの宣言成果物は、
 * applyInitializeDeclarations の後にセッションが合流させる）。wire の応答本体はここでは形にしない:
 * スネークケースのキー名、モデルとアカウントの投影、プロトコルの機能定数や `pid` はすべてホストの
 * initialize つなぎ層が組み立てるので、上流プロトコルを替えてもこのスナップショットはそのまま使える。
 * 【注意: 実装との差異】このコメントは ThreadInitializeSnapshot の説明だが、直後にあるのは
 * ThreadAgentRegistrationFailure の定義で、ThreadInitializeSnapshot はその次にある（位置がずれている）。
 */
/** 声明未生效的 agent；`name` 缺失表示声明本身没有名字。 （宣言したが有効にならなかった agent。`name` が無いのは宣言自体に名前が無かったことを表す。） */
export interface ThreadAgentRegistrationFailure {
  readonly name?: string;
  readonly error: string;
}

export interface ThreadInitializeSnapshot {
  readonly permissionPolicy: PermissionPolicySnapshot;
  /** 命令目录快照（`buildSdkCommandSnapshot` 的产物，与广播面共用同一份）。 （コマンド一覧のスナップショット（`buildSdkCommandSnapshot` の生成物で、ブロードキャストと同じものを共有）） */
  readonly commands: readonly unknown[];
  readonly agents: ReadonlyArray<{
    name: string;
    description: string;
    model?: string;
  }>;
  /** 声明后注册失败的 agent；只在有失败时出现。 （宣言後に登録に失敗した agent。失敗があるときだけ現れる） */
  readonly agentsFailed?: readonly ThreadAgentRegistrationFailure[];
  readonly skills: ReadonlyArray<{
    name: string;
    description: string;
    source?: string;
  }>;
  readonly outputStyleName: string;
  readonly availableOutputStyleNames: readonly string[];
  /** 只在独立控制面时携带；宿主决定是否放进出站体。 （独立制御方式のときだけ含める。送出本体に入れるかはホストが決める） */
  readonly permissionMode?: string;
  /** 本会话异步提问能力的实际启用状态。 （このセッションで非同期質問機能が実際に有効かどうか） */
  readonly asyncUserInteraction: boolean;
  // ── 声明产物（session.getInitializeDeclarationProducts 并入）──
  // ── 宣言の成果物（session.getInitializeDeclarationProducts で合流）──
  /** memory 声明的有效配置回执。 （memory 宣言の有効設定の受領情報） */
  readonly memory?: Record<string, unknown>;
  /** skill evolution 声明的有效配置回执；宿主装进 wire 的 `evolution.skill`。 （skill evolution 宣言の有効設定の受領情報。ホストが wire の `evolution.skill` に詰める） */
  readonly skillEvolution?: Record<string, unknown>;
}

/**
 * 声明产生的回包附加字段（产品形态）。没有声明时为 undefined，宿主必须只在非
 * undefined 时合并（无条件展开会给回包加上 `memory: undefined` 这种键）；wire 键名
 * 由宿主胶水补。 *
 * 日本語
 * 宣言から生じる応答の追加フィールド（プロダクトの形）。宣言が無ければ undefined で、ホストは
 * undefined でない場合にだけマージしなければならない（無条件にスプレッド展開すると応答に
 * `memory: undefined` のようなキーが付いてしまう）。wire のキー名はホストのつなぎ層が補う。
 */
export interface ThreadInitializeDeclarationProducts {
  readonly memory?: Record<string, unknown>;
  readonly skillEvolution?: Record<string, unknown>;
  readonly agentsFailed?: readonly ThreadAgentRegistrationFailure[];
}

export interface ThreadInitializeResult {
  /** 握手的产品快照。回包 wire 体由宿主组装，本模块不产任何 wire 键名。 （ハンドシェイクのプロダクトスナップショット。応答の wire 本体はホストが組み立て、本モジュールは wire のキー名を一切生成しない） */
  readonly snapshot: ThreadInitializeSnapshot;
  /**
   * 回包出门之后才跑的收尾：artifact 快照恢复、广播面启动、SessionStart hook。宿主写完
   * 回包帧之后必须调它——广播面的命令目录初始指纹取自快照里的 commands，早启动就会把
   * 刚报过的那份目录再发一次变更通知。
   *
   * 日本語
   * 応答送出後に実行する後処理: artifact スナップショットの復元、ブロードキャストの開始、
   * SessionStart hook。ホストは応答フレームを書き終えた後に必ずこれを呼ぶこと — ブロードキャストの
   * コマンド一覧の初期フィンガープリントはスナップショット内の commands から取るため、早く開始すると
   * 報告したばかりの一覧について変更通知をもう一度送ってしまう。
   */
  readonly afterResponseSent: () => Promise<void>;
}

export interface ThreadModelSnapshot {
  readonly model: string;
  readonly reasoningEffort: string | undefined;
}

export interface ThreadPlanModeSnapshot {
  readonly planModeActive: boolean;
  readonly permissionMode: string;
}

/** 目标快照。字段由产品侧的目标模型定义，会话与宿主都只转交。 （目標（goal）のスナップショット。フィールドはプロダクト側の目標モデルが定義し、セッションもホストも受け渡すだけ） */
export type ThreadGoalSnapshot = Record<string, unknown>;

/** 回滚结果。`dryRun` 为真时只描述将会发生什么。 （巻き戻し（rewind）の結果。`dryRun` が真なら何が起きるかを記述するだけ） */
export type ThreadRewindResult = Record<string, unknown>;

// ===========================================================================
// 各能力的返回值。字段名一律驼峰（产品语义），蛇形的 wire 字段名由宿主编解码器映射。
// 各機能の戻り値。フィールド名はすべてキャメルケース（プロダクトの意味）で、スネークケースの
// wire フィールド名へはホストの codec が写像する。
// ===========================================================================

/** plan mode 视图。`planMode` 的载荷由 `buildPlanModeSnapshot` 产出，这里原样透传。 （plan mode のビュー。`planMode` のペイロードは `buildPlanModeSnapshot` が生成し、ここではそのまま素通しする） */
export interface ThreadPlanModeResult {
  readonly planMode: unknown;
}

/**
 * goal 快照。`null` 表示当前没有目标——与 `undefined`（键不出现）在 wire 上是两回事，
 * 因此这里保留 null。
 *
 * 日本語
 * goal のスナップショット。`null` は現在目標が無いことを表す — wire 上では `undefined`
 * （キー自体が現れない）とは別物なので、ここでは null を保持する。
 */
export interface ThreadGoalResult {
  readonly goal: unknown | null;
}

// 【補足】以下は各機能の戻り値型。add_directories は追加できたパス・失敗したパスと理由・
// 追加後の全ディレクトリ一覧を返す。effort / ultracode はフラグ設定の適用結果、proxy / title は
// それぞれ現在値（未設定なら null）。
export interface ThreadAddDirectoriesResult {
  readonly added: readonly string[];
  readonly failed: ReadonlyArray<{ path: string; error: string }>;
  readonly directories: readonly string[];
}

export interface ThreadAppliedFlagSettings {
  readonly applied: {
    readonly effort: string | null;
    readonly ultracode: boolean;
  };
}

export interface ThreadProxyResult {
  readonly proxy: string | null;
}

export interface ThreadSessionTitleResult {
  readonly title: string | null;
}

/**
 * 旁路问答结果。字段名是 `response` 而不是 `answer`，改名即 wire 分叉；
 * `response` 为 null 表示模型没给出文本内容。
 *
 * 日本語
 * 脇道の質問（side question）の結果。フィールド名は `answer` ではなく `response`
 * （名前を変えると wire が分岐する）。`response` が null ならモデルがテキストを返さなかったことを表す。
 */
export interface ThreadSideQuestionResult {
  readonly response: string | null;
  readonly synthetic: boolean;
}

/**
 * 后台任务类能力（`stop_task` / `background_tasks`）的结果。`payload` 为 undefined
 * 表示回包不带 body，与「带一个空对象」在 wire 上是两回事。`afterResponseSent` 承载
 * `flushTaskControlEvents`：顺序是先回包再 flush，而回包由宿主在方法返回之后写，所以
 * flush 必须交回宿主在写完帧之后调，否则任务事件会抢在回包前面出门。
 *
 * 日本語
 * バックグラウンドタスク系機能（`stop_task` / `background_tasks`）の結果。`payload` が undefined なら
 * 応答に body を付けないことを表し、wire 上では「空オブジェクトを付ける」とは別物。
 * `afterResponseSent` は `flushTaskControlEvents` を運ぶ: 順序は「応答 → flush」だが、応答はメソッドが
 * 戻った後にホストが書くので、flush はホストに渡してフレームを書き終えた後に呼んでもらう必要がある。
 * さもないとタスクイベントが応答より先に送出されてしまう。
 */
export interface ThreadTaskResult {
  readonly payload: Record<string, unknown> | undefined;
  readonly afterResponseSent: () => void;
}

/**
 * MCP 控制面能力（8 个 `mcp_*`）的结果。直接复用共享模块的 `McpControlResult`
 * （错误文案是 wire 契约）：宿主把 ok:true 编码
 * 成成功回包帧（`response` 缺省 = 无 payload），ok:false 编码成错误回包帧。
 *
 * 日本語
 * MCP コントロールプレーン機能（8 つの `mcp_*`）の結果。共有モジュールの `McpControlResult` を
 * そのまま再利用する（エラー文言は wire 契約の一部）。ホストは ok:true を成功応答フレーム
 * （`response` 省略 = ペイロード無し）に、ok:false をエラー応答フレームにエンコードする。
 */
export type ThreadMcpResult = McpControlResult;

/** One session's outcome of a daemon-wide MCP reload (`reloadMcpForAllSessions`). */
// デーモン全体の MCP 再読み込み（`reloadMcpForAllSessions`）に対する１セッションの結果。
export type ThreadMcpReloadOutcome =
  | {
      readonly sessionId: string;
      readonly ok: true;
      readonly response?: Record<string, unknown>;
    }
  | { readonly sessionId: string; readonly ok: false; readonly error: string };

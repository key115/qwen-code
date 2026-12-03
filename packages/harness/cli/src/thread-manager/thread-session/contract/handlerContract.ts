/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `handlers/` 内部包的契约。
 *
 * 能力按域分模块，每个模块导出纯函数，第一个参数是会话内部视图，`ThreadSession` 的
 * 方法体是一行委托。handler 不做协议：不构造帧、不认识 subtype、不碰 request_id；可变
 * 会话状态必须经 getter 读，否则快照到旧值。错误一律抛出，由宿主决定 wire code 与文案。
 * 这是内部包不是对外边界，对外窄边界是 `threadSession.ts` 与 `hostContext.ts`。
 *
 * 日本語
 * `handlers/` 内部パッケージの契約。
 *
 * 機能はドメインごとにモジュールへ分け、各モジュールは純粋関数を export する。第 1 引数は
 * セッションの内部ビューで、`ThreadSession` のメソッド本体は 1 行の委譲になる。handler は
 * プロトコルを扱わない: フレームを組み立てず、subtype を知らず、request_id にも触れない。
 * 可変なセッション状態は必ず getter 経由で読む（さもないと古い値のスナップショットになる）。
 * エラーはすべて throw し、wire 上の code と文言はホストが決める。ここは内部パッケージで
 * あって外部境界ではない。外部向けの狭い境界は `threadSession.ts` と `hostContext.ts`。
 *
 * 【補足】このファイルの役割: handlers/*.ts（configurationHandlers / contextHandlers /
 * goalHandlers / initializeHandlers / metaHandlers / modeHandlers / modelHandlers /
 * taskHandlers）が共通で受け取る ThreadSessionInternals インターフェースと、共通エラー型
 * ThreadCapabilityError を定義する。ThreadSessionInternals は thread-session/threadSession.ts の
 * ThreadSession クラスが実装する。Java でいえば「パッケージプライベートなファサード interface」に近い。
 */

import type { Config, TaskRegistry } from '@qwen-code/core';
import type { SessionQueryRunner } from '../query/sessionQueryRunner.js';
import type { LoadedSettings, SettingSource } from '../../../config/settings.js';
import type { CliArgs } from '../../../config/config.js';
import type { SessionPhaseLog } from '../phase-log/sessionPhaseLog.js';
import type { ThreadHost, ThreadSessionSnapshot } from './hostContext.js';
import type {
  ThreadInitializeDeclarationProducts,
  ThreadSessionDeclarations,
} from './threadSessionTypes.js';

/**
 * 能力执行失败的统一错误类型。宿主按 `code` 决定 wire 上的错误 code、按 `message`
 * 决定文案；`code` 缺省时由宿主兜底（SDK 下多数错误回包不带 code，带上就是协议分叉）。
 *
 * 日本語
 * 機能（capability）の実行失敗を表す統一エラー型。ホストは `code` で wire 上のエラー code を、
 * `message` で文言を決める。`code` が省略された場合はホストが既定値で補う（SDK では多くの
 * エラー応答が code を持たず、付けるとプロトコルが分岐してしまう）。
 */
export class ThreadCapabilityError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ThreadCapabilityError';
  }
}

/**
 * handler 能看到的会话内部视图，由 `ThreadSession` 实现并传给同包的 handler。
 * 装配产物一律走方法而不是字段：它们在 `start()` 之后才存在，且 runner 是可替换绑定，
 * 字段快照会读到旧值。
 *
 * 日本語
 * handler から見えるセッションの内部ビュー。`ThreadSession` が実装し、同じパッケージの
 * handler に渡す。組み立て結果（Config や runner など）はフィールドではなく必ずメソッドで
 * 公開する: それらは `start()` の後にしか存在せず、runner は差し替え可能な束縛なので、
 * フィールドにスナップショットすると古い値を読んでしまう。
 */
export interface ThreadSessionInternals {
  // ── 只读依赖 ──
  // ── 読み取り専用の依存 ──
  readonly sessionId: string;
  readonly cwd: string;
  readonly cliArgs: CliArgs;
  /** 会话级宿主通道：出站事件与八个反向请求都经它。 （セッション単位のホスト通信路。送出イベントと 8 種類の逆方向リクエストはすべてここを通る。） */
  readonly host: ThreadHost;
  /**
   * 阶段耗时日志的同一个实例（open_session 创建、沿链路下传）。handlers 用它把
   * initialize 各步记进与装配期同一张汇总表，使「受理 → sessionId → 首 token」可以从
   * 一份日志里读全。
   *
   * 日本語
   * フェーズ所要時間ログの同一インスタンス（open_session で生成し、処理チェーンに沿って渡す）。
   * handlers はこれを使って initialize の各ステップを組み立て期と同じ集計表に記録し、
   * 「受付 → sessionId 確定 → 最初のトークン」を 1 つのログから通して読めるようにする。
   */
  readonly phaseLog: SessionPhaseLog;
  /** 会话级中止信号；长等待与反向请求默认挂它。 （セッション単位の中断シグナル（AbortSignal）。長い待機や逆方向リクエストは既定でこれに連動する。） */
  readonly signal: AbortSignal;
  /** 会话独占的后台任务登记表。 （このセッション専用のバックグラウンドタスク登録表。） */
  readonly taskRegistry: TaskRegistry;
  /**
   * 当前排队 / 在途的本会话命令 uuid。只读收窄：命令的生命周期归
   * `command/sessionCommandManager.ts` 独占，handler 不能 enqueue / cancel / prune。
   *
   * 日本語
   * 現在キュー待ち / 実行中のこのセッションのコマンド uuid。読み取り専用に絞っている:
   * コマンドのライフサイクルは `command/sessionCommandManager.ts` が独占管理し、handler は
   * enqueue / cancel / prune（追加・取消・整理）できない。
   */
  queuedCommandUuids(): readonly string[];
  /**
   * MCP 控制面（8 个 `mcp_*` 能力经 `handle` 委托）。装配产物，
   * 经 getter 读：runner 装好之前、或非 stream-json 输出时是 undefined。
   *
   * 日本語
   * MCP コントロールプレーン（8 つの `mcp_*` 機能は `handle` に委譲される）。組み立て結果なので
   * getter で読む: runner の組み立て前、または stream-json 以外の出力形式では undefined。
   * 【注意: 実装との差異】このコメントの直後に対応するメンバー（getter）が存在しない。
   * 【推測】MCP 制御は mcp/sessionControl.ts の createMcpControlModule() 側へ移され、
   * メンバー宣言だけが削除されてコメントが残ったもの。
   */

  requireConfig(): Config;
  requireSettings(): LoadedSettings;
  /** 当前已装配的 runner；懒建，未建时回 null，不触发装配。 （現在組み立て済みの runner。遅延生成で、未生成なら null を返し、組み立ては起動しない。） */
  peekQueryRunner(): SessionQueryRunner | null;
  /** 触发 runner 装配并等它就绪（memoized，失败可重试）。 （runner の組み立てを起動し準備完了まで待つ。結果はメモ化され、失敗時は再試行できる。） */
  ensureQueryRunner(): Promise<SessionQueryRunner>;
  /** 会话是否已被收尾。收尾期间到达的调用按此短路。 （セッションが終了処理済みか。終了処理中に届いた呼び出しはこれで早期リターンする。） */
  isTerminated(): boolean;

  // ── 会话状态：只能经 getter / setter，解构成局部常量会快照旧值 ──
  // ── セッション状態: getter / setter 経由でのみ扱う。分割代入でローカル定数にすると古い値を固定してしまう ──
  isInitialized(): boolean;
  setInitialized(value: boolean): void;
  isTurnRunning(): boolean;
  getCurrentSettings(): LoadedSettings;
  setCurrentSettings(value: LoadedSettings): void;
  /** 本会话设置加载的来源过滤；undefined = argv 未声明（全来源）。 （このセッションで設定を読み込む際の出どころフィルタ。undefined は argv で未指定（全出どころ）を意味する。） */
  getSettingSources(): readonly SettingSource[] | undefined;
  getPromptSuggestionsEnabled(): boolean;
  setPromptSuggestionsEnabled(value: boolean): void;
  /**
   * 宿主是否用「plan mode 与 permission mode 各自独立」的控制面；影响能力快照里
   * permissionMode 取哪个视图。
   *
   * 日本語
   * ホストが「plan mode と permission mode をそれぞれ独立に扱う」制御方式を使うか。
   * 機能スナップショットで permissionMode をどちらの見方で返すかに影響する。
   */
  isIndependentPlanModeControls(): boolean;
  setIndependentPlanModeControls(value: boolean): void;

  // ── 只有会话能做的动作（handler 不碰会话内部结构）──
  // ── セッション自身にしかできない操作（handler はセッション内部構造に触れない）──
  interruptTurn(): void;
  /** 整批作废排队命令并逐个报 `cancelled` 终态。 （キュー待ちコマンドをまとめて無効化し、1 件ずつ `cancelled` 終端状態を報告する。） */
  cancelQueuedCommands(commandUuids: readonly string[]): void;
  /**
   * 在空闲会话上内联跑一轮（`setGoal` 的 kickoff 借用）。turnRunning 由会话自己记账，
   * handler 不需要也不允许设置它；返回后队列会继续派发。
   *
   * 日本語
   * アイドル中のセッションでその場で 1 ターン実行する（`setGoal` の開始処理が借用する）。
   * turnRunning はセッション自身が記帳するので、handler は設定する必要も権限も無い。
   * 戻った後はキューのディスパッチが再開される。
   */
  runInlineTurn(message: unknown): Promise<void>;
  /**
   * goal 的 idle 续跑：空闲立即 kickoff，result 已出但 turn 仍在收尾时登记 pending，
   * 由会话在真正空闲后补启动一次。handler 不判断 turnRunning。
   *
   * 日本語
   * goal のアイドル時続行: アイドルならすぐ開始し、result は出たがターンがまだ後処理中なら
   * pending として登録し、セッションが本当にアイドルになった後に 1 回だけ追加起動する。
   * handler は turnRunning を判定しない。
   */
  continueGoalIfIdle(): void;
  /** 请求结束会话。等价于宿主调 `close()`，但由会话内部触发。 （セッション終了を要求する。ホストが `close()` を呼ぶのと同等だが、セッション内部から起動する。） */
  endSession(): void;

  // ── 进程级副作用的会话内包装 ──
  // ── プロセス単位の副作用をセッション内で包んだもの ──
  /** 把带外调用产生的后台任务事件立即刷出去。 （帯域外（ターン外）の呼び出しで生じたバックグラウンドタスクイベントを即座に送出する。） */
  flushTaskControlEvents(): void;
  /**
   * 推理面就绪：绑定会话 auth → 等目录可信 → 按目录对齐会话模型。三步必须成对，
   * 理由见 inferenceReadiness.ts。
   *
   * 日本語
   * 推論面の準備完了: セッションの認証（auth）を束縛 → ディレクトリが信頼されるのを待つ →
   * ディレクトリに合わせてセッションのモデルを揃える。3 ステップは必ずセットで行う。
   * 理由は inferenceReadiness.ts を参照。
   */
  ensureInferenceReady(): Promise<void>;
  /**
   * 处理 `initialize` 声明里所有会改变会话装配的部分。字段之间的相对位置是硬约束
   * （resolveSessionArtifacts 早于快照、hooks / agents 早于回包、memory 准备早于
   * runner 的提示词装配），全部由会话一处保证，handler 不参与排序。
   *
   * 日本語
   * `initialize` 宣言のうち、セッションの組み立てを変える部分をすべて処理する。フィールド間の
   * 相対的な順序は厳格な制約（resolveSessionArtifacts はスナップショットより前、hooks / agents は
   * 応答より前、memory の準備は runner のプロンプト組み立てより前）であり、すべてセッションが
   * 1 か所で保証する。handler は順序付けに関与しない。
   */
  applyInitializeDeclarations(
    declarations: ThreadSessionDeclarations,
  ): Promise<void>;
  /**
   * 声明产物（memory / skill evolution 的有效配置回执，产品字段）；没有声明时返回
   * undefined（不能展开一个 undefined）。wire 键位由宿主的回包组装补。
   *
   * 日本語
   * 宣言の成果物（memory / skill evolution の有効設定の受領情報。プロダクト側のフィールド）。
   * 宣言が無ければ undefined を返す（呼び出し側は undefined をスプレッド展開できないので注意）。
   * wire 上のキー配置はホストの応答組み立てで補う。
   */
  getInitializeDeclarationProducts():
    | ThreadInitializeDeclarationProducts
    | undefined;
  /** 回包出门之后 best-effort 恢复宿主侧 artifact 快照；未声明时是空操作。 （応答送出後にホスト側 artifact スナップショットをベストエフォートで復元する。宣言が無ければ何もしない。） */
  recoverHostArtifacts(): void;
  /**
   * 启动会话状态广播面。必须在回包之后调：命令目录 publisher 要用回包里的 commands
   * 当初始指纹，早一步启动就会把刚报过的那份目录再发一次变更通知。
   *
   * 日本語
   * セッション状態のブロードキャストを開始する。必ず応答の後に呼ぶこと: コマンド一覧の
   * publisher は応答に含めた commands を初期フィンガープリントとして使うため、早く開始すると
   * 報告したばかりの一覧について変更通知をもう一度送ってしまう。
   */
  startSessionBroadcast(
    declarations: ThreadSessionDeclarations,
    initialCommands: readonly unknown[],
  ): void;
  /**
   * SessionStart hook：先确保 runner 装配好，再跑一次（一次性，重复调用是空操作）；
   * hook 的 additionalContext 要进 runner 队列。
   *
   * 日本語
   * SessionStart hook: まず runner の組み立てを確実に終え、その後 1 回だけ実行する
   * （一度きりで、重複呼び出しは何もしない）。hook の additionalContext は runner のキューに入れる。
   */
  ensureSessionStartHooks(): Promise<void>;
  /** 产出能力快照并作为事件交出去。握手回包之前、以及每轮提交之前各一次。 （機能スナップショットを生成してイベントとして渡す。ハンドシェイク応答の前と、各ターン送信の前に 1 回ずつ。） */
  emitInitSnapshot(): Promise<void>;
  /** 当前能力快照的数据（不产生事件），供回包合并字段用。 （現在の機能スナップショットのデータ（イベントは発生させない）。応答にフィールドをマージするのに使う。） */
  sessionSnapshot(): Promise<ThreadSessionSnapshot>;
  /** `side_question` 的按调用 id 取消控制器；同 id 并发要拒绝。 （`side_question` を呼び出し id ごとに取り消すための AbortController。同じ id の並行実行は拒否する。） */
  readonly sideQuestionControllers: Map<string, AbortController>;
}

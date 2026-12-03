/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ManagedMcpRefreshTarget } from '@qwen-code/core';


import { createCliSettingsService } from '../config/createCliSettingsService.js';

/**
 * 进程内会话承接方：注册表、生命周期、能力路由与磁盘仓库。具体类，不持有协议知识。
 *
 * 不变量：每个会话的终止恰好上报一次；装配期间的终止不会丢，也不会抢在 opened 之前；
 * 同一 sessionId 同时只有一个在世会话。
 *
 * 日本語
 * プロセス内でセッションを引き受ける側：レジストリ（登録表）、ライフサイクル、機能ルーティング、
 * ディスク上のリポジトリ（transcript 保存先）を担う具体クラス。プロトコルの知識は持たない。
 *
 * 不変条件：各セッションの終了はちょうど 1 回だけ報告される。組み立て中に起きた終了も失われず、
 * opened より先に報告されることもない。同じ sessionId で同時に生きているセッションは 1 つだけ。
 */

// 【補足】このファイルの役割:
// - ThreadManager は 1 プロセス内の全セッション（ThreadSession）を管理する中核クラス。
//   セッションの open / close / delete / rename / fork、各種操作（メッセージ送信、割り込み、
//   モデル変更、MCP 再読み込み、goal、plan モード等）を sessionId で該当セッションへ振り分ける。
// - 生成元: framework/daemonAppFramework.ts、framework/acpAppFramework.ts、
//   framework/headlessAppFramework.ts（入口ごとの Framework が new ThreadManager(...) する）。
//   主な利用者: acp/acpServer.ts、headless/headlessSession.ts、daemon の SDKServer など。
// - セッションの状態は 4 つの Map で管理する:
//   opening（組み立て中）→ sessions（active: 通信路に紐づく稼働中）→ closing（終了処理中）
//   → retiring（通信路は閉じたがバックグラウンドタスクが残る旧世代）。
//   同じ ID を再 open すると generation（世代番号）が増え、新旧を区別できる。
// - プロトコル（ワイヤー形式）の変換は ThreadHost（宿主＝ホスト）側の責務で、ここでは扱わない。

import {
  beginStartupStep,
  clearStartupMilestones,
  getErrorMessage,
  markStartupMilestone,
  runLogger,
  raceWithAbortSignal,
  ResumeReadError,
  type ResumeTranscriptResult,
  type BuiltinPluginContributions,
  type FileSystemService,
  type LoadedPlugin,
  type MCPServerConfig,
} from '@qwen-code/core';
import * as path from 'node:path';
import { sessionManager, type Session } from '@qwen-code/core/sessions';
import type {
  ThreadCallContext,
  ThreadHost,
  ThreadTerminationReason,
} from './thread-session/contract/hostContext.js';
import type {
  ThreadInitializeResult,
  ThreadAddDirectoriesResult,
  ThreadAppliedFlagSettings,
  ThreadGoalResult,
  ThreadInterruptResult,
  ThreadMcpReloadOutcome,
  ThreadPlanModeResult,
  ThreadProxyResult,
  ThreadSessionTitleResult,
  ThreadSideQuestionResult,
  ThreadTaskResult,
  ThreadRewindResult,
  ThreadSessionDeclarations,
  ThreadSubmission,
  ThreadUserMessage,
} from './thread-session/contract/threadSessionTypes.js';
import type { ThreadResumeData } from './thread-session/contract/threadResumeData.js';
import type { ThreadForkRequest } from './thread-session/contract/threadOpenRequest.js';
import type { ThreadSession } from './thread-session/threadSession.js';
import { SessionPhaseLog } from './thread-session/phase-log/sessionPhaseLog.js';
import type { CliArgs } from '../config/config.js';
import { randomUUID } from 'node:crypto';
import {
  ResourceService,
  type BackgroundWindDownPolicy,
  type ConfigParameters,
  type ModelTransportManager,
  type CustomProviderManager,
  type McpManager,
  type Config,
  type SessionMcpManager,
  type QueryEventRuntime,
} from '@qwen-code/core';
import type { SettingsService } from '@qwen-code/resource';
import { createMcpControlModule, reloadSessionMcpServers } from './mcp/sessionControl.js';
import type { McpControlResult } from './mcp/sessionControl.js';
import { DaemonMcpService } from './mcp/admin/daemonMcpService.js';
import { ThreadSessionAlreadyOpenError } from './sessionAlreadyOpenError.js';
import {
  createForkTranscript,
  rollbackForkTranscript,
  toThreadResumeData,
  type CreatedForkTranscript,
} from './open/createForkTranscript.js';

/**
 * open 请求只携带产品数据；wire 键翻译由宿主完成。
 * fork / resume 的会话创建动作归 Manager：目标副本、checkpoint 复制与 SessionState
 * 都在 `start()` 内完成，Manager 不解析 argv。
 *
 * 日本語
 * open リクエストはプロダクト側のデータだけを運ぶ。ワイヤー上のキー名の変換はホストが行う。
 * fork / resume のセッション作成処理は Manager の担当：コピー先の複製、checkpoint のコピー、
 * SessionState の作成はすべて `start()` 内で行う。Manager は argv（コマンドライン引数）を解析しない。
 */
/** close 回包前等 transcript 尾部落盘的上界；超时只告警，不改变 close 成功语义。 （close の応答前に transcript の末尾がディスクに書き出されるのを待つ上限。超過しても警告のみで、close 成功の意味は変えない） */
const TRANSCRIPT_FLUSH_CLOSE_WAIT_MS = 5_000;

// 【補足】セッションを開くときの要求パラメータ。新規・resume（再開）・fork（分岐）の 3 通りを表す。
export interface ThreadOpenRequest {
  readonly businessType?: string;
  readonly businessModelKey?: string;
  /**
   * 宿主声明的会话 id。缺席时由 Manager 派生：
   * - fork：mint 新 id（绝不使用源 id）；
   * - plain resume：沿用 `cliArgs.resume`（续用源身份）；
   * - 新会话：mint 新 id。
   *
   * 日本語
   * ホストが宣言するセッション ID。省略時は Manager が決める:
   * - fork：新しい ID を発行する（元の ID は絶対に使わない）
   * - 通常の resume：`cliArgs.resume` をそのまま使う（元の身元を引き継ぐ）
   * - 新規セッション：新しい ID を発行する
   */
  readonly sessionId?: string;
  /**
   * 会话工作目录，**必填**。daemon 不持有 cwd 概念，进程目录不是任何会话的缺省
   * 工作目录；目录只能由发起方（open_session 帧）逐会话声明。
   *
   * 日本語
   * セッションの作業ディレクトリ。**必須**。daemon は cwd という概念を持たず、プロセスの
   * カレントディレクトリはどのセッションのデフォルト作業ディレクトリでもない。ディレクトリは
   * 要求元（open_session フレーム）がセッションごとに宣言するしかない。
   */
  readonly cwd: string;
  readonly cliArgs: CliArgs;
  /**
   * 会话所属的产品启动面。影响 `customProviderAccessMode` 等产品分支，不改变会话
   * 能力本身；缺省按 SDK（既有嵌入方）。
   *
   * 日本語
   * セッションが属するプロダクトの起動形態。`customProviderAccessMode` などのプロダクト分岐に
   * 影響するが、セッションの機能自体は変えない。省略時は SDK（既存の組み込み利用者）扱い。
   */
  readonly startupMode?: 'sdk' | 'acp' | 'headless';
  /**
   * 会话关闭时等待后台任务的策略。由宿主按入口形态注入；缺省用 core 的
   * `DEFAULT_BACKGROUND_WIND_DOWN_POLICY`。
   *
   * 日本語
   * セッション終了時にバックグラウンドタスクをどう待つかのポリシー。ホストが入口の形態に応じて
   * 注入する。省略時は core の `DEFAULT_BACKGROUND_WIND_DOWN_POLICY` を使う。
   */
  readonly backgroundWindDownPolicy?: BackgroundWindDownPolicy;
  /**
   * 宿主已经确立的认证类型。ACP 的 IDE 登录/PAT 与环境凭据可能不写回 settings 的
   * `selectedType`，由宿主显式声明；缺省仍从会话 settings 推导。
   *
   * 日本語
   * ホスト側で確定済みの認証タイプ。ACP の IDE ログイン/PAT や環境変数の認証情報は settings の
   * `selectedType` に書き戻されないことがあるため、ホストが明示的に宣言する。省略時は従来どおり
   * セッションの settings から推定する。
   * 【補足】`import('@qwen-code/core').AuthType` はインライン型 import（型としてだけ参照する書き方）。
   */
  readonly authType?: import('@qwen-code/core').AuthType;
  /** plain resume 的 transcript；fork 与新会话缺席。 （通常 resume で読み込む transcript のパス。fork と新規セッションでは無い） */
  readonly resumeTranscriptPath?: string;
  /**
   * 入口已经创建好 fork 副本（headless 的 resume 前置链），Manager 不再重复 fork，
   * 直接使用前置链生成的 resumeData 装配。
   *
   * 日本語
   * 入口側で fork の複製を作成済み（headless の resume 前処理チェーン）であることを示す。
   * Manager は fork を繰り返さず、前処理が作った resumeData でそのまま組み立てる。
   */
  readonly forked?: boolean;
  /** Already-created fork data; avoids reading the target transcript again. */
  // 作成済みのフォークデータ。対象トランスクリプトの再読み込みを省く。
  readonly resumeData?: ThreadResumeData;
  /** 同进程普通恢复候选，不进入任何宿主协议，且与 fork 互斥。 （同一プロセス内での通常 resume の候補。どのホストプロトコルにも載らず、fork とは排他） */
  readonly resumeCandidate?: ResumeTranscriptResult;
  /** 宿主随会话打开声明的动态 MCP server，在 `config.initialize()` 前注入。 （ホストがセッションを開くときに宣言する動的 MCP サーバー。`config.initialize()` の前に注入される） */
  readonly dynamicMcpServers?: Record<string, MCPServerConfig>;
  /** 宿主文件系统包装；ACP 用它把读写转给客户端。 （ホストによるファイルシステムのラッパー。ACP ではファイル読み書きをクライアント（IDE）側へ転送するのに使う） */
  readonly fileSystemServiceFactory?: (
    config: import('@qwen-code/core').Config,
    fallback: FileSystemService,
  ) => FileSystemService;
  /**
   * fork 意图。宿主只做 argv / 存储布局翻译；读源、写目标、复制 checkpoint、
   * 建 SessionState 与失败回滚都由 `start()` 执行。
   *
   * 日本語
   * fork（分岐）の意図。ホストは argv / 保存レイアウトの変換だけを行う。元データの読み込み、
   * コピー先への書き込み、checkpoint の複製、SessionState の作成、失敗時のロールバックは
   * すべて `start()` が実行する。
   */
  readonly fork?: ThreadForkRequest;
  /**
   * 阶段耗时日志的起点实例。由 open_session 在**受理帧的那一刻**创建并传进来，
   * 于是汇总表的「自受理起」覆盖的是接入方看到的整段 `run → session`，而不是从
   * ThreadSession 构造才起算（那会漏掉 open_session 的参数翻译与 transcript 探测）。
   * 可选：Manager 也被非 SDK 入口使用，那些入口不创建它，会话自己兜底建一个。
   *
   * 日本語
   * フェーズごとの所要時間ログの起点インスタンス。open_session が**フレームを受理した瞬間**に作って
   * 渡す。これにより集計表の「受理から」は、利用側から見た `run → session` 全体をカバーする
   * （ThreadSession の構築から数えると、open_session の引数変換や transcript の探索が抜け落ちる）。
   * 任意項目：Manager は SDK 以外の入口からも使われ、それらは作らないので、セッション自身が代わりに作る。
   */
  readonly phaseLog?: SessionPhaseLog;
}

// 【補足】ThreadManager のコンストラクタ引数。Framework（入口ごとの組み立て役）が、
// プロセス共通の資源（MCP プール、モデル通信層、権限マネージャ等）を注入する（DI）。

export interface ThreadManagerParams {
  readonly pluginManagerFactory?: import('@qwen-code/core').PluginManagerFactory;
  readonly getManagedResourcesProvider?: () => Promise<
    import('@qwen-code/core').ManagedResourcesProvider | undefined
  >;
  /**
   * 逐会话建宿主通道。出站事件与八个反向请求都在里面，因此**它就是 Manager 的出站口**——
   * 不需要再单独注入一个 transport：宿主实现 `events.emit` 时自己决定怎么装帧、写到哪。
   *
   * 日本語
   * セッションごとにホストとの通信路を作る。送出イベントと 8 種類の逆方向リクエスト（ホストへの問い合わせ）が
   * すべてここに含まれるので、**これこそが Manager の出口**である。transport を別途注入する必要はない。
   * ホストが `events.emit` を実装する際に、フレームの組み立て方と書き出し先を自分で決める。
   */
  readonly createHost?: (sessionId: string) => ThreadHost;
  /**
   * 进程级 ResourceService。daemon（SDKServer）把 root Config 已持有的那一份传进来，使会话面
   * 与 root Config 共用同一个 ResourceService；不传则退化为本类自建（非 daemon 的嵌入入口）。
   *
   * 日本語
   * プロセス単位の ResourceService。daemon（SDKServer）はルート Config が持つものを渡し、
   * セッション側とルート Config で同じ ResourceService を共有させる。渡されなければこのクラスが
   * 自前で作る（daemon 以外の組み込み入口）。
   */
  readonly resourceService?: ResourceService;
  /** 注入时由宿主回收；未注入时本类自建并在 shutdown 回收。 （注入された場合はホストが後始末する。未注入ならこのクラスが作り、shutdown 時に後始末する） */
  readonly settingsService?: SettingsService;
  /** 会话级 provider 工厂；沿装配链传给 Config，每个会话构造独立实例。 （セッション単位の provider（LLM 接続先）ファクトリ。組み立てチェーンを通じて Config に渡り、セッションごとに独立したインスタンスを作る） */
  readonly modelProviderFactory: NonNullable<ConfigParameters['modelProviderFactory']>;
  readonly permissionManager: import('@qwen-code/core').PermissionManager;
  /**
   * 进程级 transport 注册表（Framework 装配单例，构造期钉死）。
   * 新开 ThreadSession 建会话级 provider 时按协议取 transport 要用。
   *
   * 日本語
   * プロセス単位の transport レジストリ（Framework が組み立てるシングルトンで、構築時に固定される）。
   * 新しい ThreadSession がセッション単位の provider を作るとき、プロトコルに応じた transport を取り出すのに使う。
   */
  readonly modelTransportManager: ModelTransportManager;
  readonly customProviderManager?: CustomProviderManager;
  /** Process-level MCP pool owned by the application framework. */
  // アプリケーションの Framework が管理するプロセス共通の MCP プール。
  readonly mcpManager?: McpManager;
  /** Process-level query event runtime owned by the application framework. */
  // アプリケーションの Framework が管理する、プロセス単位のクエリイベントの実行基盤。
  readonly queryEventRuntime?: QueryEventRuntime;
}

/** 生命周期事件。中立词汇，翻译成上游形状是消费方的事。 （ライフサイクルイベント。中立的な語彙で表し、上流の形式への変換は購読側の仕事） */
// 【補足】`type` フィールドで種類を区別する判別可能ユニオン（discriminated union）。
// switch (event.type) で分岐すると、各ケース内で対応するプロパティが型安全に使える。
export type ThreadManagerEvent =
  | { type: 'sessionStarted'; sessionId: string }
  | {
      type: 'sessionTerminated';
      sessionId: string;
      termination: ThreadTerminationReason;
    }
  | { type: 'sessionOpened'; sessionId: string }
  | {
      type: 'sessionClosed';
      sessionId: string;
      /** 被关闭的是哪一代（每次 open 自增，区分同 ID 的新旧两代）。 （閉じられたのはどの世代か。open のたびに増え、同じ ID の新旧世代を区別する） */
      generation: number;
    }
  | { type: 'sessionDeleted'; sessionId: string; deleted: boolean }
  | { type: 'sessionRenamed'; sessionId: string; title: string };

/** active：绑定当前信道的会话；generation 每次 open 自增。 （active：現在の通信路に紐づくセッション。generation は open のたびに増える） */
interface ActiveEntry {
  readonly session: ThreadSession;
  readonly generation: number;
}

/** retiring：信道已关、后台任务还在跑的旧会话。 （retiring：通信路は閉じたが、バックグラウンドタスクがまだ動いている旧セッション） */
interface RetiringEntry {
  readonly session: ThreadSession;
  readonly generation: number;
  /** 唯一会挡住新 open 的东西：旧 writer 内存尾部落盘。 （新しい open を待たせる唯一の要素：旧 writer がメモリ上に持つ末尾をディスクへ書き出すこと） */
  readonly transcriptFlushed: Promise<void>;
  /** drain → dispose → 资源释放；open 绝不等它。 （drain → dispose → 資源解放。open はこれを絶対に待たない） */
  teardown: Promise<void>;
}

export type ThreadManagerObserver = (
  event: ThreadManagerEvent,
) => void | Promise<void>;

export class ThreadManager {
  // 【補足】hostProvided は「ホストが提供されるまで待つ」ための Promise。resolve/reject 関数を
  // フィールドに取り出しておき、provideHost() から外部的に完了させる（Java の CompletableFuture
  // に complete() するのと同じ使い方）。`!` は「コンストラクタ内で必ず代入される」とコンパイラに伝える
  // 確定代入アサーション。
  private createHost?: (sessionId: string) => ThreadHost;
  private resolveHost!: () => void;
  private rejectHost!: (error: Error) => void;
  private readonly hostProvided = new Promise<void>((resolve, reject) => {
    this.resolveHost = resolve;
    this.rejectHost = reject;
  });
  private initialization?: Promise<void>;
  private ready = false;
  private builtinPlugins?: BuiltinPluginContributions;

  /** 对象先存在，握手只提交宿主能力，不负责创建或补启动 Manager。 （オブジェクトは先に存在している。ハンドシェイクはホストの機能を渡すだけで、Manager の生成や起動の補完は担わない） */
  provideHost(input: { createHost: (sessionId: string) => ThreadHost }): void {
    if (this.shutdownPromise) throw new Error('ThreadManager is shut down');
    this.createHost ??= input.createHost;
    this.resolveHost();
  }

  // 【補足】ランタイム初期化。ホスト提供を待ち（中断シグナルで打ち切り可能）、settings サービスと
  // 組み込みプラグインを準備して ready にする。`??=` で 1 回だけ実行し、以後は同じ Promise を返す。
  // `void this.initialization.catch(() => {})` は「誰も await していない Promise の reject」が
  // 未処理例外（unhandled rejection）として報告されるのを防ぐためのおまじない。
  initializeRuntime(input: {
    builtinPlugins?: BuiltinPluginContributions;
    signal: AbortSignal;
  }): Promise<void> {
    this.initialization ??= (async () => {
      const done = beginStartupStep('thread_manager.initialize_runtime');
      const hostWaitDone = beginStartupStep(
        'thread_manager.initialize_runtime.wait_host',
      );
      try {
        try {
          await raceWithAbortSignal(this.hostProvided, input.signal);
        } finally {
          hostWaitDone();
        }
        input.signal.throwIfAborted();
        if (this.shutdownPromise) throw new Error('ThreadManager is shut down');
        createCliSettingsService({
          service: this.settingsService,
          environmentPolicy: 'session',
        });
        this.builtinPlugins = input.builtinPlugins;
        this.ready = true;
      } finally {
        done();
      }
    })();
    void this.initialization.catch(() => {});
    return this.initialization;
  }
  /** 已启动的会话（active：绑定当前信道）。 （起動済みのセッション（active：現在の通信路に紐づく）） */
  private readonly sessions = new Map<string, ActiveEntry>();
  /**
   * 信道已关、后台任务还在跑的旧会话。同一个 sessionId 允许 1 个 active + N 个
   * retiring；open 只等最近一代的 transcriptFlushed，绝不等 teardown。
   *
   * 日本語
   * 通信路は閉じたがバックグラウンドタスクがまだ動いている旧セッション。同じ sessionId で
   * active 1 つ + retiring N 個が共存できる。open は最新世代の transcriptFlushed だけを待ち、
   * teardown は絶対に待たない。
   */
  private readonly retiring = new Map<string, Set<RetiringEntry>>();
  /** 每个 sessionId 最近一次的 generation；每次 open 自增。 （sessionId ごとの最新 generation。open のたびに増える） */
  private readonly lastGeneration = new Map<string, number>();
  /** 装配中的会话：同 id 的第二次 open 直接拒绝，不会装两遍。 （組み立て中のセッション。同じ ID の 2 回目の open は即座に拒否し、二重に組み立てない） */
  private readonly opening = new Map<string, Promise<ThreadSession>>();
  /** 收尾中的会话：并发 close 只跑一次收尾。 （終了処理中のセッション。close が並行して呼ばれても後始末は 1 回だけ） */
  private readonly closing = new Map<string, Promise<void>>();
  /**
   * daemon 级全局代理。`undefined` = 从未设置（不覆盖会话自身 argv 的值）；
   * `null` = 显式清除。设置后同步到在世会话，并在之后每次 open 装配完成后继承。
   *
   * 日本語
   * daemon 全体の HTTP プロキシ設定。`undefined` = 一度も設定されていない（セッション自身の argv の値を
   * 上書きしない）、`null` = 明示的に解除。設定すると生存中のセッションへ反映され、以後の open でも
   * 組み立て完了後に引き継がれる。
   * 【補足】undefined と null を意味的に使い分ける TypeScript らしい 3 状態の表現。
   */
  private daemonProxy: string | null | undefined;
  /** 关停是终态；并发调用共用会话收尾与共享资源回收的结果。 （シャットダウンは終端状態。並行呼び出しはセッション後始末と共有資源回収の結果を共有する） */
  private shutdownPromise: Promise<void> | undefined;
  private readonly observers = new Set<ThreadManagerObserver>();
  /**
   * 借用 Framework 注入的共享资源，随会话传递，不负责关闭。
   * 独立嵌入且未注入时才自建，并在 manager 关闭时回收。
   *
   * 日本語
   * Framework が注入した共有資源を借りてセッションへ渡す。閉じる責任は持たない。
   * 単独で組み込まれ注入が無い場合だけ自前で作り、manager の終了時に回収する。
   */
  private readonly resourceService: ResourceService;
  private readonly settingsService: SettingsService;
  private readonly mcpAdmin: DaemonMcpService;

  constructor(private readonly params: ThreadManagerParams) {
    this.resourceService = params.resourceService ?? new ResourceService();
    this.settingsService =
      params.settingsService ??
      createCliSettingsService({ environmentPolicy: 'session' });
    this.mcpAdmin = new DaemonMcpService({
      getMcpManager: () => this.params.mcpManager,
      getSettingsService: () => this.settingsService,
      getPluginManagerFactory: () => this.params.pluginManagerFactory,
      getManagedResourcesProvider: this.params.getManagedResourcesProvider,
      refreshSessions: (options) => this.reloadMcpForAllSessions(options),
    });
    void this.hostProvided.catch(() => {});
    // 直接嵌入也显式 initialize；构造时提供的 host 只满足输入条件。
    // （直接組み込む場合も initialize は明示的に呼ぶ。構築時に渡された host は入力条件を満たすだけ）
    if (params.createHost) this.provideHost({ createHost: params.createHost });
  }

  // ===========================================================================
  // 注册表与生命周期
  // （レジストリとライフサイクル）
  // ===========================================================================

  // 【補足】ライフサイクルイベントの購読。戻り値は購読解除関数（Observer パターン）。
  subscribe(observer: ThreadManagerObserver): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  /**
   * 打开一个会话，返回其 sessionId。装配抛错则 open 失败、不留表项。
   *
   * opening / active 的 id 不再幂等复用：第二个请求直接回 `SESSION_ALREADY_OPEN`
   * （带状态）。close 之后的顺序重开不走这里的分支——close 已把会话移出 active，
   * open 会等 retiring 的 transcriptFlushed 后新建。
   *
   * 日本語
   * セッションを 1 つ開き、その sessionId を返す。組み立てで例外が出たら open は失敗し、登録表に何も残さない。
   *
   * opening / active 中の ID は冪等に再利用しない。2 回目の要求には `SESSION_ALREADY_OPEN`（状態付き）を
   * 返す。close 後に順番に開き直すケースはこの分岐を通らない。close が既にセッションを active から
   * 外しているので、open は retiring の transcriptFlushed を待ってから新しく作る。
   *
   * 【補足】処理の流れ:
   *   1. 初期化が終わっていなければ待つ（resume 候補があればその中断シグナルで打ち切り可能）。
   *   2. sessionId を決定し、phaseLog（所要時間ログ）を用意する。
   *   3. opening / active に同じ ID があれば ThreadSessionAlreadyOpenError。
   *   4. startWithBarrier() で組み立てを開始し、opening に登録して完了を待つ。
   *   5. 組み立て後、resume の読み込み枠を返却し、daemon プロキシを継承、active に登録して
   *      sessionOpened を通知する（以降は後半の処理）。
   */
  async open(request: ThreadOpenRequest): Promise<string> {
    if (!this.ready && this.initialization) {
      await (request.resumeCandidate
        ? raceWithAbortSignal(
            this.initialization,
            request.resumeCandidate.attempt.signal,
          )
        : this.initialization);
    }
    if (this.shutdownPromise) {
      throw new Error('ThreadManager is shut down');
    }
    const sessionId = this.resolveOpenSessionId(request);
    // 声明 id 的入口（SDKServer）从受理帧就带着 phaseLog；由 Manager mint id 的入口
    // 在这里补建，fork 的耗时仍然落在「从 open 受理起」的同一张表里。
    // （ID を宣言する入口（SDKServer）はフレーム受理時点から phaseLog を持っている。Manager が ID を
    //   発行する入口ではここで作る。fork の所要時間も「open 受理から」の同じ表に記録される）
    const phaseLog = request.phaseLog ?? new SessionPhaseLog(sessionId);
    if (!this.ready && this.initialization) {
      const initialization = this.initialization;
      await phaseLog.phase(
        'ThreadManager 初始化',
        'daemon 级会话运行时初始化：共享资源、插件与宿主能力就绪',
        () => initialization,
      );
    }
    if (!this.ready) throw new Error('ThreadManager is not initialized');
    if (this.opening.has(sessionId)) {
      runLogger.log('[thread-manager] session already opening', { sessionId });
      throw new ThreadSessionAlreadyOpenError(sessionId, 'opening');
    }
    if (this.sessions.has(sessionId)) {
      runLogger.log('[thread-manager] session already open', { sessionId });
      throw new ThreadSessionAlreadyOpenError(sessionId, 'active');
    }

    this.validateResumeCandidate(request, sessionId);
    const candidate = request.resumeCandidate;
    // 此点之后所有失败均由 Manager / ThreadSession 收尾，不能靠 open 最终是否成功推断。
    // （ここから先の失敗はすべて Manager / ThreadSession が後始末する。open が最終的に成功したかで推測してはならない）
    // 【補足】resume 候補がある場合は attempt.run() の中で組み立てる（同時 resume 数などの枠管理のため）。
    // 失敗時は必ず attempt.finish() で枠を返す。
    let pending: Promise<ThreadSession>;
    try {
      pending = candidate
        ? candidate.attempt.run(() =>
            this.startWithBarrier(request, sessionId, phaseLog),
          )
        : this.startWithBarrier(request, sessionId, phaseLog);
    } catch (error) {
      await candidate?.attempt.finish();
      throw error;
    }
    pending = pending.catch(async (error: unknown) => {
      await candidate?.attempt.finish();
      throw error;
    });
    this.opening.set(sessionId, pending);
    // 整条链路的入口。cwd 与 resume 意图必须在这里留痕：后续任何一步失败，
    // 都要能回答「当初是按什么参数开的」。resume 只记有无与路径，不记内容。
    // （チェーン全体の入口。cwd と resume の意図はここでログに残す必要がある。後続のどこで失敗しても
    //   「最初どんな引数で開いたか」に答えられるように。resume は有無とパスだけを記録し、内容は記録しない）
    runLogger.log('[thread-manager] opening session', {
      sessionId,
      cwd: request.cwd,
      resuming:
        request.resumeTranscriptPath !== undefined ||
        request.fork !== undefined,
      fork: request.fork !== undefined,
      ...(request.fork === undefined
        ? {}
        : { sourceSessionId: request.fork.sourceSessionId }),
      ...(request.fork !== undefined || request.cliArgs.resume === undefined
        ? {}
        : { sourceSessionId: request.cliArgs.resume }),
    });
    let session: ThreadSession;
    try {
      session = await pending;
    } finally {
      this.opening.delete(sessionId);
    }
    // open 的外层 run() 已收尾，此时归还恢复读取名额；空闲期不再占用或受 60s 时限约束。
    // （open の外側の run() は完了済みなので、ここで resume 読み込みの枠を返す。アイドル期間中は
    //   枠を占有せず、60 秒の制限時間にも縛られない）
    session.releaseResumeLease();

    const generation = (this.lastGeneration.get(sessionId) ?? 0) + 1;
    this.lastGeneration.set(sessionId, generation);
    this.sessions.set(sessionId, { session, generation });
    markStartupMilestone('session_opened', sessionId, {
      resuming:
        request.resumeTranscriptPath !== undefined ||
        request.fork !== undefined,
    });
    // 推理就绪在会话 initialize 时才跑，这里写入的 Config proxy 会先于它生效。
    // （推論の準備はセッションの initialize 時に走るので、ここで Config に書いたプロキシはそれより先に有効になる）
    if (this.daemonProxy !== undefined) {
      session.applyDaemonProxy(this.daemonProxy ?? undefined);
    }
    this.notifyObservers({ type: 'sessionStarted', sessionId });
    this.notifyObservers({ type: 'sessionOpened', sessionId });
    // attach 排在 sessionOpened 之后：会话可能在装配期间就已自行终止，先 attach 会让
    // sessionTerminated 抢在 sessionOpened 前面到观察者手上，而上游按这两个事件维护会话
    // 列表，顺序反了等于先删一个还没加进来的会话。推迟不丢事件——已 resolve 的 promise
    // 事后 attach 照样触发。
    // 日本語
    // termination への attach は sessionOpened の後に置く。セッションが組み立て中に自ら終了している
    // 可能性があり、先に attach すると sessionTerminated が sessionOpened より先に購読者へ届いてしまう。
    // 上流はこの 2 つのイベントでセッション一覧を管理しているので、順序が逆だと「まだ追加されていない
    // セッションを先に削除する」ことになる。遅らせてもイベントは失われない。既に resolve 済みの
    // Promise に後から then を付けても、ちゃんと呼ばれるため。
    void session.termination.then((termination) => {
      this.retire(sessionId, session, termination);
    });
    return sessionId;
  }

  /**
   * 会话 id 的最终决定权在 Manager：宿主显式声明就用它；fork 必须 mint 新 id，
   * 绝不能落到源 id；plain resume 续用源 id；新会话 mint。
   *
   * 日本語
   * セッション ID の最終決定権は Manager にある。ホストが明示すればそれを使う。fork は必ず新 ID を
   * 発行し、元の ID になってはならない。通常 resume は元の ID を引き継ぐ。新規セッションは新 ID を発行する。
   */
  private resolveOpenSessionId(request: ThreadOpenRequest): string {
    if (request.sessionId !== undefined) return request.sessionId;
    if (request.fork) return randomUUID();
    return request.cliArgs.resume ?? randomUUID();
  }

  /**
   * open 的唯一串行点：若同 ID 有 retiring 的旧会话，等**最近一代**的 transcriptFlushed
   * 再建新会话。旧 writer 内存里可能还有未落盘的尾部，新会话 resume 从磁盘读 transcript，
   * 先读后写会缺尾巴；teardown（memory / evolution / autoDream）不在这里等。
   *
   * 日本語
   * open における唯一の直列化ポイント。同じ ID の retiring 中の旧セッションがあれば、**最新世代**の
   * transcriptFlushed を待ってから新しいセッションを作る。旧 writer のメモリにはまだディスクに書かれて
   * いない末尾が残っている可能性があり、新セッションの resume はディスクから transcript を読むので、
   * 書き込みより先に読むと末尾が欠ける。teardown（memory / evolution / autoDream）はここでは待たない。
   * 【補足】reduce で generation が最大のエントリを選んでいる。待機の失敗は catch で無視する。
   */
  private async startWithBarrier(
    request: ThreadOpenRequest,
    sessionId: string,
    phaseLog: SessionPhaseLog,
  ): Promise<ThreadSession> {
    const retiringForId = this.retiring.get(sessionId);
    if (retiringForId && retiringForId.size > 0) {
      const latest = [...retiringForId].reduce((a, b) =>
        a.generation >= b.generation ? a : b,
      );
      await phaseLog.phase(
        '等待旧会话收尾',
        '同 id 上一代会话的 transcript flush',
        () =>
          request.resumeCandidate
            ? raceWithAbortSignal(
                latest.transcriptFlushed.catch(() => undefined),
                request.resumeCandidate.attempt.signal,
              )
            : latest.transcriptFlushed.catch(() => undefined),
      );
    }
    return this.start(request, sessionId, phaseLog);
  }

  /**
   * 关闭会话：只封信道并把会话移入 retiring，后台排干 teardown；
   * close 回包不等待记忆、evolution 等后台任务。
   *
   * 日本語
   * セッションを閉じる。通信路を封鎖してセッションを retiring に移すだけで、teardown は
   * バックグラウンドで排出する。close の応答は memory や evolution などのバックグラウンドタスクを待たない。
   * 【補足】手順（コード中の番号コメントに対応）:
   *   1. closeChannel() で通信路を閉じる（失敗しても退役処理は続ける）。
   *   2. active から外し retiring に登録する（open の待機バリアがここを読むので teardown より前に）。
   *   3. transcript の末尾書き出しを最大 TRANSCRIPT_FLUSH_CLOSE_WAIT_MS だけ待つ。
   *   4. teardown（session.retire()）は await せずに開始し、完了時に retiring から外して sessionClosed を通知する。
   */
  async close(sessionId: string): Promise<void> {
    const existingClose = this.closing.get(sessionId);
    if (existingClose) return existingClose;
    const opening = this.opening.get(sessionId);
    const activeEntry = this.sessions.get(sessionId);
    if (!opening && !activeEntry) {
      runLogger.log('[thread-manager] session already closed', { sessionId });
      return;
    }

    // 先登记 Promise 再执行收尾，让 shutdown 也能等到已在途的 close。
    // （先に Promise を登録してから後始末を実行する。shutdown が実行中の close を待てるようにするため）
    // 【補足】Promise.resolve().then(...) で本体をマイクロタスクに回すことで、下の
    // this.closing.set() が本体の実行より先に確実に行われる。
    const closing = Promise.resolve().then(async () => {
      const entry = this.sessions.get(sessionId);
      if (!entry) {
        const opened = opening ? await opening.catch(() => undefined) : undefined;
        if (!opened) return;
      }
      const current = this.sessions.get(sessionId);
      if (!current) return;
      const { session, generation } = current;
      // 1. 关信道：不 dispose、不退订 turnReview。失败也不阻断退休流程。
      // （1. 通信路を閉じる：dispose はせず、turnReview の購読も解除しない。失敗しても退役処理は止めない）
      let transcriptFlushed: Promise<void> = Promise.resolve();
      try {
        ({ transcriptFlushed } = await session.closeChannel());
      } catch (error) {
        runLogger.warn('[thread-manager] closeChannel failed, retiring anyway', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // 2. active → retiring（teardown 之前必须落位，open 的屏障读这里）。
      // （2. active → retiring へ移す。open の待機バリアがここを読むので、teardown より前に登録しておく必要がある）
      if (this.sessions.get(sessionId) === current) {
        this.sessions.delete(sessionId);
        clearStartupMilestones(sessionId);
      }
      const retiringForId = this.retiring.get(sessionId) ?? new Set<RetiringEntry>();
      this.retiring.set(sessionId, retiringForId);
      const retiringEntry: RetiringEntry = {
        session,
        generation,
        transcriptFlushed,
        teardown: Promise.resolve(),
      };
      retiringForId.add(retiringEntry);
      runLogger.log('[thread-manager] session channel closed, retiring', {
        sessionId,
        generation,
      });
// close 回包前有界等待 transcript 尾部落盘；超时只告警，retiring 保留原 promise。
// （close の応答前に transcript 末尾のディスク書き出しを上限付きで待つ。タイムアウトしても警告のみで、
//   retiring には元の Promise を保持したままにする＝次の open は引き続きそれを待てる）
      const flushSettled = await Promise.race([
        transcriptFlushed.then(() => 'flushed' as const),
        new Promise<'timeout'>((resolveTimeout) => {
          const timer = setTimeout(
            () => resolveTimeout('timeout'),
            TRANSCRIPT_FLUSH_CLOSE_WAIT_MS,
          );
          timer.unref?.();
        }),
      ]);
      if (flushSettled === 'timeout') {
        runLogger.warn('[thread-manager] transcript flush did not settle before close wait bound', {
          sessionId,
          generation,
          waitMs: TRANSCRIPT_FLUSH_CLOSE_WAIT_MS,
        });
      }
      // 4. 后台 teardown：不 await。排干后台管线 → dispose 旧 Config 与其余资源。
      // （4. バックグラウンドでの teardown：await しない。バックグラウンドの処理パイプラインを排出 →
      //   旧 Config とその他の資源を dispose する）
      retiringEntry.teardown = Promise.resolve()
        .then(() => session.retire())
        .catch((error: unknown) => {
          runLogger.warn('[thread-manager] retiring teardown failed', {
            sessionId,
            generation,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          retiringForId.delete(retiringEntry);
          if (retiringForId.size === 0) this.retiring.delete(sessionId);
          this.notifyObservers({
            type: 'sessionClosed',
            sessionId,
            generation,
          });
        });
    }).finally(() => {
      this.closing.delete(sessionId);
    });
    this.closing.set(sessionId, closing);
    return closing;
  }

  /** 等某个 sessionId 的全部 retiring 代排干（delete_session 删盘前必须先做）。 （ある sessionId の retiring 中の全世代の後始末完了を待つ。delete_session がディスクから削除する前に必ず行う） */
  private async drainRetiring(sessionId: string): Promise<void> {
    const entries = this.retiring.get(sessionId);
    if (!entries || entries.size === 0) return;
    await Promise.allSettled([...entries].map((entry) => entry.teardown));
  }

  // 【補足】Manager 全体のシャットダウン。全セッションを close → retiring の後始末を待つ →
  // MCP 管理・自前で作った共有サービスを破棄する。エラーは集めて最後にまとめて投げる
  // （1 件ならそのまま、複数なら AggregateError）。Promise.allSettled は 1 つが失敗しても
  // 全部の完了を待つ（Promise.all は最初の失敗で即 reject する点が違う）。
  shutdown(): Promise<void> {
    this.rejectHost(new Error('ThreadManager is shut down'));
    // 同步封住 open；微任务内再收会话，避免收尾回调在登记终态前重入。
    // （open は同期的に封鎖し、セッションの回収はマイクロタスク内で行う。後始末のコールバックが
    //   終端状態の登録前に再入するのを防ぐため）
    this.shutdownPromise ??= Promise.resolve().then(async () => {
      const sessionIds = [
        ...new Set([
          ...this.sessions.keys(),
          ...this.opening.keys(),
          ...this.closing.keys(),
        ]),
      ];
      // daemon 关停是整条链路的终点，收了几个会话必须留痕：否则「会话怎么都没了」
      // 分不清是被 shutdown 收掉、还是各自 close、还是进程被打死。
      // （daemon のシャットダウンはチェーン全体の終点なので、いくつのセッションを回収したかを必ず記録する。
      //   さもないと「セッションが全部消えた」原因が shutdown なのか、個別の close なのか、プロセスが
      //   強制終了されたのか区別できない）
      runLogger.log('[thread-manager] shutdown', {
        sessionCount: sessionIds.length,
        sessionIds,
      });
      const results = await Promise.allSettled(
        sessionIds.map((sessionId) => this.close(sessionId)),
      );
      // close 只关信道；退休收尾（Config dispose / 后台写盘）必须等干净再回收共享资源。
      // （close は通信路を閉じるだけ。退役の後始末（Config の dispose / バックグラウンドの書き込み）が
      //   終わり切るのを待ってから共有資源を回収する必要がある）
      await Promise.allSettled(
        [...this.retiring.keys()].map((id) => this.drainRetiring(id)),
      );
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      // 全部会话的释放尝试完成后，最后回收共享资源；任何失败都必须报告。
      // （全セッションの解放を試みた後、最後に共有資源を回収する。どの失敗も必ず報告する）
      this.mcpAdmin.dispose();
      // ResourceService 和 SettingsService 都只回收自建实例，注入实例由宿主回收。
      // （ResourceService と SettingsService は自前で作ったインスタンスだけを回収する。注入されたものはホストが回収する）
      if (!this.params.resourceService) {
        try {
          await this.resourceService.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (!this.params.settingsService) {
        try {
          await this.settingsService.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) {
        throw new AggregateError(errors, 'ThreadManager shutdown failed');
      }
    });
    return this.shutdownPromise;
  }

  /**
   * daemon 级代理同步：记录给之后打开（或装配中）的会话，并立即写入所有在世会话的
   * Config。全局网络出口的重建由宿主在调用前完成。
   *
   * 日本語
   * daemon 全体のプロキシを同期する。今後開く（または組み立て中の）セッション向けに記録し、
   * 生存中の全セッションの Config にも即座に書き込む。グローバルなネットワーク出口の再構築は、
   * 呼び出し前にホストが済ませておく。
   */
  setDaemonProxy(proxy: string | undefined): void {
    this.daemonProxy = proxy ?? null;
    for (const { session } of this.sessions.values()) {
      session.applyDaemonProxy(proxy);
    }
  }

  get(sessionId: string): ThreadSession | undefined {
    return this.sessions.get(sessionId)?.session;
  }

  /**
   * 路由原语：按 id 取会话，不存在则抛。
   *
   * 所有能力透传都经它，因此「未知会话」的错误语义只有一处。错误文本由宿主决定是否
   * 再翻译成上游的形状。
   *
   * 日本語
   * ルーティングの基本操作：ID でセッションを取り出し、無ければ例外を投げる。
   *
   * すべての機能の転送はこれを経由するので、「未知のセッション」というエラーの意味は 1 か所に集約される。
   * エラー文言を上流の形式に再変換するかどうかはホストが決める。
   */
  requireSession(sessionId: string): ThreadSession {
    const session = this.sessions.get(sessionId)?.session;
    if (!session) {
      // 抛错前把「当时到底有哪些会话」记下来：Unknown session 是联调最高频的错误，
      // 而错误文本里只有找不到的那个 id，没有可对照的现状——是 id 传错、会话已被
      // 关闭、还是压根没 open 成功，光看错误分不出来。带上活跃与装配中两份名单，
      // 一眼就能定位是哪一种。
      // 日本語
      // 例外を投げる前に「その時点でどんなセッションがあったか」を記録する。Unknown session は結合テストで
      // 最も頻繁に出るエラーだが、エラー文には見つからなかった ID しかなく、比較できる現状が無い。
      // ID の渡し間違いか、既に閉じられたのか、そもそも open に失敗したのか、エラーだけでは区別できない。
      // active と組み立て中の 2 つの一覧を付ければ、どれなのかひと目で分かる。
      runLogger.warn('[thread-manager] unknown session requested', {
        sessionId,
        activeSessionIds: [...this.sessions.keys()],
        openingSessionIds: [...this.opening.keys()],
      });
      throw new Error(`Unknown session: ${sessionId}`);
    }
    return session;
  }

  /** 活着或正在装配都算活：宿主用它判 ready / inactive，装配中不该被当成已死。 （稼働中でも組み立て中でも「生きている」とみなす。ホストはこれで ready / inactive を判定する。組み立て中を死んでいる扱いにしてはならない） */
  isLive(sessionId: string): boolean {
    return this.sessions.has(sessionId) || this.opening.has(sessionId);
  }

  /** 等待某 sessionId 的全部退休收尾（测试 / shutdown / delete 用）。 （ある sessionId の退役後始末をすべて待つ。テスト / shutdown / delete 用） */
  waitForRetiring(sessionId: string): Promise<void> {
    return this.drainRetiring(sessionId);
  }

  getActiveSessionIds(): readonly string[] {
    return [...this.sessions.keys()];
  }

/** 会话级 `list_plugins`：只列本会话 Config 已启用的插件，不聚合其他会话。 （セッション単位の `list_plugins`。このセッションの Config で有効なプラグインだけを列挙し、他セッションの分は集めない） */
  listPlugins(
    _ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<readonly LoadedPlugin[]> {
    return Promise.resolve(this.requireSession(sessionId).getEnabledPlugins());
  }

// 磁盘会话仓库：列出、重命名、删除落盘 transcript，与运行时会话无关；
// 删除前先关闭活会话属于本类的编排职责。
// （ディスク上のセッションリポジトリ：保存済み transcript の一覧・改名・削除を行い、実行中のセッションとは
//   無関係。ただし削除前に生きているセッションを閉じるのは、このクラスの調整役としての責務）

/**
 * 列出磁盘会话。`projectDir` 缺省表示不过滤（全量扫盘），不退回落 daemon 进程目录。
 * 结果不缓存，保证刚落盘的会话可见。
 *
 * 日本語
 * ディスク上のセッションを一覧する。`projectDir` 省略時は絞り込まない（全体を走査）。daemon プロセスの
 * カレントディレクトリにフォールバックはしない。結果はキャッシュせず、書き出された直後のセッションも見えるようにする。
 */
  async listSessions(projectDir?: string): Promise<readonly Session[]> {
    // projectDir 缺省与否是两条完全不同的语义（缺省=全盘扫描，不给目录过滤），
    // 联调时「为什么列出来这么多/这么少」第一个要分清的就是这个。
    // （projectDir の有無はまったく別の意味になる（省略＝全体走査で、ディレクトリによる絞り込みなし）。
    //   結合テストで「なぜこんなに多い/少ないのか」を調べるとき、最初に切り分けるべき点）
    const sessions =
      projectDir === undefined
        ? await sessionManager.listAll()
        : await sessionManager.list(projectDir);
    runLogger.log('[thread-manager] listSessions', {
      scoped: projectDir !== undefined,
      count: sessions.length,
    });
    return sessions;
  }

  async renameSession(
    projectDir: string,
    sessionId: string,
    title: string,
  ): Promise<Session> {
    const session = await sessionManager.rename(projectDir, sessionId, title);
    runLogger.log('[thread-manager] session renamed', { sessionId });
    this.notifyObservers({ type: 'sessionRenamed', sessionId, title });
    return session;
  }

  async deleteSession(projectDir: string, sessionId: string): Promise<boolean> {
    // 删记录之前先把活会话关掉：留着的话它会继续往一条已经不存在的记录上写 transcript。
    // （記録を消す前に生きているセッションを閉じる。残しておくと、もう存在しない記録に transcript を書き続けてしまう）
    const wasLive = this.isLive(sessionId);
    if (wasLive) {
      await this.close(sessionId);
    }
    // close 只关信道：旧 writer / 后台任务可能还在写记录，删盘前必须等退休收尾。
    // （close は通信路を閉じるだけ。旧 writer やバックグラウンドタスクがまだ記録を書いている可能性があるので、
    //   ディスクから削除する前に退役の後始末を待つ必要がある）
    await this.drainRetiring(sessionId);
    const deleted = await sessionManager.delete(projectDir, sessionId);
    // deleted=false 是「记录本来就不在」，与「删失败」在调用方看是同一个 false，
    // 只有日志能分清；wasLive 说明这次删除顺带收掉了一个活会话。
    // （deleted=false は「記録がもともと無かった」ことを示すが、呼び出し側からは「削除失敗」と同じ false に
    //   見えるので、ログでしか区別できない。wasLive は今回の削除で生きていたセッションも一緒に閉じたことを示す）
    runLogger.log('[thread-manager] session deleted', {
      sessionId,
      deleted,
      wasLive,
    });
    this.notifyObservers({ type: 'sessionDeleted', sessionId, deleted });
    return deleted;
  }

  // 能力路由：一行透传给对应会话，不做校验或翻译。
  // 全部写成 async：未知会话的同步 throw 会变成 rejected promise，而不是逃出方法。
  // （機能ルーティング：対応するセッションへ 1 行で転送するだけで、検証や変換はしない。
  //   すべて async で書く。未知セッションで requireSession が同期的に throw しても、async 関数内なら
  //   reject された Promise になり、メソッドの外へ例外が直接飛び出さない）
  // 【補足】以下のメソッドは ThreadSession の同名メソッドへの委譲（delegation）。呼び出し元は
  // daemon の SDKServer、acp/acpServer.ts、headless/headlessSession.ts など。

  async initialize(
    ctx: ThreadCallContext,
    sessionId: string,
    declarations: ThreadSessionDeclarations,
  ): Promise<ThreadInitializeResult> {
    return this.requireSession(sessionId).initialize(ctx, declarations);
  }

  async submitMessage(
    ctx: ThreadCallContext,
    sessionId: string,
    message: ThreadUserMessage,
  ): Promise<ThreadSubmission> {
    return this.requireSession(sessionId).submitMessage(ctx, message);
  }

  async interrupt(
    ctx: ThreadCallContext,
    sessionId: string,
    options?: { cancelQueued?: boolean },
  ): Promise<ThreadInterruptResult> {
    return this.requireSession(sessionId).interrupt(ctx, options);
  }

  async applyWorktreeStartupRequest(
    ctx: ThreadCallContext,
    sessionId: string,
    request: import('../utils/worktreeStartupRequest.js').WorktreeStartupRequest,
  ): Promise<void> {
    return this.requireSession(sessionId).applyWorktreeStartupRequest(request);
  }

  /**
   * 作废一条仍在排队的消息（wire 的 `cancel_async_message`）。会话侧是同步判定，
   * 这里仍声明 async 与其余路由方法同形：未知会话必须经 Promise 拒绝报出，而不是
   * 在返回 Promise 的签名里同步抛（那会让调用方的 catch 抓不到）。
   *
   * 日本語
   * まだキューに並んでいるメッセージを取り消す（ワイヤー上の `cancel_async_message`）。セッション側の判定は
   * 同期的だが、他のルーティングメソッドと形を揃えるためここでも async にしている。未知セッションは
   * Promise の reject として報告する必要があり、Promise を返すシグネチャで同期的に throw してはいけない
   * （呼び出し側の `.catch()` で捕まえられなくなる）。
   */
  async cancelQueuedMessage(
    sessionId: string,
    commandUuid: string,
  ): Promise<{ cancelled: boolean }> {
    return this.requireSession(sessionId).cancelQueuedMessage(commandUuid);
  }

  async setModel(
    ctx: ThreadCallContext,
    sessionId: string,
    request: {
      model?: string;
      reasoningEffort?: string | null;
      contextWindow?: unknown;
      /** ACP 的模型选择要写回设置；SDK 的会话级切换是临时的。 （ACP でのモデル選択は settings に書き戻す。SDK のセッション単位の切り替えは一時的） */
      persisted?: boolean;
    },
  ): Promise<void> {
    return this.requireSession(sessionId).setModel(ctx, request);
  }

  async setContextWindow(
    ctx: ThreadCallContext,
    sessionId: string,
    value: unknown,
  ): Promise<void> {
    return this.requireSession(sessionId).setContextWindow(ctx, value);
  }

  async setMaxThinkingTokens(
    ctx: ThreadCallContext,
    sessionId: string,
    maxThinkingTokens: number,
  ): Promise<void> {
    return this.requireSession(sessionId).setMaxThinkingTokens(
      ctx,
      maxThinkingTokens,
    );
  }

  async setPermissionMode(
    ctx: ThreadCallContext,
    sessionId: string,
    request: { mode: string; preservePlanMode?: boolean },
  ): Promise<void> {
    return this.requireSession(sessionId).setPermissionMode(ctx, request);
  }

  async setPlanMode(
    ctx: ThreadCallContext,
    sessionId: string,
    active: boolean,
  ): Promise<ThreadPlanModeResult> {
    return this.requireSession(sessionId).setPlanMode(ctx, active);
  }

  async getPlanMode(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<ThreadPlanModeResult> {
    return this.requireSession(sessionId).getPlanMode(ctx);
  }

  async setGoal(
    ctx: ThreadCallContext,
    sessionId: string,
    goal: {
      objective?: string;
      status?: string;
      creditsBudget?: number | null;
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<ThreadGoalResult> {
    return this.requireSession(sessionId).setGoal(ctx, goal);
  }

  async setGoalMaxTurns(
    ctx: ThreadCallContext,
    sessionId: string,
    maxTurns: number | null,
  ): Promise<{ goalMaxTurns: number }> {
    return this.requireSession(sessionId).setGoalMaxTurns(ctx, maxTurns);
  }

  async getGoal(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<ThreadGoalResult> {
    return this.requireSession(sessionId).getGoal(ctx);
  }

  async resumeGoal(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<ThreadGoalResult> {
    return this.requireSession(sessionId).resumeGoal(ctx);
  }

  async clearGoal(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<{ cleared: boolean }> {
    return this.requireSession(sessionId).clearGoal(ctx);
  }

  async addDirectories(
    ctx: ThreadCallContext,
    sessionId: string,
    directories: readonly string[],
  ): Promise<ThreadAddDirectoriesResult> {
    return this.requireSession(sessionId).addDirectories(ctx, directories);
  }

  async seedReadState(
    ctx: ThreadCallContext,
    sessionId: string,
    entries: ReadonlyArray<{ path: string; mtime: number }>,
  ): Promise<void> {
    return this.requireSession(sessionId).seedReadState(ctx, entries);
  }

  async rewind(
    ctx: ThreadCallContext,
    sessionId: string,
    request: { userMessageId: string; scope?: string; dryRun?: boolean },
  ): Promise<ThreadRewindResult> {
    return this.requireSession(sessionId).rewind(ctx, request);
  }

  async rewindFiles(
    ctx: ThreadCallContext,
    sessionId: string,
    request: { userMessageId: string; dryRun?: boolean },
  ): Promise<ThreadRewindResult> {
    return this.requireSession(sessionId).rewindFiles(ctx, request);
  }

  async getContextUsage(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<Record<string, unknown>> {
    return this.requireSession(sessionId).getContextUsage(ctx);
  }

  async getSettings(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<Record<string, unknown>> {
    return this.requireSession(sessionId).getSettings(ctx);
  }

  async applyFlagSettings(
    ctx: ThreadCallContext,
    sessionId: string,
    settings: Record<string, unknown>,
  ): Promise<ThreadAppliedFlagSettings> {
    return this.requireSession(sessionId).applyFlagSettings(ctx, settings);
  }

  async reloadPlugins(
    ctx: ThreadCallContext,
    sessionId: string,
    options: { readonly pluginIds?: readonly string[] } = {},
  ): Promise<Record<string, unknown>> {
    return this.requireSession(sessionId).reloadPlugins(ctx, options);
  }

  async reloadSkills(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<Record<string, unknown>> {
    return this.requireSession(sessionId).reloadSkills(ctx);
  }

  async setProxy(
    ctx: ThreadCallContext,
    sessionId: string,
    proxy: string | undefined,
  ): Promise<ThreadProxyResult> {
    return this.requireSession(sessionId).setProxy(ctx, proxy);
  }

  async flushMemory(ctx: ThreadCallContext, sessionId: string): Promise<void> {
    return this.requireSession(sessionId).flushMemory(ctx);
  }

  async refreshMemory(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<void> {
    return this.requireSession(sessionId).refreshMemory(ctx);
  }

  async flushSkillEvolution(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<void> {
    return this.requireSession(sessionId).flushSkillEvolution(ctx);
  }

  async stopTask(
    ctx: ThreadCallContext,
    sessionId: string,
    taskId: string,
  ): Promise<ThreadTaskResult> {
    return this.requireSession(sessionId).stopTask(ctx, taskId);
  }

  async backgroundTasks(
    ctx: ThreadCallContext,
    sessionId: string,
    options?: { toolUseId?: string },
  ): Promise<ThreadTaskResult> {
    return this.requireSession(sessionId).backgroundTasks(ctx, options);
  }

  async generateSessionTitle(
    ctx: ThreadCallContext,
    sessionId: string,
    request: {
      sourceUserMessageId?: string;
      description?: string;
      persist?: boolean;
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<ThreadSessionTitleResult> {
    return this.requireSession(sessionId).generateSessionTitle(ctx, request);
  }

  async setSessionTitle(
    ctx: ThreadCallContext,
    sessionId: string,
    title: string,
  ): Promise<void> {
    return this.requireSession(sessionId).setSessionTitle(ctx, title);
  }

  async getSessionIdentity(
    ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<Record<string, unknown>> {
    return this.requireSession(sessionId).getSessionIdentity(ctx);
  }

  async sideQuestion(
    ctx: ThreadCallContext,
    sessionId: string,
    request: {
      question: string;
      history?: readonly unknown[];
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<ThreadSideQuestionResult> {
    return this.requireSession(sessionId).sideQuestion(ctx, request);
  }

  // 【補足】ここから下の MCP 系メソッドは、dispatchMcp() を通じて sessionControl.ts の
  // MCP 制御モジュールへ「操作名 + 引数」で振り分ける（ThreadSession を経由しない）。
  async setMcpServers(
    _ctx: ThreadCallContext,
    sessionId: string,
    servers: readonly unknown[],
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_set_servers', { servers });
  }

  async reconnectMcp(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName?: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_reconnect', { serverName });
  }

  async reloadMcp(
    _ctx: ThreadCallContext,
    sessionId: string,
    options: {
      readonly plugins?: boolean;
      readonly serverNames?: readonly string[];
    } = {},
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_reload', {
      plugins: options.plugins === true,
      ...(options.serverNames !== undefined
        ? { serverNames: options.serverNames }
        : {}),
    });
  }

  // 【補足】稼働中の全セッションで MCP サーバーを再読み込みし、セッションごとの成否を返す。
  // DaemonMcpService（daemon 全体の MCP 管理）が設定変更時に refreshSessions として呼ぶ。
  // enterprise 指定時は企業管理（managed）MCP の更新で、セッションの MCP マネージャへ直接適用する。
  // allSettled なので、1 セッションの失敗が他のセッションの再読み込みを妨げない。
  async reloadMcpForAllSessions(
    options: {
      readonly plugins?: boolean;
      readonly serverNames?: readonly string[];
      readonly enterprise?: { targets?: readonly ManagedMcpRefreshTarget[]; assertCurrent: () => void };
    } = {},
  ): Promise<ThreadMcpReloadOutcome[]> {
    const sessionIds = [...this.sessions.keys()];
    const settled = await Promise.allSettled(
      sessionIds.map((sessionId) => {
        if (options.enterprise) {
          const manager = this.sessionMcpManager(sessionId);
          return manager ? reloadSessionMcpServers(manager.getContext() as unknown as Config, options, options.enterprise) : Promise.resolve(missingMcpResult('mcp_reload'));
        }
        return this.dispatchMcp(sessionId, 'mcp_reload', {
          plugins: options.plugins === true,
          ...(options.serverNames !== undefined
            ? { serverNames: options.serverNames }
            : {}),
        });
      }),
    );
    return settled.map((outcome, index) => {
      const sessionId = sessionIds[index]!;
      if (outcome.status === 'rejected') {
        return { sessionId, ok: false, error: getErrorMessage(outcome.reason) };
      }
      const result = outcome.value;
      return result.ok
        ? {
            sessionId,
            ok: true,
            ...(result.response ? { response: result.response } : {}),
          }
        : { sessionId, ok: false, error: result.error };
    });
  }

  async toggleMcp(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
    enabled: boolean,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_toggle', { serverName, enabled });
  }

  async mcpStatus(
    _ctx: ThreadCallContext,
    sessionId: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_status', {});
  }

  async getMcpServerInfo(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_get_server_info', { serverName });
  }

  async getMcpServerTools(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_get_server_tools', { serverName });
  }

  async cancelMcpAuthorization(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_cancel_authorization', {
      serverName,
    });
  }

  async listMcpResources(
    _ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
    cursor?: string,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_list_resources', {
      serverName,
      cursor,
    });
  }

  async readMcpResource(
    ctx: ThreadCallContext,
    sessionId: string,
    serverName: string,
    uri: string,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_read_resource',
      {
        serverName,
        uri,
      },
      ctx.signal,
    );
  }

  async callMcpTool(
    ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_call_tool',
      asMcpRequest(payload),
      ctx.signal,
    );
  }

  async injectMcpToken(
    _ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_inject_token',
      asMcpRequest(payload),
    );
  }

  async authenticateMcp(
    _ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_authenticate', asMcpRequest(payload));
  }

  async mcpOAuthCallbackUrl(
    _ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(
      sessionId,
      'mcp_oauth_callback_url',
      asMcpRequest(payload),
    );
  }

  async clearMcpAuth(
    _ctx: ThreadCallContext,
    sessionId: string,
    payload: unknown,
  ): Promise<unknown> {
    return this.dispatchMcp(sessionId, 'mcp_clear_auth', asMcpRequest(payload));
  }

  // ── daemon 级 MCP 管理面 ────────────────────────────────────────────────
  // （daemon 全体の MCP 管理面）
  // 【補足】以下はセッション単位ではなく、プロセス全体で共有する MCP サーバー群の管理操作。
  // すべて DaemonMcpService（./mcp/admin/daemonMcpService.ts）への委譲。
  // `Parameters<F>[0]` / `ReturnType<F>` は関数型から引数型・戻り値型を取り出すユーティリティ型で、
  // 委譲先のシグネチャ変更に自動で追従させるために使っている。

  listMcpServers(
    options: Parameters<DaemonMcpService['list']>[0] = {},
  ): ReturnType<DaemonMcpService['list']> {
    return this.mcpAdmin.list(options);
  }

  getMcpServer(
    serverId: string,
  ): ReturnType<DaemonMcpService['getServer']> {
    return this.mcpAdmin.getServer(serverId);
  }

  editMcpServers(
    request: Parameters<DaemonMcpService['edit']>[0],
  ): ReturnType<DaemonMcpService['edit']> {
    return this.mcpAdmin.edit(request);
  }

  reloadMcpServers(
    options: Parameters<DaemonMcpService['reload']>[0] = {},
  ): ReturnType<DaemonMcpService['reload']> {
    return this.mcpAdmin.reload(options);
  }

  reconnectMcpServer(
    serverId: string,
  ): ReturnType<DaemonMcpService['reconnect']> {
    return this.mcpAdmin.reconnect(serverId);
  }

  callMcpServerTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): ReturnType<DaemonMcpService['callTool']> {
    return this.mcpAdmin.callTool(serverId, toolName, args);
  }

  listMcpServerResources(
    serverId: string,
    cursor?: string,
  ): ReturnType<DaemonMcpService['listResources']> {
    return this.mcpAdmin.listResources(serverId, cursor);
  }

  readMcpServerResource(
    serverId: string,
    uri: string,
  ): ReturnType<DaemonMcpService['readResource']> {
    return this.mcpAdmin.readResource(serverId, uri);
  }

  authMcpServer(
    request: Parameters<DaemonMcpService['auth']>[0],
  ): ReturnType<DaemonMcpService['auth']> {
    return this.mcpAdmin.auth(request);
  }

  onMcpServerEvent(
    listener: Parameters<DaemonMcpService['onEvent']>[0],
  ): () => void {
    this.mcpAdmin.ensureEventSubscription();
    return this.mcpAdmin.onEvent(listener);
  }

  // 【補足】セッションの MCP クライアントマネージャを取得する。稼働中セッション自身が持つものを優先し、
  // 無ければプロセス共通 MCP プールからそのセッション分を探す。
  private sessionMcpManager(sessionId: string): SessionMcpManager | undefined {
    return (
      this.sessions.get(sessionId)?.session.getMcpClientManager?.() ??
      this.params.mcpManager?.getSession(sessionId)
    );
  }

  // 【補足】MCP 制御リクエストの共通ディスパッチャ。
  //   1. セッションの MCP マネージャが無ければ missingMcpResult()（status/reload は空の成功扱い）を返す。
  //   2. createMcpControlModule() でモジュールを作り、subtype（例: 'mcp_reconnect'）で処理させる。
  //   3. 失敗結果・例外はサーバー名付きで警告ログに残す（例外は再 throw）。
  // `as unknown as Config` は互換性の無い型への強制キャスト（2 段キャスト）。実体は Config だが
  // 型定義上は別物として扱われているため。
  private async dispatchMcp(
    sessionId: string,
    subtype: string,
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpControlResult> {
    const session = this.sessionMcpManager(sessionId);
    if (!session) {
      const result = missingMcpResult(subtype);
      runLogger.warn('[thread-manager] MCP session manager unavailable', {
        sessionId,
        subtype,
        serverName: mcpServerNameOf(request),
        error: result.ok ? undefined : result.error,
      });
      return result;
    }
    const module = createMcpControlModule({
      config: session.getContext() as unknown as Config,
      runLogger,
    });
    try {
      const result =
        (await module.handle(subtype, request, { signal })) ?? {
          ok: false,
          error: `MCP control module did not claim subtype "${subtype}"`,
        };
      if (!result.ok) {
        runLogger.warn('[thread-manager] MCP control request failed', {
          sessionId,
          subtype,
          serverName: mcpServerNameOf(request),
          error: result.error,
        });
      }
      return result;
    } catch (error) {
      runLogger.warn('[thread-manager] MCP control request threw', {
        sessionId,
        subtype,
        serverName: mcpServerNameOf(request),
        error: getErrorMessage(error),
      });
      throw error;
    }
  }

  // ===========================================================================
  // 内部
  // （内部処理）
  // ===========================================================================

  // 【補足】セッション 1 つを実際に組み立てる本体。startWithBarrier() から呼ばれる。
  //   1. ThreadSession モジュールを動的 import（起動時に読み込まず必要時に遅延ロードして起動を速くする）。
  //   2. prepareResume() で resume / fork 用のデータを準備（fork ならここで transcript を複製）。
  //   3. ThreadSession.create() に共有資源・ホスト・resume データを渡して組み立て・起動する。
  //   4. 失敗時、fork で作った複製があればロールバックしてから例外を再 throw する。
  private async start(
    request: ThreadOpenRequest,
    sessionId: string,
    phaseLog: SessionPhaseLog,
  ): Promise<ThreadSession> {
    const { ThreadSession } = await phaseLog.phase(
      '加载会话模块',
      '动态 import ThreadSession 实现',
      () => import('./thread-session/threadSession.js'),
    );
    // fork 的会话创建动作在 Manager 内部完成：入口只告诉 Manager「源在哪」。
    // 这样打开前的重复 id 门禁已经生效，且 fork 成功后如果装配失败，产物由这里回滚。
    // （fork のセッション作成は Manager 内部で行う。入口は Manager に「元がどこにあるか」を伝えるだけ。
    //   こうすると開く前の重複 ID チェックが既に効いており、fork 成功後に組み立てが失敗した場合も、
    //   作られた成果物はここでロールバックできる）
    const prepared = await phaseLog.phase(
      '准备恢复数据',
      'resume 路径解析；fork 源 transcript 复制与 checkpoint 建立',
      () => this.prepareResume(request, sessionId),
    );
    try {
      // `ThreadSession.create` 内部已 await 过 `start()`，返回即已启动完毕——Manager 拿到
      // 句柄就可能开始往它身上转调用，一个没启动完的会话会把这些调用丢进未装配的状态里。
      // 装配失败直接抛，open 按失败处理、不留表项。
      // 日本語
      // `ThreadSession.create` は内部で `start()` を await 済みなので、戻った時点で起動は完了している。
      // Manager はハンドルを受け取った瞬間から呼び出しを転送し始め得るので、起動途中のセッションだと
      // それらの呼び出しが未組み立ての状態に落ちてしまう。組み立て失敗はそのまま throw し、open は失敗扱いで
      // 登録表に何も残さない。
      const session = await ThreadSession.create({
        businessType: request.businessType,
        businessModelKey: request.businessModelKey,
        sessionId,
        cwd: request.cwd,
        host: this.createHost!(sessionId),
        cliArgs: request.cliArgs,
        ...(request.startupMode === undefined
          ? {}
          : { startupMode: request.startupMode }),
        ...(request.backgroundWindDownPolicy === undefined
          ? {}
          : {
              backgroundWindDownPolicy: request.backgroundWindDownPolicy,
            }),
        ...(request.authType === undefined
          ? {}
          : { authType: request.authType }),
        resourceService: this.resourceService,
        pluginManagerFactory: this.params.pluginManagerFactory,
        getManagedResourcesProvider: this.params.getManagedResourcesProvider,
        settingsService: this.settingsService,
        builtinPlugins: this.builtinPlugins,
        modelProviderFactory: this.params.modelProviderFactory,
        permissionManager: this.params.permissionManager,

        modelTransportManager: this.params.modelTransportManager,
        customProviderManager: this.params.customProviderManager,
        mcpManager: this.params.mcpManager,
        queryEventRuntime: this.params.queryEventRuntime,
        phaseLog,
        ...(prepared.resumeTranscriptPath === undefined
          ? {}
          : { resumeTranscriptPath: prepared.resumeTranscriptPath }),
        ...(prepared.resumeData === undefined
          ? {}
          : { resumeData: prepared.resumeData }),
        ...(prepared.resumeCandidate === undefined
          ? {}
          : { resumeCandidate: prepared.resumeCandidate }),
        ...(request.dynamicMcpServers === undefined
          ? {}
          : { dynamicMcpServers: request.dynamicMcpServers }),
        ...(request.fileSystemServiceFactory === undefined
          ? {}
          : { fileSystemServiceFactory: request.fileSystemServiceFactory }),
        forked: prepared.forked,
      });
      runLogger.log('[thread-manager] session assembled', { sessionId });
      return session;
    } catch (error) {
      if (prepared.fork) {
        await rollbackForkTranscript({
          fork: prepared.fork,
          sessionId,
          originalError: error,
        }).catch((rollbackError: unknown) => {
          runLogger.warn('[thread-manager] fork rollback failed', {
            sessionId,
            error: rollbackError,
          });
        });
      }
      throw error;
    }
  }

  /**
   * 把 open 请求里的 resume/fork 意图落成会话装配数据。
   *
   * fork 在这里执行：读源、写目标 transcript、复制 checkpoint、建 SessionState。
   * `ForkSessionService.createFork` 负责自身中途失败的回滚；成功之后、会话装配之前的
   * 失败由 `start()` 调 `rollbackForkTranscript` 收尾。
   *
   * 日本語
   * open リクエストの resume / fork の意図を、セッション組み立て用のデータに変換する。
   *
   * fork はここで実行する：元の読み込み、コピー先 transcript の書き込み、checkpoint の複製、SessionState の作成。
   * `ForkSessionService.createFork` は自身の途中失敗をロールバックする。成功後・セッション組み立て前の
   * 失敗は `start()` が `rollbackForkTranscript` を呼んで後始末する。
   *
   * 【補足】分岐は次の 5 通り:
   *   1. resumeCandidate あり（同一プロセス内の通常 resume 候補）→ そのまま使う。
   *   2. forked + resumeData（入口で fork 済み）→ ID・パス・末尾 UUID の整合性を検証して使う。
   *   3. fork 要求 → 元 ID の再利用禁止・元 transcript 必須を確認し、createForkTranscript で複製する。
   *   4. resume 指定なのに transcript パスが無い → エラー（新規セッションに黙って格下げしない）。
   *   5. それ以外（新規、または通常 resume）→ パスがあれば渡すだけ。
   */
  private async prepareResume(
    request: ThreadOpenRequest,
    sessionId: string,
  ): Promise<{
    readonly resumeTranscriptPath?: string;
    readonly resumeData?: ThreadResumeData;
    readonly resumeCandidate?: ResumeTranscriptResult;
    readonly fork?: CreatedForkTranscript;
    readonly forked: boolean;
  }> {
    this.validateResumeCandidate(request, sessionId);
    if (request.resumeCandidate) {
      return {
        resumeTranscriptPath: request.resumeTranscriptPath!,
        resumeCandidate: request.resumeCandidate,
        forked: false,
      };
    }
    if (request.forked && request.resumeData) {
      if (
        request.fork ||
        request.resumeTranscriptPath === undefined ||
        request.resumeData.resumeState.sessionId !== sessionId ||
        path.resolve(request.resumeData.resumeState.filePath) !==
          path.resolve(request.resumeTranscriptPath) ||
        request.resumeData.sourceSessionId === sessionId ||
        (request.resumeData.messages.at(-1)?.uuid ?? null) !==
          request.resumeData.resumeState.runtimeTailUuid
      ) {
        throw new Error(
          'Fork resume data does not match the target transcript',
        );
      }
      return {
        resumeTranscriptPath: request.resumeTranscriptPath,
        resumeData: request.resumeData,
        forked: true,
      };
    }
    if (request.fork) {
      if (sessionId === request.fork.sourceSessionId) {
        throw new Error(
          `fork session "${sessionId}" must not reuse its source session id`,
        );
      }
      if (request.fork.sourceTranscriptPath === undefined) {
        throw new Error(
          `fork session "${sessionId}" is missing its source transcript`,
        );
      }
      const fork = await createForkTranscript({
        sourcePath: request.fork.sourceTranscriptPath,
        sessionMirror: request.cliArgs.sessionMirror,
        sourceSessionId: request.fork.sourceSessionId,
        sourceProjectRoot: request.fork.sourceProjectRoot,
        sourceSessionInfo: request.fork.sourceSessionInfo,
        targetSessionId: sessionId,
        targetProjectRoot: request.fork.targetProjectRoot,
        targetCwd: request.fork.targetCwd,
        targetWorktreeSession: request.fork.targetWorktreeSession,
        targetTitle: request.fork.targetTitle,
        strictFileHistoryRestore: request.fork.strictFileHistoryRestore,
        cwd: request.cwd,
        resumeSessionAt: request.fork.resumeSessionAt,
        resumeDropsTurn: request.fork.resumeDropsTurn,
      });
      return {
        resumeTranscriptPath: fork.sessionPath,
        resumeData: toThreadResumeData(fork),
        fork,
        forked: true,
      };
    }

    // resume 请求却没拿到源路径：入口解析失败不能被静默降级成全新会话。
    // （resume 要求なのに元のパスが無い：入口側の解決失敗を、黙って新規セッションに格下げしてはならない）
    if (
      request.cliArgs.resume !== undefined &&
      request.resumeTranscriptPath === undefined
    ) {
      throw new Error(
        `resume session "${sessionId}" is missing its source transcript`,
      );
    }
    return {
      ...(request.resumeTranscriptPath === undefined
        ? {}
        : { resumeTranscriptPath: request.resumeTranscriptPath }),
      forked: request.forked === true,
    };
  }

  /** 不合法的候选明确失败，绝不能丢掉候选后重新读源文件。 （不正な候補は明示的に失敗させる。候補を捨てて元ファイルを読み直すことは絶対にしない） */
  // 【補足】resume 候補が fork と併用されていないか、sessionId・ファイルパスが一致しているかを検証し、
  // 不一致なら ResumeReadError('unsafe') を投げる（別セッションの transcript を誤って読むのを防ぐ）。
  private validateResumeCandidate(
    request: ThreadOpenRequest,
    sessionId: string,
  ): void {
    const candidate = request.resumeCandidate;
    if (!candidate) return;
    candidate.attempt.check();
    if (
      request.fork !== undefined ||
      request.forked === true ||
      request.resumeData !== undefined ||
      candidate.sessionId !== sessionId ||
      (request.cliArgs.resume !== undefined &&
        request.cliArgs.resume !== sessionId) ||
      request.resumeTranscriptPath === undefined ||
      path.resolve(candidate.filePath) !==
        path.resolve(request.resumeTranscriptPath)
    ) {
      throw new ResumeReadError('unsafe');
    }
  }

  /**
   * 会话自行终止：摘表 + 上报，恰好一次。
   *
   * 以「表里还是这一个对象」为准入条件，因此与 `close()` 互斥。比身份而不是比存在：
   * 同一个 id 有可能在旧会话终止之前就被重新 open，只判存在会把新会话的表项当旧的摘掉。
   *
   * 日本語
   * セッションが自ら終了したときの処理：登録表から外して報告する。ちょうど 1 回だけ行う。
   *
   * 「登録表にあるのがまさにこのオブジェクトであること」を受け付け条件にしているので、`close()` とは排他になる。
   * 存在ではなく同一性で比較する。同じ ID が旧セッションの終了前に再 open されることがあり、存在だけを
   * 見ると新セッションのエントリを旧セッションのものとして外してしまうため。
   */
  private retire(
    sessionId: string,
    session: ThreadSession,
    termination: ThreadTerminationReason,
  ): void {
    if (this.sessions.get(sessionId)?.session !== session) return;
    this.sessions.delete(sessionId);
    clearStartupMilestones(sessionId);
    runLogger.warn('[thread-manager] session terminated', {
      sessionId,
      kind: termination.kind,
    });
    this.notifyObservers({ type: 'sessionTerminated', sessionId, termination });
  }

  // 【補足】全購読者へイベントを通知する。購読者が同期的に投げた例外も、返した Promise の reject も
  // 握りつぶし、1 つの購読者の不具合が Manager 本体や他の購読者に波及しないようにしている。
  private notifyObservers(event: ThreadManagerEvent): void {
    for (const observer of this.observers) {
      try {
        const result = observer(event);
        if (result instanceof Promise) {
          result.catch(() => {});
        }
      } catch {
        // observer 异常不影响主流程
        // （observer の例外はメインの処理に影響させない）
      }
    }
  }
}


function mcpServerNameOf(request: Record<string, unknown>): string | undefined {
  const value = request['serverName'];
  return typeof value === 'string' ? value : undefined;
}

function asMcpRequest(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}

// 【補足】セッションに MCP マネージャが無い（まだ起動していない等）ときの既定応答。
// status は「サーバー 0 件」、reload は「未起動なのでスキップ」として成功扱いにし、
// それ以外の操作はエラーを返す。
function missingMcpResult(subtype: string): McpControlResult {
  if (subtype === 'mcp_status') {
    return { ok: true, response: { servers: [] } };
  }
  if (subtype === 'mcp_reload') {
    return { ok: true, response: { skipped: 'not_started' } };
  }
  return {
    ok: false,
    error: 'MCP client manager is not available in this session',
  };
}

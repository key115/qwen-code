/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 运行在 daemon 进程内的 SDK 会话实现。
 *
 * 与子进程模型的三处差异保证多会话正确：`send()` 只做分类与入队、绝不在其中跑 turn；
 * turn 中止控制器是会话字段而非模块级单槽；命令队列强制按会话归属。
 *
 * 日本語
 * daemon プロセスの中で動く SDK セッションの実装。
 * 子プロセス（1 セッション = 1 プロセス）モデルとの違いが 3 つあり、これらで複数セッション同居時の正しさを保証する:
 * send() は分類とキュー投入だけを行い、その中でターン（turn）を実行しない。
 * ターン中断用の AbortController はモジュール単位の単一スロットではなくセッションのフィールドとして持つ。
 * コマンドキューはセッションごとの所有を強制する。
 *
 * 【補足】このファイルの役割:
 * 1 つの会話セッション（thread）のライフサイクル全体を管理するクラス ThreadSession を定義する。
 * - 生成: thread-manager/threadManager.ts の ThreadManager が ThreadSession.create() で生成・起動する。
 * - 起動（start）: 設定（settings）の解決 → Config の構築・初期化 → resume/fork の復元 → 各種ブリッジ装着。
 * - 実行: 送られてきたユーザーメッセージは SessionCommandManager（command/）にキューイングされ、
 *   runTurn() で SessionQueryRunner（query/）経由で core の query() を回し、出力をホスト（ThreadHost）へ流す。
 * - 制御: initialize / set_model / set_goal などの制御要求は handlers/ 配下に 1 行で委譲する。
 * - 終了: closeChannel()（通信路を閉じる）→ retire()（バックグラウンド処理を排出してリソース解放）の 2 段階。
 * 【補足】コメントの多くは元が中国語で書かれている。用語: 宿主＝ホスト（SDK/ACP など会話を開く側）、
 * wire＝通信路上のプロトコル形式、回包＝応答（control_response）、承接方＝セッションを受け取って保持する側（ThreadManager）。
 */

import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  PermissionModeUnavailableError,
  matchesTranscriptSnapshot,
  beginResumeRead,
  createBoundedResumeReadState,
  createSessionResumeWriterBinding,
  getResumeArtifactWorktreeStates,
  getPromptSuggestionFeatureConfig,
  toTranscriptWorktreeSession,
  extractLastAssistantModelFromTranscript,
  isResumeReadError,
  ResumeReadError,
  type ResumeReadAttempt,
  type ResumeTranscriptResult,
  CompressionPipeline,
  DefaultHookCoordinator,
  FileHistoryManager,
  GoalStatus,
  NoopHookCoordinator,
  OutputFormat,
  SystemPromptAssembler,
  TASK_LIFECYCLE_SUBTYPES,
  TaskRegistry,
  bridgeExecutionLifecycleToRegistry,
  DEFAULT_BACKGROUND_WIND_DOWN_POLICY,
  drainAutoDream,
  drainSubagentSdkEvents,
  getSessionTranscriptPath,
  getVersion,
  isSDKMode,
  isHeadlessMode,
  migrateLegacyWorktreeTranscript,
  parseModelPromptPatches,
  parseReasoningEffortLevel,
  projectTaskSystemEventForSdk,
  promptIdContext,
  customContextContext,
  snapshotCustomContext,
  renderGoalKickoffPrompt,
  getStartupMilestone,
  markStartupMilestone,
  runLogger,
  selectSessionResumePoint,
  sessionLogger,
  SessionEndReason,
  setAllHookEventsEnabled,
  type AcquireSessionWriterOptions,
  type BackgroundWindDownPolicy,
  type Config,
  type FileSystemService,
  type Goal,
  type MCPServerConfig,
  type SessionMcpManager,
  type ResourceService,
  type InboundUserMessage,
  type LoadedPlugin,
  type McpManager,
  type QueryEvent,
  type SessionResumeData,
  type ToolRegistryFactory,
  type TranscriptResumeReadState,
  type TranscriptWriterHandle,
  type ConfigParameters,
  type ModelConfig,
  type ModelTransportManager,
  type CustomProviderManager,
} from '@qwen-code/core';
import { setModelPreference } from '../../utils/modelPreference.js';
import {
  SessionQueryRunner,
  type SessionQueryRunnerConfig,
} from './query/sessionQueryRunner.js';
import {
  drainBackgroundSubagentEvents,
  isBackgroundAgentTask,
} from './query/backgroundSubagentEvents.js';
import type { CliArgs } from '../../config/config.js';
import { loadCliConfig } from '../../config/config.js';
import { createCliSettingsService } from '../../config/createCliSettingsService.js';
import { runAfterConfigInitializedStartup } from '../../core/startupLifecycle.js';
import type { LoadedSettings, SettingSource } from '../../config/settings.js';
import { getSettingsResolveOptions } from '../../config/settings.js';
import type { SettingsService } from '@qwen-code/resource';
import { resolveSessionFlagSettings } from '../config/sessionFlagSettings.js';
import { isStringProp } from '../support/protocolError.js';
import type {
  ThreadCallContext,
  ThreadHost,
  ThreadNotice,
  ThreadTerminationReason,
} from './contract/hostContext.js';
import { isCancelledTurnResult } from './command/commandLifecycle.js';
import type { ThreadSessionSnapshot } from './contract/hostContext.js';
import * as goalHandlers from './handlers/goalHandlers.js';
import * as modeHandlers from './handlers/modeHandlers.js';
import * as modelHandlers from './handlers/modelHandlers.js';
import * as contextHandlers from './handlers/contextHandlers.js';
import * as configurationHandlers from './handlers/configurationHandlers.js';
import * as taskHandlers from './handlers/taskHandlers.js';
import * as metaHandlers from './handlers/metaHandlers.js';
import * as initializeHandlers from './handlers/initializeHandlers.js';
import type { ThreadSessionInternals } from './contract/handlerContract.js';
import type { ThreadResumeData } from './contract/threadResumeData.js';
import { SessionPhaseLog } from './phase-log/sessionPhaseLog.js';
import { isFirstTextMessage } from './phase-log/firstOutput.js';
import type {
  ThreadAgentRegistrationFailure,
  ThreadInitializeResult,
  ThreadInitializeDeclarationProducts,
  ThreadInterruptResult,
  ThreadAddDirectoriesResult,
  ThreadAppliedFlagSettings,
  ThreadGoalResult,
  ThreadPlanModeResult,
  ThreadProxyResult,
  ThreadSessionTitleResult,
  ThreadSideQuestionResult,
  ThreadTaskResult,
  ThreadRewindResult,
  ThreadSessionDeclarations,
  ThreadSubmission,
  ThreadUserMessage,
} from './contract/threadSessionTypes.js';
import {
  HEADLESS_TRANSCRIPT_ENTRYPOINT,
  getTranscriptGitBranch,
} from '../../utils/transcriptMetadata.js';
import { waitForNonInteractiveRequestReady } from '../../startup/startupModePolicy.js';
import { collectSessionInitSnapshot } from './initialize/sessionInitFrame.js';
import {
  recordTranscriptRuntimeConfig,
  registerTranscriptRuntimeConfigRecorder,
} from '../../utils/runtimeConfigTranscript.js';
import { restoreRuntimeConfigFromResumeData } from '../../utils/resumeModel.js';
import { applyResumeWorktreeState } from '../../utils/applyResumeWorktreeState.js';
import { createMcpResourceAttachmentSource } from '../../utils/mcpResourceAttachments.js';
import {
  applyWorktreeStartupRequest as applyWorktreeStartupRequestCore,
  type WorktreeStartupRequest,
} from '../../utils/worktreeStartupRequest.js';
import { RootToolRegistry } from '../../session/rootToolRegistry.js';
import { PresentFilesTool } from '../../session/artifacts/presentFilesTool.js';
import { parseContextWindowControlValue } from '../../session/contextWindow.js';
import type { ThreadMemoryPromptUpdate } from './contract/hostContext.js';
import { registerHostMcpServers } from './host/sessionHostMcpServers.js';
import { registerHostAgents } from './host/sessionHostAgents.js';
import {
  drainBackgroundWorkBeforeClose,
} from './turn/backgroundWindDown.js';
import { SessionCommandManager } from './command/sessionCommandManager.js';
import { installThreadPermissionHandling } from './host/sessionPermissionChannel.js';
import {
  createSessionBroadcast,
  type SessionBroadcast,
} from './turn/sessionBroadcast.js';
import { attachSessionToolProgress } from './turn/sessionToolProgress.js';
import { attachSessionCodeModeTools } from './turn/sessionCodeModeTools.js';
import { attachSessionHookEvents } from './turn/sessionHookEvents.js';
import { registerHostHooks } from './host/sessionHostHooks.js';
import {
  createSessionEndCloseout,
  type SessionEndCloseout,
  type SessionEndCloseoutView,
} from './host/sessionEndCloseout.js';
import { installElicitationBridge } from './host/elicitationBridge.js';
import {
  installSessionCompressionStatusBridge,
  type SessionCompressionStatusBridge,
} from './turn/sessionCompressionStatus.js';
import {
  installSessionAgentsMdSizeWarning,
  type SessionAgentsMdSizeWarningBridge,
} from './turn/sessionAgentsMdSizeWarning.js';
import { chunkForkTranscriptEntries } from './turn/forkTranscriptMirror.js';
import { createHostArtifactRefresh } from './initialize/sessionArtifactResolver.js';
import { createModelPolicyCallback } from './initialize/sessionModelPolicy.js';
import {
  createInferenceReadiness,
  type InferenceReadiness,
} from './turn/inferenceReadiness.js';
import { createSessionHooks, type SessionHooks } from './turn/sessionHooks.js';
import {
  extractTrailingTextBlock,
  runSessionCompactCommand,
} from './turn/sessionCompactCommand.js';
import {
  createSessionSlashHandler,
  parseCompactInvocation,
  SessionBridgeSlashDecider,
} from './turn/sessionSlashCommands.js';

type ResumeHistoryData = Pick<
  ThreadResumeData,
  'messages' | 'fileHistorySnapshots' | 'sourceSessionId'
>;

/** 配置了 SessionEnd hook 超时时，closeout 窗口在 hook 超时上再留的收尾余量。 （SessionEnd フックのタイムアウトが設定されている場合、closeout ウィンドウにフックのタイムアウトへ上乗せする後片付け用の余裕時間） */
const SESSION_END_CLOSEOUT_CONFIGURED_MARGIN_MS = 1_000;

/**
 * flush 控制请求的有界等待。后台 review 的模型请求可能被自定义端点拖住（首包超时
 * 后会继续重试），flush 不能无限占用控制通道与宿主的 release 预算；到点先回执，
 * 剩余排干在 retire() 的后台 teardown 里继续。
 *
 * 日本語
 * flush 系の制御要求で待つ時間の上限。バックグラウンドのレビュー用モデル要求はカスタムエンドポイントによって
 * 長時間止まることがある（最初の応答チャンクがタイムアウトしても再試行を続ける）。flush が制御チャネルや
 * ホストの解放予算を無期限に占有してはいけないので、上限に達したら先に応答を返し、
 * 残りの排出は retire() のバックグラウンドの後片付け（teardown）で続ける。
 */
const FLUSH_CONTROL_WAIT_BOUND_MS = 5_000;

/**
 * `ThreadManager` 建会话时交进来的东西：三件由它自己持有的事实（sessionId / host /
 * cwd）加两件由宿主胶水翻译好的产品数据（cliArgs、resume transcript 路径）。argv 怎么
 * 解析、物化目录怎么找 transcript，都在 `sdk/thread/openSessionParams.ts` 做完，会话与
 * 承接方都不认识 wire 键。
 *
 * 日本語
 * ThreadManager がセッションを作るときに渡すもの: ThreadManager 自身が持つ 3 つの事実（sessionId / host / cwd）と、
 * ホスト側の接着コード（glue）が翻訳済みの 2 つのプロダクトデータ（cliArgs、resume 用 transcript のパス）。
 * argv の解析や、実体化ディレクトリから transcript を探す処理は sdk/thread/openSessionParams.ts で済ませてあり、
 * セッションも受け取り側も wire 上のキー名は知らない。
 * 【補足】readonly はプロパティの再代入を型レベルで禁止する（Java の final フィールドに近い）。
 * import('@qwen-code/core').X は「型だけをインラインで import する」書き方で、実行時の import は発生しない。
 */
export interface ThreadSessionParams {
  readonly businessType?: string;
  readonly businessModelKey?: string;
  readonly pluginManagerFactory?: import('@qwen-code/core').PluginManagerFactory;
  readonly getManagedResourcesProvider?: () => Promise<
    import('@qwen-code/core').ManagedResourcesProvider | undefined
  >;
  readonly sessionId: string;
  readonly cwd: string;
  /**
   * 会话级宿主通道：出站事件与八个反向请求都走它。会话因此不认识任何 wire 形状——
   * 不发帧、不知道 subtype 字符串、不做 request_id 关联。
   *
   * 日本語
   * セッション単位のホスト通信路: 外向きのイベントと 8 種類の逆方向リクエスト（セッション → ホストへの問い合わせ）はすべてこれを通る。
   * そのためセッションは wire の形を一切知らない。フレームを送らない、subtype 文字列を知らない、request_id の対応付けもしない。
   */
  readonly host: ThreadHost;
  /**
   * 会话装配所需的 CLI 选项集合。由工厂解析好后注入（SDK 下是 `parseWorkerArgs` 的
   * 产物）：argv 契约是上游协议，会话不解析它。本类在 cli 包内，因此直接吃 `CliArgs`
   * 类型不构成跨层依赖。
   *
   * 日本語
   * セッション組み立てに必要な CLI オプションの集合。ファクトリが解析済みのものを注入する（SDK では parseWorkerArgs の結果）。
   * argv の契約は上流のプロトコルなので、セッションは自分で解析しない。このクラスは cli パッケージ内にあるので、
   * CliArgs 型を直接受け取ってもレイヤーをまたぐ依存にはならない。
   */
  readonly cliArgs: CliArgs;
  /** 会话所属的产品启动面；缺省 sdk（既有嵌入方）。 （セッションが属するプロダクトの起動面。省略時は sdk（既存の組み込み利用者向け）） */
  readonly startupMode?: 'sdk' | 'acp' | 'headless';
  /**
   * 会话关闭时等待后台任务的策略，由宿主在 open 时声明。缺省用 core 的
   * `DEFAULT_BACKGROUND_WIND_DOWN_POLICY`（600s 等待、10s 硬界）；本类不读环境变量。
   *
   * 日本語
   * セッション終了時にバックグラウンドタスクをどう待つかのポリシー。ホストが open 時に宣言する。
   * 省略時は core の DEFAULT_BACKGROUND_WIND_DOWN_POLICY（600 秒待機、10 秒のハード上限）。このクラスは環境変数を読まない。
   */
  readonly backgroundWindDownPolicy?: BackgroundWindDownPolicy;
  /** 宿主已确立的认证类型；缺省从会话 settings 推导。 （ホストが確定済みの認証種別。省略時はセッションの settings から推定する） */
  readonly authType?: import('@qwen-code/core').AuthType;
/**
 * 仅 resume 路径会传：transcript 的绝对路径；不改变本会话的配置根。
 *
 * 日本語
 * resume（再開）経路でのみ渡される: transcript の絶対パス。このセッションの設定ルートは変えない。
 */
  readonly resumeTranscriptPath?: string;
  /** fork 既有历史结果，或普通 candidate 的投影；来源必须由独立 candidate 区分。 （fork 時は既存履歴の結果、通常時は candidate の投影（projection）。どちらが来たかは別フィールドの candidate の有無で区別する） */
  readonly resumeData?: ThreadResumeData;
  /** 普通冷恢复的临时候选与同一 attempt；不用于 fork 全历史。 （通常のコールド再開（cold resume）用の一時候補と、それを読んだのと同じ attempt。fork の全履歴には使わない） */
  readonly resumeCandidate?: ResumeTranscriptResult;
  /** 宿主随会话打开声明的动态 MCP server，在 `config.initialize()` 前注入。 （ホストがセッション open 時に宣言する動的 MCP サーバー。config.initialize() の前に注入される） */
  readonly dynamicMcpServers?: Record<string, MCPServerConfig>;
  /** 宿主文件系统包装；ACP 用它把读写转给客户端。 （ホストのファイルシステムのラッパー。ACP はこれを使って読み書きをクライアント側へ転送する） */
  readonly fileSystemServiceFactory?: (
    config: Config,
    fallback: FileSystemService,
  ) => FileSystemService;
  /**
   * 本会话是否由 fork 创建。由 Manager 的 fork 结果决定，不再从 `cliArgs.forkSession`
   * 反推——ACP / headless 接入时也复用同一个事实。
   *
   * 日本語
   * このセッションが fork で作られたかどうか。Manager の fork 結果で決まり、cliArgs.forkSession から逆算しない。
   * ACP / headless から接続した場合も同じ事実を使い回すため。
   */
  readonly forked?: boolean;
  /**
   * 阶段耗时日志。open_session 受理时创建、沿 open → Manager → 会话下传；
   * 非 SDK 入口不传时会话自己建一个（汇总的起点退化为构造时刻，仍可用）。
   *
   * 日本語
   * フェーズごとの所要時間ログ。open_session 受理時に作られ、open → Manager → セッションへと引き継がれる。
   * SDK 以外の入口から渡されない場合はセッションが自分で作る（集計の起点がコンストラクタ時刻になるが、それでも使える）。
   */
  readonly phaseLog?: SessionPhaseLog;
  /**
   * 必须借用应用持有的同一资源服务；关闭会话只释放项目 handle 和订阅，
   * 不能关闭其他会话仍在使用的用户资源和文件监听。
   *
   * 日本語
   * アプリが持つ同じリソースサービスを必ず借りること。セッションを閉じても解放するのはプロジェクトのハンドルと購読だけで、
   * 他のセッションが使っているユーザーリソースやファイル監視は閉じてはいけない。
   */
  readonly resourceService: ResourceService;
  /** 借用共享服务，关闭会话只退订监听，不销毁其他会话仍需使用的来源。 （共有サービスを借りる。セッションを閉じても監視の購読解除だけを行い、他セッションが使う情報源は破棄しない） */
  readonly settingsService: SettingsService;
  /** Process-level MCP pool owned by the application framework. */
  // アプリケーションの Framework が管理するプロセス共通の MCP プール。
  readonly mcpManager?: McpManager;
  readonly builtinPlugins?: import('@qwen-code/core').BuiltinPluginContributions;
  readonly permissionManager: import('@qwen-code/core').PermissionManager;
  /** 会话级 provider 工厂；Config 构造期调用，缺省时无贡献 provider。 （セッション単位の provider ファクトリ。Config 構築時に呼ばれる。省略時は追加の provider なし） */
  readonly modelProviderFactory?: NonNullable<
    ConfigParameters['modelProviderFactory']
  >;
  /**
   * 进程级 transport 注册表；构造会话级 ModelProviderManager 时按协议取 transport。
   *
   * 日本語
   * プロセス全体の transport レジストリ。セッション単位の ModelProviderManager を作るとき、プロトコルに応じて transport を取り出す。
   */
  readonly modelTransportManager: ModelTransportManager;
  /** 借用 framework 的共享配置服务，会话不接管其生命周期。 （framework の共有設定サービスを借りる。セッションはそのライフサイクルを引き受けない） */
  readonly customProviderManager?: CustomProviderManager;
  /** 借用 framework 的进程级 query 事件运行时；缺省时 runner 自建。 （framework のプロセス全体の query イベント実行環境を借りる。省略時は runner が自前で作る） */
  readonly queryEventRuntime?: import('@qwen-code/core').QueryEventRuntime;
}

/**
 * 本会话 argv 声明的 setting sources；undefined 表示按缺省（全部来源）加载。
 * 非法值在 open 阶段抛出，与 flag 解析同一套文案。
 *
 * 日本語
 * このセッションの argv で宣言された setting sources（設定の読み込み元）。undefined はデフォルト（全ソース）で読み込むことを意味する。
 * 不正な値は open の段階で例外にし、フラグ解析と同じ文言を使う。
 * 【補足】戻り値の readonly SettingSource[] は「読み取り専用配列」。SettingSource は 'user' | 'project' | 'local' 等の
 * 文字列リテラルのユニオン型で、Java の enum に近い役割を文字列で表している。空文字列は無視する。
 */
function parseSessionSettingSources(
  cliArgs: CliArgs,
): readonly SettingSource[] | undefined {
  if (!cliArgs.settingSources) return undefined;
  const sources: SettingSource[] = [];
  for (const name of cliArgs.settingSources) {
    if (name === '') continue;
    if (name !== 'user' && name !== 'project' && name !== 'local') {
      throw new Error(
        `Invalid setting source: "${name}". Valid options are: user, project, local`,
      );
    }
    sources.push(name);
  }
  return sources;
}

// 【補足】runner（SessionQueryRunner）がまだ作られていない間に届いた initialize の宣言を一時保管する入れ物。
// runner 生成後に applyRunnerDeclarationsToRunner() でまとめて反映される。各項目が「?」付き（省略可能）なのは
// 「宣言されなかったもの」と「宣言されたもの」を区別するため。
interface PendingRunnerDeclarations {
  promptSources?: {
    overrideSystemPrompt: string | null;
    appendSystemPrompt: string | null;
  };
  sdkMemoryPrompt?: ThreadMemoryPromptUpdate;
  includePartialMessages?: boolean;
  modelRequestPatches?: ReturnType<typeof parseModelPromptPatches>;
}

// 【補足】ThreadSession: 1 つの会話セッションの本体。implements ThreadSessionInternals は
// handlers/ 配下の各ハンドラが参照してよい内部 API（contract/handlerContract.ts）を満たすことを示す。
// フィールド群は「組み立て結果」「turn 状態」「SDK memory」「受信」「中断」などのグループに分かれている。
export class ThreadSession implements ThreadSessionInternals {
  readonly sessionId: string;
  /**
   * 阶段耗时日志。handlers / turn 经 `ThreadSessionInternals.phaseLog` 拿同一个实例，
   * 于是 open_session → 装配 → initialize → 首轮的阶段进同一张汇总表。
   *
   * 日本語
   * フェーズ所要時間ログ。handlers / turn は ThreadSessionInternals.phaseLog 経由で同じインスタンスを取得するので、
   * open_session → 組み立て → initialize → 最初のターン、の各フェーズが同じ集計表に入る。
   */
  readonly phaseLog: SessionPhaseLog;

  // ── 装配产物（每会话独占）──
  // ── 組み立て結果（セッションごとに専有）──
  private config: Config | undefined;
  private settings: LoadedSettings | undefined;
  /** 本会话 argv 声明的 setting sources；undefined = 未声明（全来源）。 （このセッションの argv が宣言した setting sources。undefined = 宣言なし（全ソース）） */
  private settingSources: readonly SettingSource[] | undefined;
/**
 * runner 面 initialize 声明的暂存：runner 懒建，握手期的声明先存这里，
 * runner 建好后回放一次，避免提示词来源、memory 等声明被静默丢弃。
 *
 * 日本語
 * runner 向けの initialize 宣言の一時保管。runner は遅延生成されるので、ハンドシェイク中の宣言はまずここに置き、
 * runner ができたら 1 回だけ再生する。こうしないとプロンプトの出所や memory などの宣言が黙って捨てられてしまう。
 */
  private pendingRunnerDeclarations: PendingRunnerDeclarations = {};
  private runner: SessionQueryRunner | null = null;
  // 【補足】同時に複数回 getQueryRunner() が呼ばれても同じ Promise を返すことで、runner を二重に作らないためのフィールド。
  /** 懒建 + memoize；普通装配失败可重试，本次恢复失败由 openingFailure 保留。 （遅延生成 + メモ化（memoize）。通常の組み立て失敗は再試行できるが、今回の resume 失敗は openingFailure に保持される） */
  private runnerPromise: Promise<SessionQueryRunner> | null = null;
  private transcriptWriter: TranscriptWriterHandle | undefined;
  /**
   * resume/fork 的恢复事实。plain resume 从 projection 的 index metadata 取，
   * fork 直接取宿主翻译好的 ThreadResumeData；两边都在这一个对象上消费，
   * 避免模型/目录只在其中一条链路上生效。
   *
   * 日本語
   * resume/fork で復元する事実。通常の resume は projection の index metadata から取り、
   * fork はホストが翻訳済みの ThreadResumeData をそのまま使う。どちらもこの 1 つのオブジェクト上で消費するので、
   * モデルやディレクトリの復元が片方の経路でしか効かない、という事態を防げる。
   */
  private resumeSnapshot: SessionResumeData | undefined;
  private pendingForkResumeData:
    | Omit<ThreadResumeData, 'forkTranscriptEntries'>
    | undefined;
  private forkTranscriptEntries: ThreadResumeData['forkTranscriptEntries'];
  private resumeReadState: TranscriptResumeReadState | undefined;
  private resumeMetadataLoaded = false;
  private resumeCandidate: ResumeTranscriptResult | undefined;
  private resumeAttempt: ResumeReadAttempt | undefined;
  /** open 阶段释放的读取 attempt；懒建 runner 时据此校验候选来源。 （open の段階で解放した読み取り attempt。runner を遅延生成するとき、候補の出所がこれと一致するかを検証する） */
  private releasedResumeAttempt: ResumeReadAttempt | undefined;
  /** 仅取消恢复，不提前中止退休阶段仍需使用的会话信号。 （resume だけを取り消すためのもの。retire 段階でまだ使うセッション用シグナルを早まって中断しないよう分けている） */
  private readonly resumeAbort = new AbortController();
  /** 本次 opening 的恢复失败事实，后续控制 / hook / turn 不再扫描。 （今回の opening で起きた resume 失敗。以後の制御 / フック / ターンはこれを見て即失敗し、再走査しない） */
  private openingFailure: Error | undefined;
  private readonly params: ThreadSessionParams;
  /**
   * 会话状态广播面：`available_models_update` / `commands_changed` / `status` /
   * `artifacts_update` 四类 system 帧，每会话一份，`start()` 末尾装配。为什么必须
   * 按会话重建（`coreEvents` 是进程级单例总线）见 sessionBroadcast.ts 的文件头。
   *
   * 日本語
   * セッション状態のブロードキャスト面: available_models_update / commands_changed / status / artifacts_update の
   * 4 種類の system フレームを扱う。セッションごとに 1 つ作り、start() の最後で組み立てる。
   * セッションごとに作り直す必要がある理由（coreEvents はプロセス全体で 1 つのイベントバス）は sessionBroadcast.ts の冒頭を参照。
   */
  private broadcast: SessionBroadcast | undefined;
  private unsubscribeToolProgress: (() => void) | undefined;
  private unsubscribeCodeModeTools: (() => void) | undefined;
  private unsubscribeHookEvents: (() => void) | undefined;
  private unsubscribeMcpServerUpdates: (() => void) | undefined;
  private compressionStatusBridge: SessionCompressionStatusBridge | undefined;
  private agentsMdSizeWarningBridge:
    | SessionAgentsMdSizeWarningBridge
    | undefined;
  /**
   * SessionStart / SessionEnd 的触发与一次性记账。三个标志与 finally 的三分支语义
   * 都在 sessionHooks.ts，会话只留两个入口。
   *
   * 日本語
   * SessionStart / SessionEnd フックの発火と「1 回だけ」の記録。3 つのフラグと finally の 3 分岐の意味は
   * sessionHooks.ts にあり、セッションは 2 つの入口だけを持つ。
   */
  private readonly hooks: SessionHooks;
  /**
   * SessionEnd 收尾窗口：close() 里包住 `hooks.fireEnd()` 的那一段。窗口内 SessionEnd 的
   * 反向请求与 hook 生命周期通知才出得去，边界与安全理由见 host/sessionEndCloseout.ts。
   *
   * 日本語
   * SessionEnd の後片付けウィンドウ: close() の中で hooks.fireEnd() を囲む区間。ウィンドウ内でのみ、
   * SessionEnd の逆方向リクエストとフックのライフサイクル通知が外に出られる。境界と安全上の理由は host/sessionEndCloseout.ts を参照。
   */
  private readonly sessionEndCloseout: SessionEndCloseout;
  /**
   * 会话级宿主通道：出站事件与八个反向请求都走它。会话因此不认识任何 wire 形状——
   * 不发帧、不知道 subtype 字符串、不做 request_id 关联。
   *
   * 日本語
   * セッション単位のホスト通信路: 外向きイベントと 8 種類の逆方向リクエストはすべてこれを通る。
   * そのためセッションは wire の形を知らない。フレームを送らず、subtype 文字列も知らず、request_id の対応付けもしない。
   */
  readonly host: ThreadHost;
  /**
   * 命令管理：入队 / 派发 / turn 记账 / 终态上报。以 `commandUuid` 为键的东西都在它
   * 那里，包括 `turnRunning` 与 `turnController`——那两个字段是它的 private，本类与
   * handler 在类型层面就拿不到，于是「记账只在一处发生」由结构保证而不是靠注释。
   *
   * 日本語
   * コマンド管理: キュー投入 / 派遣 / ターンの記帳 / 終了状態の報告。commandUuid をキーにするものはすべてここにあり、
   * turnRunning と turnController も含まれる。この 2 つは SessionCommandManager の private なので、このクラスや handler からは
   * 型レベルで触れない。つまり「記帳は 1 か所でしか起きない」ことをコメント頼みでなく構造で保証している。
   */
  private readonly commands: SessionCommandManager;
  /**
   * 收尾窗口里到来的 goal kickoff。result 已出但 `turnRunning` 尚未复位时，
   * set_goal/resume_goal 不能直接起下一轮；登记到这里，等命令管理器通知空闲后
   * 恰好补启动一次。
   *
   * 日本語
   * 後片付け中に届いた goal の kickoff（目標達成のための自動開始ターン）。result は出たが turnRunning がまだ戻っていない間は、
   * set_goal/resume_goal が次のターンを直接始められない。そこでここに登録しておき、コマンド管理器が空きを通知したら
   * ちょうど 1 回だけ補って開始する。
   */
  private pendingGoalKickoff = false;
/**
 * 后台任务登记表：复用 Config 上已有的登记表，否则本会话新建并挂回；
 * close 时只解绑自己新建的那一份。
 *
 * 日本語
 * バックグラウンドタスクの登録表（TaskRegistry）: Config に既にあるものを再利用し、なければこのセッションで新規作成して Config に取り付ける。
 * close 時には自分が新規作成したものだけを外す。
 */
  private taskRegistryRef: TaskRegistry | undefined;
  private ownsTaskRegistry = false;
  private cleanupTaskRegistryBridge: (() => void) | undefined;
  private cleanupBackgroundSubagentTaskListener: (() => void) | undefined;
  private backgroundSubagentPump: ReturnType<typeof setInterval> | undefined;
  private readonly backgroundSubagentTaskIds = new Set<string>();
  private readonly backgroundSubagentToolUseIds = new Set<string>();
  /** `side_question` 的按 request_id 取消控制器；同 id 并发要拒绝。 （side_question の request_id ごとの中断コントローラ。同じ id の並行実行は拒否する） */
  readonly sideQuestionControllers = new Map<string, AbortController>();
  /**
   * 推理面就绪（绑 auth → 等目录可信 → 对齐会话模型）。三步为什么必须成对、Promise
   * 去重与失败重试的记账，都在 inferenceReadiness.ts；会话只留一个入口。
   *
   * 日本語
   * 推論面の準備完了（認証を結び付け → ディレクトリの信頼を待ち → セッションのモデルを揃える）。3 ステップが組である理由、
   * Promise による重複排除、失敗時の再試行の記帳はすべて inferenceReadiness.ts にあり、セッションは入口を 1 つだけ持つ。
   */
  private readonly inference: InferenceReadiness;

  // ── turn 状态：会话字段，不是模块级单槽 ──
  // ── ターン状態: セッションのフィールドであり、モジュール単位の単一スロットではない ──
  private initialized = false;
  /** initialize 显式模型优先于 Writer 接管后的历史配置恢复。 （initialize で明示されたモデルは、Writer が引き継いだ後の履歴からの設定復元より優先される） */
  private hasInitializeRuntimeOverride = false;
  private promptSuggestionsEnabled = false;
/** SDK 是否把 plan mode 与 permission mode 当作独立控制面，决定 init 帧的视图。 （SDK が plan mode と permission mode を独立した制御面として扱うかどうか。init フレームの見せ方を決める） */
  private independentPlanModeControls = false;
/** initialize 声明的两个装配开关；回调按调用时的值门禁，不在装配时快照。 （initialize で宣言される 2 つの組み立てスイッチ。コールバックは組み立て時のスナップショットでなく、呼び出し時の値で判定する） */
  private modelPolicyProviderEnabled = false;
  private resolveSessionArtifactsEnabled = false;
  private artifactPresentationEnabled = false;
/**
 * `initialize` 的 `supportsCatalogReadyInitialize` 声明：为真时推理就绪流程
 * 才跑完整运行时阶段，用于把别名/展示名归一到 catalog key。
 *
 * 日本語
 * initialize の supportsCatalogReadyInitialize 宣言。true のときだけ推論準備処理が完全なランタイム段階まで実行し、
 * モデルの別名や表示名をカタログのキーに正規化する。
 */
  private catalogReadyInitializeEnabled = false;

  // ── SDK memory / skill evolution（initialize 声明驱动，宿主实现） ──
  // ── SDK memory / skill evolution（initialize の宣言で有効化され、実装はホスト側）──
  private memoryEnabled = false;
  private skillEvolutionEnabled = false;
/** 回包要合并进 control_response 的两个字段。 （応答（control_response）にマージする 2 つのフィールド） */
  private effectiveMemory: Record<string, unknown> | undefined;
  private effectiveSkillEvolution: Record<string, unknown> | undefined;
  /** initialize 声明的 agent 注册结果；回包据此透出未生效的声明。 （initialize で宣言された agent の登録結果。応答でこれを使い、有効にならなかった宣言をホストへ伝える） */
  private agentRegistrationFailures: readonly ThreadAgentRegistrationFailure[] = [];

  // ── 入站派发 ──
  // ── 受信側の派遣 ──
  private transcriptUnsubscribe: (() => void) | undefined;
  /** 运行配置变更跟随写入 transcript，resume 才能恢复会话内切过的模型。 （実行設定の変更を transcript に追従して書き込む。これがないと、resume 時にセッション中に切り替えたモデルを復元できない） */
  private runtimeConfigRecorderUnsubscribe: (() => void) | undefined;

  // ── 会话级中止 ──
  // ── セッション単位の中断 ──
  private readonly sessionAbort = new AbortController();
/**
 * bridge 准入判定器：懒建并缓存 CommandService；使用会话级信号，随会话一起中止。
 *
 * 日本語
 * bridge のスラッシュコマンド受け入れ判定器: CommandService を遅延生成してキャッシュする。セッション単位のシグナルを使い、セッションと一緒に中断される。
 */
  private bridgeSlashDecider: SessionBridgeSlashDecider | undefined;
  private terminated = false;
  /** 信道关闭结果（含 transcript flush 屏障）；closeChannel 幂等复用。 （通信路クローズの結果（transcript flush の待ち合わせ用 Promise を含む）。closeChannel を何度呼んでもこれを再利用する（冪等）） */
  private channelClosePromise:
    | Promise<{ transcriptFlushed: Promise<void> }>
    | undefined;
  /** 退休收尾；retire 幂等复用。 （retire（引退・後片付け）の結果。retire を何度呼んでもこれを再利用する） */
  private retirePromise: Promise<void> | undefined;
  /** 兼容 close()（closeChannel + flush + retire）的幂等结果。 （互換用 close()（closeChannel + flush + retire）の冪等な結果） */
  private closeCompatPromise: Promise<void> | undefined;
  /**
   * 见 `ThreadSession.termination`：自行终止时 resolve 恰好一次，被 `close()` 收掉不
   * resolve（承接方自己关的，它知道）。executor 同步执行，所以 ctor 里赋值完就能用。
   *
   * 日本語
   * ThreadSession.termination を参照: セッションが自ら終了したときにちょうど 1 回 resolve される。close() で閉じられた場合は
   * resolve しない（受け取り側が自分で閉じたので分かっている）。Promise の executor は同期実行されるので、
   * コンストラクタ内で代入が終わればすぐ使える。
   * 【補足】resolveTermination! の「!」は definite assignment assertion（明確な代入アサーション）。
   * 「コンストラクタ内で必ず代入される」とコンパイラに伝えるための TypeScript 固有の記法。
   */
  readonly termination: Promise<ThreadTerminationReason>;
  private resolveTermination!: (termination: ThreadTerminationReason) => void;

  constructor(params: ThreadSessionParams) {
    // 不让 params 长期持有一次性 Writer 种子；接管/失败后可统一释放候选引用。
    // params に使い捨ての Writer の種（resumeCandidate など）を長く保持させない。引き継ぎ後や失敗後に候補の参照をまとめて解放できるようにする。
    // 【補足】分割代入（destructuring）で resumeCandidate / resumeData を取り出し、残り（...sessionParams）だけを this.params に保存している。
    const { resumeCandidate, resumeData, ...sessionParams } = params;
    this.params = sessionParams;
    if (!resumeCandidate && resumeData) {
      const { forkTranscriptEntries, ...forkResumeData } = resumeData;
      this.pendingForkResumeData = forkResumeData;
      if (params.cliArgs.sessionMirror) {
        this.forkTranscriptEntries = forkTranscriptEntries;
      }
    }
    this.resumeCandidate = resumeCandidate;
    this.resumeAttempt = resumeCandidate?.attempt;
    this.sessionId = params.sessionId;
    this.host = params.host;
    this.phaseLog = params.phaseLog ?? new SessionPhaseLog(params.sessionId);
    this.termination = new Promise<ThreadTerminationReason>((resolve) => {
      this.resolveTermination = resolve;
    });
    // 【補足】SessionCommandManager に、ターン実行（runTurn）・中断・終了などのコールバックを渡す。
    // アロー関数で this を束縛しているので、コマンド管理器側から呼ばれても ThreadSession のメソッドとして動く（Java のラムダに近い）。
    this.commands = new SessionCommandManager({
      sessionId: params.sessionId,
      emit: (event) => this.host.events.emit(event),
      isTerminated: () => this.terminated,
      runTurn: (
        msg,
        controller,
        commandUuid,
        backgroundWakeBusinessId,
        continuationId) =>
        this.runTurn(
          msg,
          controller,
          commandUuid,
          backgroundWakeBusinessId,
          continuationId
        ),
      abortRunner: () => this.runner?.abort(),
      cancelPromptSuggestion: () => this.runner?.cancelPromptSuggestion(),
      hasPersistedUuid: (uuid) =>
        this.runner?.hasPersistedMessageUuid(uuid) ?? false,
      terminate: (reason) => this.terminate(reason),
      onTurnSettled: () => this.flushPendingGoalKickoff(),
    });
    this.sessionEndCloseout = createSessionEndCloseout({
      sessionId: params.sessionId,
      // 延迟求值：此刻 Config 还没装配，hook 配置的超时只能等开窗时读。
      // SessionEnd 预算：hookSystem clamp 到 1.5–60s，缺省 10s。
      //
      // 日本語
      // 遅延評価: この時点では Config がまだ組み立てられていないので、フックに設定されたタイムアウトはウィンドウを開く時点でしか読めない。
      // SessionEnd の予算: hookSystem が 1.5〜60 秒に丸め、デフォルトは 10 秒。
      windowMs: () => {
        const configured = this.config
          ?.getHookSystem?.()
          ?.getSessionEndTimeoutMs?.(SessionEndReason.Other);
        return configured === undefined
          ? undefined
          : configured + SESSION_END_CLOSEOUT_CONFIGURED_MARGIN_MS;
      },
    });
    // 在 ctor 里建而不是字段初始化器：字段初始化按声明顺序跑，而它要读的
    // `sessionAbort` 声明在本字段之后。config / settings 用 getter 读，此刻还不存在。
    //
    // 日本語
    // フィールド初期化子ではなくコンストラクタで作る理由: フィールド初期化は宣言順に走るが、ここで読む sessionAbort は
    // このフィールドより後に宣言されているため。config / settings は getter 経由で読むので、この時点で存在しなくてよい。
    this.inference = createInferenceReadiness({
      sessionId: params.sessionId,
      signal: this.sessionAbort.signal,
      ensureAuthReady: this.host.requests.ensureAuthReady?.bind(
        this.host.requests,
      ),
      prepareInference: this.host.requests.prepareInference?.bind(
        this.host.requests,
      ),
      ...(params.authType === undefined ? {} : { authType: params.authType }),
      getConfig: () => this.requireConfig(),
      getSettings: () => this.requireSettings(),
      // 推理就绪第二段（完整运行时、waitEndpoint:true）按该开关门禁。
      // 推論準備の第 2 段（完全なランタイム、waitEndpoint:true）はこのスイッチで制御される。
      isCatalogReadyInitializeEnabled: () =>
        this.isCatalogReadyInitializeEnabled(),
      getPhaseLog: () => this.phaseLog,
    });
    this.hooks = createSessionHooks({
      sessionId: params.sessionId,
      signal: this.sessionAbort.signal,
      isTerminated: () => this.terminated,
      getConfig: () => this.config,
      peekQueryRunner: () => this.runner,
      ensureQueryRunner: () => this.getQueryRunner(),
      isResume: () => this.params.resumeTranscriptPath !== undefined,
    });
  }

  /**
   * 造一个**已启动**的会话。构造与 `start()` 在这里合成一步：承接方拿不到「造好但没
   * 启动」的中间态，也就没机会在装配完成前把调用转进来。启动失败直接抛，由承接方按
   * open 失败处理、不留表项。
   *
   * 日本語
   * 「起動済み」のセッションを作る。コンストラクタと start() をここで 1 ステップにまとめている。
   * 受け取り側は「作られたが起動していない」中間状態を手にできないので、組み立て完了前に呼び出しを転送してしまう機会もない。
   * 起動に失敗したら例外をそのまま投げ、受け取り側は open 失敗として扱い、登録表にエントリを残さない。
   * 【補足】呼び出し元: thread-manager/threadManager.ts（ThreadManager のセッション open 処理）。
   * resume（既存セッションの再開）でかつ fork でない場合は、まず beginResumeRead() で「読み取り枠（attempt）」を確保し、
   * その attempt の中で start() を実行する。attempt はプロセス全体で同時に行う resume 読み取りの数と時間を制限する仕組み。
   */
  static async create(params: ThreadSessionParams): Promise<ThreadSession> {
    const session = new ThreadSession(params);
    try {
      if (params.resumeTranscriptPath !== undefined && !params.forked) {
        session.resumeAttempt ??= await beginResumeRead({
          signal: session.resumeAbort.signal,
        });
      }
      const attempt = session.resumeAttempt;
      if (attempt) await attempt.run(() => session.start());
      else await session.start();
      attempt?.check();
      // open 完成即归还进程级读取名额：会话可能空闲很久，租约与 60s 时限只覆盖
      // 真正的读取/装配；runner 懒建到首个 prompt 时再按候选重建 attempt。
      // 外层还有 Manager 的 run() 时由它在 open 成功后释放，避免嵌套者提前终结。
      //
      // 日本語
      // open が終わったらすぐにプロセス全体の読み取り枠を返す。セッションは長く待機状態になり得るので、リース（lease）と 60 秒の時限は
      // 実際の読み取り・組み立てだけをカバーする。runner は最初の prompt まで遅延生成され、そのとき候補に基づいて attempt を作り直す。
      // 外側に Manager の run() がある場合は、open 成功後に Manager が解放する。入れ子の内側が先に終わらせてしまわないようにするため。
      if (attempt && !attempt.hasActiveRun()) session.releaseResumeLease();
      return session;
    } catch (error) {
      // 未返回的半成品不会进入 Manager 注册表，必须在这里释放已申请的会话资源。
      // 返されなかった半端なセッションは Manager の登録表に入らないので、ここで確保済みのセッションリソースを解放しなければならない。
      try {
        await session.close().catch((cleanupError: unknown) => {
          runLogger.warn('[thread-session] failed startup cleanup', {
            sessionId: params.sessionId,
            error: cleanupError,
          });
        });
      } finally {
        session.finishResumeRead();
      }
      throw error;
    }
  }

  // ===========================================================================
  // 生命周期
  // ライフサイクル（生成・起動・終了）
  // ===========================================================================

/**
 * 装配会话运行时。runner 按首个 prompt 懒建，open 回执不等模型目录与工具注册表。
 *
 * 日本語
 * セッションの実行環境を組み立てる。runner は最初の prompt まで遅延生成するので、open の応答はモデル一覧やツールレジストリの準備を待たない。
 * 【補足】処理の流れ:
 * 1. settings（user / project / local / flag の 4 層）を解決する。
 * 2. loadCliConfig() でセッション専用の Config を作り、config.initialize() で初期化する。
 * 3. resume / fork の場合、元セッションのモデル・推論設定・作業ディレクトリを復元する。
 * 4. 初期化後の起動処理（auto モード判定器、shell/git の予熱）と fork の計画ファイル移行を行う。
 * 5. タスク登録表・状態ブロードキャスト・フックイベント・MCP 関連ブリッジなどを取り付ける。
 * 各段階は phaseLog.phase() で囲まれ、所要時間がフェーズログに記録される（第 1 引数の中国語はログ用のフェーズ名で、実行時の文字列なので変更しない）。
 */
  private async start(): Promise<void> {
    const { cliArgs, cwd, sessionId, settingsService } = this.params;
    // 诊断 segment 按会话声明的目录归档：daemon 进程内多会话，process.cwd() 是部署目录。
    // 診断用 segment はセッションが宣言したディレクトリ単位で保存する。daemon プロセスには複数セッションが同居し、process.cwd() はデプロイ先ディレクトリなので使えない。
    sessionLogger.bindSessionProject(sessionId, cwd);
// `--include-hook-events` 来自本会话 argv，但 core 的开关是进程级单例：
// 任一需要 hook 事件的会话会为整个 daemon 打开，归多会话串扰统一处理。
//
// 日本語
// --include-hook-events はこのセッションの argv から来るが、core 側のスイッチはプロセス全体のシングルトン。
// どれか 1 つのセッションがフックイベントを必要とすると daemon 全体で有効になる。複数セッション間の干渉としてまとめて扱う方針。
    if (cliArgs.includeHookEvents) {
      setAllHookEventsEnabled(true);
      runLogger.log('[thread-session] all hook events enabled', { sessionId });
    }
    // Pass this session's flag settings directly to its settings resolver.
    // このセッションのフラグ設定を、対応する設定リゾルバーに直接渡す。
    const flagSettings = cliArgs.settings
      ? resolveSessionFlagSettings(cliArgs.settings, cwd)
      : undefined;
    // `--setting-sources` 同理是本会话的 argv 事实：loadSettings 的来源过滤按它收窄，
    // `--setting-sources` 收窄 loadSettings 的来源；缺省走进程默认（全开）。
    //
    // 日本語
    // --setting-sources も同様にこのセッションの argv の事実: loadSettings の読み込み元をこれで絞り込む。
    // 省略時はプロセスのデフォルト（すべて有効）。
    const settingSources = parseSessionSettingSources(cliArgs);
    this.settingSources = settingSources;
    const headless = isHeadlessMode(cliArgs);
    if (!settingsService.isInitialized || !settingsService.getDefinition()) {
      createCliSettingsService({
        service: settingsService,
        environmentPolicy: 'session',
      });
    }
    const settings = this.phaseLog.phaseSync(
      '读取会话设置',
      'settingsService.resolve(options)：复用文件源并独立合并 user / project / local / flag 四层设置，来源按 argv 声明过滤、flag 层按本会话 argv',
      () =>
        settingsService.resolve({
          ...getSettingsResolveOptions(cwd, settingSources, flagSettings),
          // Session flags, not the daemon terminal, determine execution mode.
          // 実行モードの判定には、デーモンの端末ではなくセッションのフラグを使う。
          headless,
        }),
    );
    this.settings = settings;
    // `startupMode: 'sdk'` 由 stream-json 参数决定，影响 customProviderAccessMode 等分支。
    // startupMode: 'sdk' は stream-json 引数によって決まり、customProviderAccessMode などの分岐に影響する。
    const config = await this.phaseLog.phase(
      '构造会话 Config',
      'loadCliConfig：把 argv 与合并设置落地成会话级 Config，不含 initialize',
      async () =>
        loadCliConfig(settings, sessionId, cliArgs, {
          cwd,
          ...(headless ? { trustedFolder: settings.isTrusted } : {}),
          startupMode: this.params.startupMode ?? 'sdk',
          // 进程级 ResourceService 由 ThreadManager 传入，同进程所有会话共享一份。不传就会
          // 走 Config 的兜底 new ResourceService()，每会话各建一份（见 ThreadSessionParams）。
          //
          // 日本語
          // プロセス全体の ResourceService は ThreadManager から渡され、同一プロセスの全セッションで 1 つを共有する。渡さないと
          // Config のフォールバック new ResourceService() が使われ、セッションごとに別々に作られてしまう（ThreadSessionParams を参照）。
          resourceService: this.params.resourceService,
          pluginManagerFactory: this.params.pluginManagerFactory,
          managedResourcesProvider:
            await this.params.getManagedResourcesProvider?.(),
          settingsService: this.params.settingsService,
          mcpManager: this.params.mcpManager,
          builtinPlugins: this.params.builtinPlugins,
          modelProviderFactory: this.params.modelProviderFactory,
          permissionManager: this.params.permissionManager,

          modelTransportManager: this.params.modelTransportManager,
          customProviderManager: this.params.customProviderManager,
          builtinPluginsInitialization: Promise.resolve(),
          startupPhaseObserver: (record) =>
            this.phaseLog.recordExternal(
              record.name,
              record.name,
              record.durationMs,
              record.status,
            ),
          projectHooks: settings.project?.settings.hooks,
          localHooks: settings.local?.settings.hooks,
          userHooks: settings.user?.settings.hooks,
          flagHooks: settings.flag?.settings.hooks,
        }),
    );
    this.config = config;
    config.setBusinessType(this.params.businessType);
    config.setBusinessModelKey(this.params.businessModelKey);
    this.unsubscribeCodeModeTools = attachSessionCodeModeTools({
      snapshots: config.toolCallSnapshots,
      sessionId: config.getSessionId(),
      emitMessage: message => this.host.events.emit({ kind: 'threadMessage', message }),
    });
    // Replay creation entries before initialization can append target metadata.
    // 初期化で対象のメタデータが追記される前に、作成時の項目を再生する。
    if (cliArgs.sessionMirror) {
      this.transcriptUnsubscribe = config
        .getTranscriptStore()
        .addCommitObserver((filePath, entries) =>
          this.host.events.emit({
            kind: 'transcriptMirror',
            filePath,
            entries,
          }),
        );
      await this.emitForkTranscriptMirror();
    }
    if (this.params.fileSystemServiceFactory) {
      config.setFileSystemService(
        this.params.fileSystemServiceFactory(
          config,
          config.getFileSystemService(),
        ),
      );
    }
    if (this.params.dynamicMcpServers) {
      config.setDynamicMcpServers(this.params.dynamicMcpServers);
    }
    await this.phaseLog.phase(
      'Config 初始化',
      '存储、builtin 插件、上下文索引、shell 探测、资源与 agent / 工具注册、agent team；' +
        'MCP 连接与技能发现异步踢出、不在本阶段等待',
      () => config.initialize(),
    );

    // resume / fork 的恢复事实：源会话的模型、推理档位与工作目录。
    // 必须在 initialize 之后（目录与权限上下文此时才存在）、首轮之前——恢复晚于
    // 首轮就等于没恢复：请求会带着默认模型发出去，源会话的模型再也不会被用上。
    //
    // 日本語
    // resume / fork で復元する事実: 元セッションのモデル、推論レベル、作業ディレクトリ。
    // initialize の後（ディレクトリと権限のコンテキストはこの時点で初めて存在する）かつ最初のターンの前でなければならない。
    // 復元が最初のターンより遅れると復元しなかったのと同じ: リクエストはデフォルトモデルで送られ、元セッションのモデルは二度と使われない。
    await this.phaseLog.phase(
      '恢复会话事实',
      'loadResumeMetadata：读源 transcript 的恢复元数据，并应用运行配置与工作目录',
      async () => {
        await this.loadResumeMetadata(config);
        await this.applyResumeRuntimeConfig(config);
        this.applyResumeWorkspaceDirectories(config);
      },
    );

// Config 初始化后的启动生命周期：接线 auto-mode 判定器并预热 shell/git，
// 否则 auto 模式会退回人工审批、首轮请求承担采集成本。
//
// 日本語
// Config 初期化後の起動ライフサイクル: auto モードの判定器（classifier）を接続し、shell/git を予熱する。
// これがないと auto モードは人手の承認に戻ってしまい、最初のターンのリクエストが情報収集のコストを負担することになる。
    await this.phaseLog.phase(
      'Config 初始化后启动生命周期',
      'runAfterConfigInitializedStartup：initializeAutoModeClassifier + shell/git 预热 + 会话配置快照',
      () => runAfterConfigInitializedStartup(config),
    );

    // fork 的标准 session 创建收尾：把源会话的计划文件复制到本会话。入口（SDK / 未来的
    // ACP / headless）不再各自做这一步；失败不阻断装配，与 headless / TUI 的既有语义一致。
    //
    // 日本語
    // fork の標準的なセッション作成の仕上げ: 元セッションの計画（plan）ファイルをこのセッションへコピーする。入口（SDK / 将来の
    // ACP / headless）ごとに個別にやる必要はない。失敗しても組み立ては止めない（headless / TUI の既存の挙動と同じ）。
    await this.phaseLog.phase(
      'fork 计划状态迁移',
      'copyPlanForResume：从源会话复制计划文件到本会话（失败不阻断装配）',
      () => this.copyForkPlanState(config),
    );

// 认证是 daemon 级共享事实，会话不再单独初始化；推理面就绪（authType 绑定、
// 目录预热、模型对齐）属于 initialize，见 inferenceReadiness.ts。
//
// 日本語
// 認証は daemon 全体で共有される事実なので、セッションは個別に初期化しない。推論面の準備（authType の結び付け、
// ディレクトリの予熱、モデルの整合）は initialize の担当（inferenceReadiness.ts を参照）。
    this.phaseLog.phaseSync(
      '会话广播与桥接装配',
      '任务注册表、状态广播面、hook 事件订阅、MCP elicitation 桥、压缩状态桥、记忆管线、命令面挂载',
      () => {
        this.setupTaskRegistry(config);
        this.broadcast = createSessionBroadcast({
          config,
          sessionId,
          emitNotice: (notice) => this.emitNotice(notice),
          getQueryRunner: () => this.runner,
          getSettings: () => this.getCurrentSettings(),
          isIndependentPlanModeControls: () => this.independentPlanModeControls,
        });
        this.unsubscribeHookEvents = attachSessionHookEvents({
          sessionId,
          emitNotice: (notice) => this.emitNotice(notice),
        });
// MCP elicitation 桥；不装则所有需要用户补充输入的授权流会静默 cancel。
// MCP elicitation（ユーザーへの追加入力要求）ブリッジ。これを付けないと、ユーザーの追加入力が必要な認可フローがすべて黙ってキャンセルされる。
        installElicitationBridge({
          config,
          sessionId,
          emitNotice: (notice) => this.emitNotice(notice),
          elicit: (payload, options) =>
            this.host.requests.elicit(payload, options),
        });
        // MCP 目录变更桥：会话内 server 的工具目录刷新要通知宿主（query.mcp.server_updated）。
        // MCP のツール一覧変更ブリッジ: セッション内サーバーのツール一覧が更新されたらホストへ通知する（query.mcp.server_updated）。
        this.unsubscribeMcpServerUpdates = config
          .getMcpClientManager()
          ?.onServerEvent((key, event) => {
            if (event.type !== 'tools') return;
            this.emitNotice({
              kind: 'mcpServerUpdated',
              serverName: key.name,
              change: 'tools',
              toolsCount: event.tools.length,
            });
          });
        // 自动压缩状态桥。worker 在 headless 输出侧装了同语义的一份；daemon 不装则
        // 自动压缩期间宿主只看到静默等待，手动 /compact 的帧仍由命令链自己发。
        //
        // 日本語
        // 自動圧縮（auto compaction）の状態ブリッジ。worker は headless 出力側に同じ意味のものを付けている。daemon で付けないと、
        // 自動圧縮中にホストからは無言で待たされているようにしか見えない。手動 /compact のフレームはコマンド側が自分で送る。
        this.compressionStatusBridge = installSessionCompressionStatusBridge({
          sessionId,
          emit: (message) =>
            this.host.events.emit({ kind: 'threadMessage', message }),
        });
        // AGENTS.md 超限警告；不装则宿主看不到提示。
        // AGENTS.md のサイズ超過警告。付けないとホストに警告が届かない。
        this.agentsMdSizeWarningBridge = installSessionAgentsMdSizeWarning({
          config,
          emit: (message) =>
            this.host.events.emit({ kind: 'threadMessage', message }),
        });
        this.commands.attach();
      },
    );
    const sourceSessionId =
      (this.resumeSnapshot ?? this.pendingForkResumeData)?.sourceSessionId ??
      this.params.cliArgs.resume;
    runLogger.log('[thread-session] started', {
      sessionId,
      cwd,
      resume: this.params.resumeTranscriptPath !== undefined,
      fork: this.params.forked === true,
      ...(sourceSessionId === undefined ? {} : { sourceSessionId }),
    });
  }

  /**
   * fork 的计划状态迁移：源会话的计划文件可能只存在于源 id 名下，复制到本会话后
   * 模型不需要重新读取或重新生成计划。失败只告警，不影响会话可用性。
   *
   * 日本語
   * fork 時の計画状態の移行: 元セッションの計画ファイルは元の id の下にしか存在しないことがあり、このセッションへコピーしておけば
   * モデルが計画を読み直したり作り直したりせずに済む。失敗は警告のみで、セッションの利用可否には影響しない。
   */
  private async copyForkPlanState(config: Config): Promise<void> {
    const resumeData = this.resumeSnapshot ?? this.pendingForkResumeData;
    if (this.params.forked !== true || !resumeData) return;
    const planStateManager = config.planStateManager;
    if (!planStateManager) return;
    await planStateManager
      .copyPlanForResume(
        resumeData.messages,
        resumeData.sourceSessionId ?? this.sessionId,
        this.sessionId,
        config.storage.getPlansDir(),
      )
      .catch((error: unknown) => {
        runLogger.warn('[thread-session] fork plan state copy failed', {
          sessionId: this.sessionId,
          error,
        });
      });
  }

/**
 * 关闭信道：封出站、取消在途 turn / 排队命令 / 反向请求、跑 SessionEnd 并启动
 * transcript flush。返回的 `transcriptFlushed` 是新 open 的串行屏障。
 * 不抛错，失败只记日志。
 *
 * 日本語
 * 通信路を閉じる: 外向き送信を封じ、実行中のターン / キュー中のコマンド / 逆方向リクエストを取り消し、SessionEnd を実行し、
 * transcript の flush を開始する。戻り値の transcriptFlushed は、同じセッションを新たに open する際の直列化の待ち合わせ点になる。
 * 例外は投げず、失敗はログに残すだけ。
 * 【補足】channelClosePromise ??= ... により 2 回目以降の呼び出しは最初の Promise を返す（冪等）。
 * ??= は「左辺が null/undefined のときだけ代入する」演算子。
 */
  async closeChannel(): Promise<{ transcriptFlushed: Promise<void> }> {
    this.channelClosePromise ??= Promise.resolve().then(async () => {
      this.terminated = true;
      this.resumeAbort.abort();
      this.finishResumeRead();
      try {
        await this.interruptTurn();
      } catch (error) {
        this.logCloseFailure('interruptTurn', error);
      }
      // develop 新增：先取消在途命令并排干，再统一报 discarded。
      // 先に実行中のコマンドを取り消して排出し、その後まとめて discarded（破棄）を報告する（develop ブランチで追加された処理）。
      try {
        await this.commands.cancelAndDrain();
      } catch (error) {
        this.logCloseFailure('cancelAndDrain', error);
      }
      try {
        await this.commands.discardQueuedAndReport();
      } catch (error) {
        this.logCloseFailure('discardQueuedAndReport', error);
      }
      // 在途 side_question 是旧信道上的反向请求：信道关了就不该再等旧宿主的答复。
      // 実行中の side_question は古い通信路上の逆方向リクエスト。通信路が閉じたら、古いホストからの返答を待つべきではない。
      for (const controller of this.sideQuestionControllers.values()) {
        controller.abort();
      }
      this.sideQuestionControllers.clear();
      // SessionEnd 必须在 close 回包前跑完（SDK 依赖它）；窗口只放行 hook 回调与
      // 生命周期通知，见 host/sessionEndCloseout.ts。runner / config 在 retire 前都还活着。
      //
      // 日本語
      // SessionEnd は close の応答を返す前に完了していなければならない（SDK がそれに依存している）。ウィンドウはフックのコールバックと
      // ライフサイクル通知だけを通す（host/sessionEndCloseout.ts を参照）。runner / config は retire までは生きている。
      try {
        await this.sessionEndCloseout.run(() => this.hooks.fireEnd());
      } catch (error) {
        this.logCloseFailure('SessionEnd hook', error);
      }
      // 启动 flush（不等）：只有它是 open 的屏障，其余后台任务各跑各的。
      // flush を開始する（待たない）: open の待ち合わせ点になるのはこれだけで、その他のバックグラウンドタスクはそれぞれ独立に進む。
      const transcriptFlushed = Promise.resolve(this.transcriptWriter?.flush())
        .then(() => undefined)
        .catch((error: unknown) => {
          this.logCloseFailure('transcript flush', error);
        });
      return { transcriptFlushed };
    });
    return this.channelClosePromise;
  }

  /**
   * 退休：信道关闭后，排干后台管线并释放旧 Config 与其余资源。由承接方在后台执行、
   * 不阻塞 close。顺序沿用原 closeRuntime：drain 必须早于 sessionAbort.abort()，
   * 因为 drain 要真的跑 turn、而 turn 用会话信号。
   *
   * 日本語
   * 引退（retire）: 通信路を閉じた後に、バックグラウンドのパイプラインを排出し、古い Config とその他のリソースを解放する。
   * 受け取り側がバックグラウンドで実行し、close をブロックしない。順序は旧 closeRuntime を踏襲する: drain は sessionAbort.abort() より
   * 前でなければならない。drain は実際にターンを走らせることがあり、ターンはセッションのシグナルを使うため。
   * 【補足】cleanup() ヘルパーは各後片付けの例外を errors に溜めて処理を続け、最後にまとめて投げる。
   * 1 つの失敗で残りの解放処理が飛ばされないようにするため。
   */
  retire(): Promise<void> {
    this.retirePromise ??= Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      const cleanup = async (action: () => unknown): Promise<void> => {
        try {
          await action();
        } catch (error) {
          errors.push(error);
        }
      };
      await cleanup(() => this.stopBackgroundSubagentPump());
      await cleanup(() => this.cleanupBackgroundSubagentTaskListener?.());
      this.cleanupBackgroundSubagentTaskListener = undefined;
      await cleanup(() => this.compressionStatusBridge?.dispose());
      this.compressionStatusBridge = undefined;
      await cleanup(() => this.agentsMdSizeWarningBridge?.dispose());
      this.agentsMdSizeWarningBridge = undefined;
      await cleanup(() => this.drainBackgroundWork());
      await cleanup(() => this.sessionAbort.abort());
      // interruptTurn / discardQueuedAndReport / SessionEnd 已在 closeChannel 完成。
      // interruptTurn / discardQueuedAndReport / SessionEnd は closeChannel の中で完了済み。
      await cleanup(() => this.commands.dispose());
      await cleanup(() => this.transcriptUnsubscribe?.());
      this.transcriptUnsubscribe = undefined;
      await cleanup(() => this.runtimeConfigRecorderUnsubscribe?.());
      this.runtimeConfigRecorderUnsubscribe = undefined;

      // 作用域限本会话：绝不能调 ExecutionLifecycleService.terminateAll()——那是
      // 进程级 static（executionLifecycleService.ts:258），会杀掉所有会话的后台任务。
      //
      // 日本語
      // 対象はこのセッションに限定する: ExecutionLifecycleService.terminateAll() は絶対に呼んではいけない。あれはプロセス全体の static
      // （executionLifecycleService.ts:258）で、全セッションのバックグラウンドタスクを殺してしまう。
      await cleanup(() => this.config?.disposeToolExecution());
      await cleanup(() => this.cleanupTaskRegistryBridge?.());
      this.cleanupTaskRegistryBridge = undefined;
      if (this.ownsTaskRegistry && this.config) {
        await cleanup(() => {
          this.config!.taskRegistry = undefined;
        });
      }
      this.taskRegistryRef = undefined;
      // 记忆/演进管线由宿主持有：drain 内部先退订再等在途任务，且必须早于 artifact
      // flush（`broadcast.dispose()` 的第一步），因为记忆生成会写盘，产物要赶上最后一批快照。
      //
      // 日本語
      // memory / evolution のパイプラインはホストが持つ: drain は内部で購読解除してから実行中のタスクを待つ。また artifact の flush
      // （broadcast.dispose() の最初の段階）より前でなければならない。memory 生成はディスクに書くので、その成果物を最後のスナップショットに間に合わせるため。
      if (this.config) {
        await cleanup(() => this.drainSessionPipelines(this.config!));
      }
      // 广播面在 config.dispose() 之前收：它订阅着 coreEvents 与 config 的启动运行时，
      // 晚一步就是在已释放的 config 上取模型目录与工作区快照。
      //
      // 日本語
      // ブロードキャスト面は config.dispose() より前に片付ける: coreEvents と config の起動時ランタイムを購読しているので、
      // 1 歩遅れると解放済みの config からモデル一覧やワークスペースのスナップショットを取ることになる。
      await cleanup(() => this.broadcast?.dispose());
      this.broadcast = undefined;
      // 展示订阅随会话资源退休，先取消待发预览再释放 Config。
      // 表示用の購読はセッションリソースと一緒に引退させる。Config を解放する前に、未送信のプレビューを先に取り消す。
      await cleanup(() => this.unsubscribeToolProgress?.());
      await cleanup(() => this.unsubscribeCodeModeTools?.());
      this.unsubscribeCodeModeTools = undefined;
      this.unsubscribeToolProgress = undefined;
      // SessionEnd 已在 closeChannel 的收尾窗口里跑过，这里只退订 hook 帧。
      // SessionEnd は closeChannel の後片付けウィンドウで実行済みなので、ここではフックのフレーム購読を解除するだけ。
      await cleanup(() => this.unsubscribeHookEvents?.());
      this.unsubscribeHookEvents = undefined;
      await cleanup(() => this.unsubscribeMcpServerUpdates?.());
      this.unsubscribeMcpServerUpdates = undefined;
      // 执行内核要在 config.dispose() 之前退：它 dispose 时会关掉 hook 系统，又必须在
      // config 释放之前摘掉自己挂在**进程级** coreEvents 上的订阅与 fork context accessors。
      //
      // 日本語
      // 実行カーネル（runner）は config.dispose() より前に退く: runner の dispose はフックシステムを閉じるうえ、config 解放前に
      // 自分が「プロセス全体」の coreEvents に付けた購読と fork context アクセサを外す必要がある。
      await cleanup(() => this.runner?.dispose());
      this.runner = null;
      this.runnerPromise = null;
      await cleanup(() => this.transcriptWriter?.close());
      this.transcriptWriter = undefined;
      await cleanup(() => this.config?.dispose());
      await cleanup(() => this.commands.clear());
      sessionLogger.clearSessionProject(this.sessionId);
      if (errors.length === 1) throw errors[0];
      if (errors.length) {
        throw new AggregateError(
          errors,
          `Thread session ${this.sessionId} cleanup failed`,
        );
      }
      runLogger.log('[thread-session] retired', { sessionId: this.sessionId });
    });
    return this.retirePromise;
  }

  private logCloseFailure(stage: string, error: unknown): void {
    runLogger.warn('[thread-session] channel close stage failed', {
      sessionId: this.sessionId,
      stage,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  /** 直接调用方的兼容入口：关信道 → 等 flush → 退休（承接方分别调度这两步）。 （直接呼び出す側向けの互換入口: 通信路を閉じる → flush を待つ → 引退。受け取り側（ThreadManager）はこの 2 段階を別々にスケジュールする） */
  close(): Promise<void> {
    this.closeCompatPromise ??= (async () => {
      const errors: unknown[] = [];
      let transcriptFlushed: Promise<void> = Promise.resolve();
      try {
        ({ transcriptFlushed } = await this.closeChannel());
      } catch (error) {
        errors.push(error);
      }
      await transcriptFlushed.catch(() => undefined);
      try {
        await this.retire();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) {
        throw new AggregateError(
          errors,
          `Thread session ${this.sessionId} cleanup failed`,
        );
      }
    })();
    return this.closeCompatPromise;
  }

  // ===========================================================================
  // 入站
  // 受信（inbound）側の処理
  // ===========================================================================

  // ===========================================================================
  // 派发泵
  // 派遣ポンプ（dispatch pump）
  // ===========================================================================

  // ===========================================================================
  // turn
  // ===========================================================================
  // ターン

  /**
   * 在空闲会话上内联跑一轮：`set_goal` 的 kickoff 借用。转发给命令管理器——turn 记账
   * 只在它的 `runTurnGuarded` 里发生，所以 handler 不需要、也不允许自己置 turnRunning。
   *
   * 日本語
   * 待機中のセッションでインラインに 1 ターン実行する: set_goal の kickoff が利用する。処理はコマンド管理器に転送する。
   * ターンの記帳はコマンド管理器の runTurnGuarded の中でしか起きないので、handler が自分で turnRunning を立てる必要はなく、許されてもいない。
   */
  async runInlineTurn(msg: InboundUserMessage): Promise<void> {
    await this.commands.runExclusive(msg);
  }

  /**
   * goal 的 idle 续跑。
   *
   * 空闲且无排队命令时立即起 kickoff；result 已出、turn 仍在收尾的窗口里只登记
   * pending，由 `onTurnSettled` 在真正空闲后补启动一次。普通运行中的 turn 不登记
   * pending：goal 续跑由该轮的 stop hook 负责，重复 kickoff 会跑两轮。
   *
   * 日本語
   * goal の待機時の継続実行。
   *
   * 待機中かつキューにコマンドがなければ、すぐに kickoff を開始する。result は出たがターンの後片付け中というウィンドウでは
   * pending として登録だけしておき、onTurnSettled で本当に空いた後に 1 回だけ補って開始する。通常実行中のターンでは
   * pending を登録しない: goal の継続はそのターンの stop フックが担当するので、重ねて kickoff すると 2 ターン走ってしまう。
   * 【補足】判定の順序: 終了済み → goal が Active でない → 後片付け中（pending 登録）→ 実行中（何もしない）
   * → キューあり（pending 登録）→ それ以外は即 kickoff。
   */
  continueGoalIfIdle(): void {
    if (this.terminated) {
      this.pendingGoalKickoff = false;
      return;
    }
    const config = this.config;
    if (!config) return;
    const goal = config.getGoalManager().getGoal();
    if (goal?.status !== GoalStatus.Active) {
      this.pendingGoalKickoff = false;
      return;
    }
    if (this.commands.isTurnFinishing()) {
      this.pendingGoalKickoff = true;
      return;
    }
    if (this.commands.isTurnRunning()) {
      return;
    }
    if (this.commands.queuedUuids().length > 0) {
      // 让已排队的用户消息先跑；它们收尾时会再次触发 flush。
      // 既にキューにあるユーザーメッセージを先に実行させる。それらが終わるときに再び flush がトリガーされる。
      this.pendingGoalKickoff = true;
      return;
    }
    this.pendingGoalKickoff = false;
    this.startGoalKickoff(goal);
  }

  private flushPendingGoalKickoff(): void {
    if (!this.pendingGoalKickoff) return;
    // 离开 onTurnSettled 的同步栈再起新 turn，避免在 runTurnGuarded 的 finally 里重入。
    // onTurnSettled の同期的なコールスタックを抜けてから新しいターンを始める。runTurnGuarded の finally の中での再入を避けるため。
    // 【補足】queueMicrotask は現在の同期処理が終わった直後に実行されるコールバックを登録する（Node.js のイベントループの仕組み）。
    queueMicrotask(() => this.continueGoalIfIdle());
  }

  // 【補足】goal 用の合成ユーザーメッセージ（isSynthetic / isMeta = true）を作り、インラインのターンとして実行する。
  // renderGoalKickoffPrompt() が目標をモデル向けの指示文に変換する。void + catch で「待たずに実行し、失敗はログだけ残す」。
  private startGoalKickoff(goal: Goal): void {
    const kickoff: InboundUserMessage = {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'text', text: renderGoalKickoffPrompt(goal) }],
      },
      parent_tool_use_id: null,
      isSynthetic: true,
      commandMode: 'prompt',
      isMeta: true,
      ...(goal.customContext !== undefined
        ? { custom_context: snapshotCustomContext(goal.customContext) }
        : {}),
    };
    void this.runInlineTurn(kickoff).catch((err) => {
      runLogger.error('[thread-session] goal kickoff turn failed', {
        sessionId: this.sessionId,
        goalId: goal.id,
        error: err,
      });
    });
  }

  // 【補足】SessionCommandManager から呼ばれる（コンストラクタで渡した runTurn コールバック）。処理の流れ:
  // 1. runner を用意し、SessionStart フックと非対話の準備待ち、権限モードの制限チェックを行う。
  // 2. system/init フレームを送り、コマンドの started を報告する。
  // 3. 手動 /compact ならモデルを呼ばずに圧縮コマンドとして処理して終わる。
  // 4. それ以外は runner.submitMessage() でモデルに送り、for await でストリームのメッセージを 1 つずつホストへ転送する。
  /** 跑一轮对话；返回命令生命周期的终态。 （1 ターンの対話を実行する。戻り値はコマンドのライフサイクルの終了状態（completed / cancelled）） */
  private async runTurn(
    msg: InboundUserMessage,
    controller: AbortController,
    commandUuid?: string,
    backgroundWakeBusinessId?: string,
    continuationId?: string,
  ): Promise<'completed' | 'cancelled'> {
    const runner = await this.getQueryRunner();
// SessionStart 必须先于 init 帧，且 runner 已建好，hook 输出才有队列可塞。
// SessionStart は init フレームより先、かつ runner が作られた後でなければならない。そうでないとフックの出力を入れるキューがない。
    await this.hooks.ensureStart();
// SessionStart 后、init 帧前等一次非交互就绪门禁；best-effort 且有上界。
// SessionStart の後、init フレームの前に、非対話リクエストの準備ゲートを 1 回待つ。ベストエフォートで、待ち時間には上限がある。
    await waitForNonInteractiveRequestReady(this.requireConfig(), {
      signal: this.sessionAbort.signal,
    });
    const config = this.requireConfig();
    await config.getProcessPermissionManager()?.getManagedPolicy().whenReady?.();
    const restriction = config.getPermissionModeRestriction(
      config.getPermissionMode(),
    );
    if (restriction) throw new PermissionModeUnavailableError(restriction);
// 每轮提交前重发 system/init，携带本轮真实的 tools/model/permissionMode 快照。
// 各ターンの送信前に system/init を送り直し、このターンの実際の tools/model/permissionMode のスナップショットを載せる。
    await this.emitInitMessage();
// controller 由命令管理器创建并传入；装好控制器后、模型调用前上报 started。
// 命令不能在 prestart 回执消失之后才装上控制器。
//
// 日本語
// controller はコマンド管理器が作って渡してくる。コントローラを取り付けた後、モデル呼び出しの前に started を報告する。
// prestart の応答が消えた後になってからコマンドにコントローラが付く、という順序になってはいけない。
    this.commands.reportStarted(commandUuid ?? msg.uuid);
    const promptId = randomUUID();
    const userMessageUuid = msg.uuid ?? randomUUID();

    // 结构化输入必须保持结构化，媒体字段已在网络入口归一。
    // 構造化された入力は構造化されたまま渡す。メディア系のフィールドはネットワークの入口で正規化済み。
    const submitPrompt = msg.message.content;

    const requestSetId = normalizeRequestSetId(msg.request_set_id);
    const customContext = snapshotCustomContext(msg.custom_context);
    let lifecycleState: 'completed' | 'cancelled' = 'completed';

// 手动 `/compact` 在模型调用前拦截，帧序由 sessionCompactCommand 保证；
// 终态仍由命令管理器按 commandUuid 上报。
//
// 日本語
// 手動 /compact はモデル呼び出しの前に横取りする。フレームの順序は sessionCompactCommand が保証し、
// 終了状態は引き続きコマンド管理器が commandUuid ごとに報告する。
// 【補足】promptIdContext.run() / customContextContext.run() は AsyncLocalStorage 相当の仕組みで、
// この非同期処理の中から呼ばれる下位の関数でも promptId などを引数なしで参照できるようにする（Java の ThreadLocal に近い）。
    if (msg.client_composed !== true && !msg.selected_skills?.length) {
      const compactInvocation = parseCompactInvocation(
        extractTrailingTextBlock(submitPrompt),
      );
      if (compactInvocation) {
        await customContextContext.run(customContext, () =>
          promptIdContext.run(promptId, async () => {
            const frames = runSessionCompactCommand(
              compactInvocation.customInstructions,
              {
                sessionId: this.sessionId,
                compactor: runner,
                ...(customContext !== undefined ? { customContext } : {}),
              },
            );
            for await (const message of frames) {
              if (isCancelledTurnResult(message)) lifecycleState = 'cancelled';
              if (!this.commands.shouldForwardEngineMessage(message)) continue;
              this.host.events.emit({ kind: 'threadMessage', message });
            }
          }),
        );
        if (controller.signal.aborted) lifecycleState = 'cancelled';
        return lifecycleState;
      }
    }

// 用户消息回放 echo：uuid 是宿主做 checkpoint/rewind 归属的唯一线索。
// 会话只发事实，是否出 wire 帧由宿主按 --replay-user-messages 决定。
//
// 日本語
// ユーザーメッセージの再送（echo）: uuid はホストがチェックポイント/rewind の帰属を判断する唯一の手掛かり。
// セッションは事実を発行するだけで、wire フレームを出すかどうかはホストが --replay-user-messages に基づいて決める。
    this.host.events.emit({
      kind: 'messageReplay',
      message: msg,
      commandUuid: userMessageUuid,
    });

    await customContextContext.run(customContext, () =>
      promptIdContext.run(promptId, async () => {
        // 首 token 的起点是 submitMessage 而不是 user 帧入队：入队到 submit 之间还有
        // slash 拦截、回放帧、engine 装配，那些属于「我们的装配耗时」，单独成阶段记；
        // 这里量的是「请求交给引擎后多久见到第一个模型输出帧」，即接入方
        // session → thinking_start 里属于推理与服务端的那一段。
        //
        // 日本語
        // 最初のトークンまでの計測の起点は、user フレームのキュー投入ではなく submitMessage。キュー投入から submit までの間には
        // スラッシュコマンドの横取り、再送フレーム、エンジンの組み立てがあり、それらは「こちら側の組み立て時間」なので別フェーズとして記録する。
        // ここで測るのは「リクエストをエンジンに渡してから最初のモデル出力フレームが見えるまで」、つまり接続側から見た
        // session → thinking_start のうち推論とサーバー側に属する区間。
        const turnSubmitAt = Date.now();
        let firstTokenLogged = false;
        const source = runner.submitMessage(submitPrompt, {
          backgroundWakeBusinessId,
          continuationId,
          signal: controller.signal,
          promptId,
          userMessage: {
            uuid: userMessageUuid,
            ...(requestSetId ? { requestSetId } : {}),
          },
// fork 会话每轮带 sourceSessionId（调用级元数据，随请求进入计费/归因）；
// 与 resumeRunnerHistory 使用的源 id 是两份独立数据。
//
// 日本語
// fork セッションは毎ターン sourceSessionId を付ける（呼び出し単位のメタデータで、課金や帰属の判定に使われる）。
// resumeRunnerHistory が使う元 id とは別々のデータ。
          ...(this.params.forked && this.resumeSnapshot?.sourceSessionId
            ? { sourceSessionId: this.resumeSnapshot.sourceSessionId }
            : {}),
          ...(customContext !== undefined ? { customContext } : {}),
// artifact 快照的唯一观察点；缺了它本轮产出不会进入 artifacts_update。
// artifact スナップショットの唯一の観測点。これがないとこのターンの成果物が artifacts_update に入らない。
          onRawQueryEvent: (event) => this.broadcast?.observeQueryEvent(event),
          promptSuggestions: this.promptSuggestionsEnabled,
          shouldQuery: msg.shouldQuery,
          // 用户随本轮输入选中的 Skill。
          // ユーザーがこのターンの入力と一緒に選んだ Skill。
          selectedSkills: msg.selected_skills,
          ...(msg.client_composed === true ? { skipSlashCommands: true } : {}),
          commandMode: msg.isSynthetic ? msg.commandMode : undefined,
          isSynthetic: msg.isSynthetic,
          isMeta: msg.isSynthetic ? msg.isMeta : undefined,
          origin: msg.isSynthetic ? msg.origin : undefined,
          stopHookActive: msg.stopHookActive,
          // 宿主盖的 extra 元数据原样下传；合成轮不带，避免记成宿主提交。
          // ホストが付けた extra メタデータはそのまま下流へ渡す。合成ターンには付けない（ホストの送信として記録されないように）。
          extra: msg.isSynthetic ? undefined : msg.extra,
          // 与 extra 同理：宿主附加的推理头只随真实输入进入引擎，合成轮不带。
          // extra と同じ理由: ホストが付けた推論用ヘッダーは実際の入力にだけ付けてエンジンへ渡し、合成ターンには付けない。
          extraHeaders: msg.isSynthetic ? undefined : msg.extra_headers,
        });
        for await (const message of source) {
          if (isCancelledTurnResult(message)) {
            lifecycleState = 'cancelled';
          }
          // 压缩可能在 done/failed 之前就被中止，或走 NOOP 分支不发终态；
          // 结果帧是每轮必然出现的边界，用它兜底清掉残留的 compacting。
          //
          // 日本語
          // 圧縮は done/failed の前に中断されたり、NOOP 分岐で終了状態を出さなかったりする。
          // result フレームは毎ターン必ず現れる境界なので、それを使って残った compacting 状態を確実に消す。
          if (message.type === 'result') {
            this.compressionStatusBridge?.clear();
          }
          // 引擎自己产出的 command_lifecycle 也要过同一道终态去重，否则宿主会收到两个终态。
          // エンジン自身が出した command_lifecycle も同じ終了状態の重複排除を通す。そうしないとホストに終了状態が 2 回届く。
          if (!this.commands.shouldForwardEngineMessage(message)) continue;
          // 首 token：第一个模型输出帧（流式增量或整条 assistant）。只记一次；
          // thinking 与正文不区分——接入方的 thinking_start 就是「模型开始输出」。
          //
          // 日本語
          // 最初のトークン: 最初のモデル出力フレーム（ストリームの増分、または assistant メッセージ全体）。1 回だけ記録する。
          // thinking と本文は区別しない。接続側の thinking_start がそのまま「モデルが出力を始めた」を意味するため。
          if (
            !firstTokenLogged &&
            (message.type === 'stream_event' || message.type === 'assistant')
          ) {
            firstTokenLogged = true;
            markStartupMilestone('first_stream_event', this.sessionId);
            this.phaseLog.recordExternal(
              '首 token',
              '自本轮 submitMessage 到第一个模型输出帧（思考或正文）',
              Date.now() - turnSubmitAt,
            );
            this.phaseLog.summary('首 token 到达');
          }
          if (
            getStartupMilestone('first_text', this.sessionId) === undefined &&
            isFirstTextMessage(message)
          ) {
            markStartupMilestone('first_text', this.sessionId);
          }
          if (
            message.type === 'assistant' &&
            message.message.stop_reason === 'end_turn'
          ) {
            await this.broadcast?.waitForArtifacts();
          }
          // 原样交出引擎产出：错误 result 归一化与「结构化 user 帧要不要可见」都是 wire
          // 侧的呈现决定（normalizeSdkErrorResult / shouldEmitStructuredUserMessage），
          // 由宿主编解码器做，会话不参与。
          //
          // 日本語
          // エンジンの出力をそのまま渡す: エラー result の正規化や「構造化された user フレームを見せるか」は wire 側の見せ方の判断
          // （normalizeSdkErrorResult / shouldEmitStructuredUserMessage）で、ホストのエンコーダー/デコーダーが行い、セッションは関与しない。
          this.host.events.emit({ kind: 'threadMessage', message });
        }
      }),
    );
    return lifecycleState;
  }

  // 【補足】実行中のターンを中断する。SessionStart フックの実行待ちも取り消してから、コマンド管理器に中断を依頼する。
  interruptTurn(): void {
    this.hooks.cancelStart();
    this.commands.interruptTurn();
  }

  /**
   * 进入 / 恢复工作树。必须在执行内核装配完成后调用：worktree 状态要写进 transcript，
   * 而 writer 随内核懒建。宿主负责把请求解析成产品数据（create / restore-inherited），
   * 并保证请求属于本会话的项目根。
   *
   * 日本語
   * ワークツリー（git worktree）に入る / 復元する。実行カーネルの組み立て完了後に呼ぶ必要がある: worktree の状態は transcript に
   * 書き込む必要があり、その writer はカーネルと一緒に遅延生成されるため。リクエストをプロダクトデータ（create / restore-inherited）に
   * 解析すること、そしてリクエストがこのセッションのプロジェクトルートに属することを保証するのはホストの責任。
   */
  async applyWorktreeStartupRequest(
    request: WorktreeStartupRequest,
  ): Promise<void> {
    await this.getQueryRunner();
    const transcriptWriter = this.transcriptWriter;
    if (!transcriptWriter) {
      throw new Error(
        `Thread session ${this.sessionId} has no transcript writer`,
      );
    }
    await applyWorktreeStartupRequestCore(this.requireConfig(), request, {
      record: (...args) => transcriptWriter.recordWorktreeState(...args),
    });
  }

  /** Persist the acknowledged session even before its first prompt. */
  // 最初のプロンプトを受ける前でも、確認済みのセッションを永続化する。
  async persistSessionCheckpoint(): Promise<void> {
    const runner = await this.getQueryRunner();
    await this.transcriptWriter?.recordActiveLeaf(
      runner.getMessages().at(-1)?.uuid ?? null,
      { explicit: true, durable: true },
    );
  }

  getTranscriptPath(): string | undefined {
    return this.transcriptWriter?.getSessionFilePath();
  }

  // 【補足】runner（SessionQueryRunner）を取得する。初回呼び出しで buildQueryRunner() を起動し、その Promise を runnerPromise に保持する
  // （同時呼び出しでも 1 個しか作らない）。失敗時の扱い:
  // - resume 読み取り/引き継ぎの失敗 → openingFailure に記録し、セッションを終了させる（再試行不可）。
  // - それ以外の通常の組み立て失敗 → runnerPromise を null に戻し、次回の呼び出しで再試行できるようにする。
  getQueryRunner(): Promise<SessionQueryRunner> {
    if (this.openingFailure) return Promise.reject(this.openingFailure);
    // 退休排干可继续借用已存在的 runner，但关信道后不能新建一个。
    // retire 中の排出処理は既存の runner を借り続けてよいが、通信路を閉じた後に新しく作ってはいけない。
    if (this.runner) return Promise.resolve(this.runner);
    if (this.terminated)
      return Promise.reject(
        new Error(`Thread session ${this.sessionId} is closed`),
      );
    if (!this.runnerPromise) {
      this.runnerPromise = this.buildQueryRunner().catch((error) => {
        // 只有恢复读取/接管失败（或恢复状态已被消费后失败）才终结会话；
        // 候选仍在的普通装配错误按基线语义重试。
        //
        // 日本語
        // resume の読み取り/引き継ぎに失敗した場合（または resume 状態を消費した後に失敗した場合）だけセッションを終わらせる。
        // 候補がまだ残っている通常の組み立てエラーは、従来どおり再試行する。
        if (
          isResumeReadError(error) ||
          (this.params.resumeTranscriptPath !== undefined &&
            !this.params.forked &&
            this.resumeCandidate === undefined)
        ) {
          const failure =
            error instanceof Error ? error : new Error(String(error));
          this.openingFailure = failure;
          this.terminate({ kind: 'runtime_error', error: failure });
          // 不等待当前 turn 的收尾，避免 cancelAndDrain 等待自身；只关闭本会话。
          // 現在のターンの後片付けは待たない（cancelAndDrain が自分自身を待つことを避けるため）。このセッションだけを閉じる。
          void this.close().catch((cleanupError: unknown) =>
            this.logCloseFailure('resume failure', cleanupError),
          );
        } else {
          this.runnerPromise = null;
        }
        throw error;
      });
    }
    return this.runnerPromise;
  }

  /**
   * 打开完成即归还进程级读取名额；不随空闲时长占住全进程唯一的恢复租约。
   * 候选已按有效压缩边界投影，默认不以固定大小拒绝历史。接管前由
   * ensureResumeAttempt 重建租约。
   * 幂等；Manager 在 open 成功后也调用一次（外层 run 收尾后再释放）。
   *
   * 日本語
   * open が完了したらプロセス全体の読み取り枠を返す。待機時間の長さに応じて、プロセスに 1 つしかない resume のリースを占有し続けない。
   * 候補は有効な圧縮境界で投影済みなので、デフォルトでは固定サイズを理由に履歴を拒否しない。
   * 引き継ぎ前に ensureResumeAttempt がリースを作り直す。
   * 冪等。Manager も open 成功後に 1 回呼ぶ（外側の run が終わってから解放するため）。
   */
  releaseResumeLease(): void {
    const attempt = this.resumeAttempt;
    if (!attempt) return;
    this.releasedResumeAttempt = attempt;
    this.resumeAttempt = undefined;
    attempt.finish();
  }

  /**
   * 懒建 runner 前为同一候选申请新 attempt：快照/种子校验与可能的整读都计入
   * 本次装配的预算和时限。候选只能来自本会话 open 时释放的那次读取。
   * fork 若有已读取的候选（如 headless 在 open 期间读取 fork 副本）同样需要重建；
   * 只有走 resumeData、没有候选的 fork 才跳过。
   *
   * 日本語
   * runner を遅延生成する前に、同じ候補に対して新しい attempt を申請する: スナップショット/種の検証や、場合によっては全体の読み直しも
   * 今回の組み立ての予算と時限に含める。候補は、このセッションが open 時に解放した読み取りから来たものでなければならない。
   * fork でも読み込み済みの候補がある場合（例: headless が open 中に fork のコピーを読んだ場合）は同様に作り直す必要がある。
   * resumeData 経由で候補のない fork だけがスキップされる。
   */
  private async ensureResumeAttempt(): Promise<void> {
    if (this.resumeAttempt) return;
    const candidate = this.resumeCandidate;
    if (!candidate) return;
    if (candidate.attempt !== this.releasedResumeAttempt) {
      throw new ResumeReadError('unsafe');
    }
    const attempt = await beginResumeRead({
      signal: AbortSignal.any([
        this.resumeAbort.signal,
        this.sessionAbort.signal,
      ]),
    });
    this.resumeAttempt = attempt;
    this.releasedResumeAttempt = undefined;
    this.resumeCandidate = { ...candidate, attempt };
    if (this.resumeReadState) {
      this.resumeReadState = { ...this.resumeReadState, attempt };
    }
    if (this.resumeSnapshot) {
      this.resumeSnapshot.transcriptReadState = this.resumeReadState;
    }
  }

  /** 幂等结束；普通 candidate 的重复 Writer 种子不随会话长期驻留。 （冪等な終了処理。通常 candidate の重複した Writer の種がセッションと一緒に長く残らないようにする） */
  private finishResumeRead(): void {
    this.resumeAttempt?.finish();
    this.resumeAttempt = undefined;
    this.releasedResumeAttempt = undefined;
    this.resumeCandidate = undefined;
    this.resumeReadState = undefined;
    this.pendingForkResumeData = undefined;
    this.forkTranscriptEntries = undefined;
    if (this.resumeSnapshot)
      this.resumeSnapshot.transcriptReadState = undefined;
  }

  /**
   * 把暂存的 runner 面声明写进执行内核；runner 未建时 no-op（等 buildQueryRunner 回放）。
   * 应用顺序与 applyInitializeDeclarations 一致：提示词来源 → memory 提示词 →
   * includePartialMessages → modelRequestPatches。
   *
   * 日本語
   * 一時保管していた runner 向けの宣言を実行カーネルに書き込む。runner が未作成なら何もしない（buildQueryRunner での再生を待つ）。
   * 適用順序は applyInitializeDeclarations と同じ: プロンプトの出所 → memory のプロンプト → includePartialMessages → modelRequestPatches。
   */
  private applyRunnerDeclarationsToRunner(): void {
    const runner = this.runner;
    if (!runner) return;
    const pending = this.pendingRunnerDeclarations;
    if (pending.promptSources) {
      runner.updateSystemPromptSources(pending.promptSources);
    }
    if (pending.sdkMemoryPrompt) {
      runner.updateSdkMemoryPrompt(pending.sdkMemoryPrompt);
    }
    if (pending.includePartialMessages !== undefined) {
      runner.setIncludePartialMessages(pending.includePartialMessages);
    }
    if (pending.modelRequestPatches !== undefined) {
      runner.setModelRequestPatches(pending.modelRequestPatches);
    }
  }

  /**
   * 读 resume / fork 的恢复事实。
   *
   * plain resume 从 transcript 的 index metadata 取模型、推理档位与历史工作目录；
   * fork 的同一批事实由宿主翻译好（ThreadResumeData）直接给。两条链路落到同一个
   * `resumeSnapshot` 上，恢复模型与目录才不会只在其中一条链路上生效。
   *
   * 日本語
   * resume / fork で復元する事実を読む。
   *
   * 通常の resume は transcript の index metadata からモデル、推論レベル、過去の作業ディレクトリを取得する。
   * fork の場合は同じ事実をホストが翻訳済み（ThreadResumeData）で直接渡してくる。2 つの経路を同じ resumeSnapshot に集約することで、
   * モデルやディレクトリの復元が片方の経路でしか効かない、という事態を防ぐ。
   * 【補足】通常 resume の経路では attempt.check() と resumeAbort を何度も確認し、取り消しやタイムアウトを検出したら
   * ResumeReadError を投げる。候補（candidate）の sessionId / attempt / ファイルパスが一致しなければ 'unsafe' として拒否する。
   * ...(x === undefined ? {} : { x }) は「値があるときだけプロパティを付ける」ための TypeScript でよく使う書き方。
   */
  private async loadResumeMetadata(config: Config): Promise<void> {
    if (this.openingFailure) throw this.openingFailure;
    if (this.resumeMetadataLoaded) return;
    const forkData = this.pendingForkResumeData;
    if (forkData && this.params.forked) {
      this.resumeSnapshot = {
        sessionId: this.sessionId,
        messages: [...forkData.messages],
        fileHistorySnapshots: [...forkData.fileHistorySnapshots],
        sourceSessionId: forkData.sourceSessionId,
        ...(forkData.model === undefined ? {} : { model: forkData.model }),
        ...(forkData.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: forkData.reasoningEffort }),
        ...(forkData.contextWindow === undefined
          ? {}
          : { contextWindow: forkData.contextWindow }),
        ...(forkData.generation === undefined
          ? {}
          : { generation: forkData.generation }),
        ...(forkData.directories === undefined
          ? {}
          : { directories: [...forkData.directories] }),
        ...(forkData.worktreeSession === undefined
          ? {}
          : { worktreeSession: forkData.worktreeSession }),
      };
      this.resumeReadState = forkData.resumeState;
      this.cacheResumeArtifactStates(config, forkData.resumeState);
      this.pendingForkResumeData = undefined;
      this.resumeMetadataLoaded = true;
      return;
    }
    const resumeTranscriptPath = this.params.resumeTranscriptPath;
    if (resumeTranscriptPath === undefined) {
      if (this.resumeCandidate) throw new ResumeReadError('unsafe');
      this.resumeMetadataLoaded = true;
      return;
    }
    try {
      this.resumeAttempt ??= await beginResumeRead({
        signal: AbortSignal.any([
          this.resumeAbort.signal,
          this.sessionAbort.signal,
        ]),
      });
      const attempt = this.resumeAttempt;
      attempt.check();
      if (this.resumeAbort.signal.aborted)
        throw new ResumeReadError('cancelled');
      let candidate = this.resumeCandidate;
      if (
        candidate &&
        (this.params.forked ||
          candidate.sessionId !== this.sessionId ||
          candidate.attempt !== attempt ||
          path.resolve(candidate.filePath) !==
            path.resolve(resumeTranscriptPath))
      )
        throw new ResumeReadError('unsafe');
      candidate ??=
        (await config
          .getTranscriptStore()
          .repository()
          .readForResume(resumeTranscriptPath, {
            sessionId: this.sessionId,
            attempt,
            consistency: 'flush-pending',
            ...(this.params.forked
              ? {}
              : {
                  resumeSessionAt: this.params.cliArgs.resumeSessionAt,
                  resumeDropsTurn: this.params.cliArgs.resumeDropsTurn,
                }),
          })) ?? undefined;
      attempt.check();
      if (this.resumeAbort.signal.aborted)
        throw new ResumeReadError('cancelled');
      if (!candidate) throw new ResumeReadError('snapshot');
      const runtime = candidate.metadata.runtimeConfigs.get(this.sessionId);
      const model =
        runtime?.model ??
        extractLastAssistantModelFromTranscript(candidate.messages);
      const directories = candidate.metadata.workspaceDirectories.get(
        this.sessionId,
      );
      const worktreeSession = candidate.metadata.worktreeSessions.get(
        this.sessionId,
      );
      const customTitle = candidate.metadata.customTitles.get(this.sessionId);
      this.resumeCandidate = candidate;
      this.resumeReadState = createBoundedResumeReadState(candidate);
      this.resumeSnapshot = {
        sessionId: this.sessionId,
        sessionPath: candidate.filePath,
        transcriptReadState: this.resumeReadState,
        messages: [...candidate.messages],
        fileHistorySnapshots: [...candidate.fileHistorySnapshots],
        sourceSessionId: candidate.sessionId,
        ...(model === undefined ? {} : { model }),
        ...(runtime?.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: runtime.reasoningEffort }),
        ...(runtime?.contextWindow === undefined
          ? {}
          : { contextWindow: runtime.contextWindow }),
        ...(runtime?.generation === undefined
          ? {}
          : { generation: runtime.generation }),
        ...(directories === undefined ? {} : { directories: [...directories] }),
        ...(worktreeSession === undefined ? {} : { worktreeSession }),
        ...(candidate.originalCwd === undefined
          ? {}
          : { originalCwd: candidate.originalCwd }),
        ...(customTitle === undefined ? {} : { customTitle }),
      };
      this.cacheResumeArtifactStates(config, this.resumeReadState);
      this.resumeMetadataLoaded = true;
    } catch (error) {
      this.openingFailure =
        error instanceof Error ? error : new Error(String(error));
      this.finishResumeRead();
      throw error;
    }
  }

  /** Cache accepted transcript state together with legacy sidecar and runtime worktree roots. */
  // 確定したトランスクリプトの状態を、旧形式のサイドカーや実行時のワークツリーのルートとともにキャッシュする。
  private cacheResumeArtifactStates(
    config: Config,
    state: TranscriptResumeReadState,
  ): void {
    if (!this.resumeSnapshot) return;
    const worktree = config.getWorktreeSettings();
    config.setSessionArtifactWorktreeStates(
      getResumeArtifactWorktreeStates(
        {
          ...this.resumeSnapshot,
          sessionId: state.sessionId,
          sessionPath: state.filePath,
          transcriptReadState: state,
        },
        [
          worktree
            ? toTranscriptWorktreeSession(worktree, this.sessionId)
            : undefined,
        ],
      ),
    );
  }

/**
 * 恢复运行配置（模型、推理档位、上下文窗、generation）；CLI 显式值优先。
 *
 * 日本語
 * 実行設定（モデル、推論レベル、コンテキストウィンドウ、generation）を復元する。CLI で明示された値が優先される。
 */
  private async applyResumeRuntimeConfig(config: Config): Promise<void> {
    const snapshot = this.resumeSnapshot;
    if (!snapshot || this.hasInitializeRuntimeOverride) return;
    const restored = await restoreRuntimeConfigFromResumeData(config, snapshot);
    runLogger.log('[thread-session] resume runtime config restored', {
      sessionId: this.sessionId,
      model: restored.model,
      reasoningEffort: restored.reasoningEffort,
      contextWindow: restored.contextWindow,
      generation:
        restored.generation === null
          ? 'cleared'
          : restored.generation === undefined
            ? undefined
            : 'configured',
    });
  }

/**
 * 恢复历史工作目录：同时进 WorkspaceContext 与权限目录；失败只告警。
 *
 * 日本語
 * 過去の作業ディレクトリを復元する: WorkspaceContext と権限ディレクトリの両方に追加する。失敗しても警告のみ。
 */
  private applyResumeWorkspaceDirectories(config: Config): void {
    const directories = (this.resumeSnapshot?.directories ?? []).filter(
      (directory) =>
        typeof directory === 'string' && directory.trim().length > 0,
    );
    if (directories.length === 0) return;
    try {
      const result = contextHandlers.addWorkspaceDirectories(
        config,
        directories,
      );
      if (result.added.length > 0) config.refreshRuntimeWorkspaceServices();
      runLogger.log('[thread-session] resume workspace directories restored', {
        sessionId: this.sessionId,
        added: result.added,
        failed: result.failed.length,
      });
    } catch (error) {
      runLogger.warn(
        '[thread-session] failed to restore workspace directories',
        { sessionId: this.sessionId, error },
      );
    }
  }

/**
 * 装配会话执行内核：transcript writer、FileHistory、模型路由、hook 协调器与
 * 生命周期观察者，交给 SessionQueryRunner 驱动 core `query()`。
 *
 * 日本語
 * セッションの実行カーネルを組み立てる: transcript writer、FileHistory、モデルのルーティング、フック調整器（hook coordinator）、
 * ライフサイクルの観測者を用意し、core の query() を駆動する SessionQueryRunner に渡す。
 */
  private async buildQueryRunner(): Promise<SessionQueryRunner> {
    try {
      await this.ensureResumeAttempt();
      await this.loadResumeMetadata(this.requireConfig());
      const attempt = this.resumeAttempt;
      const assemble = () => this.assembleQueryRunner();
      const runner = attempt ? await attempt.run(assemble) : await assemble();
      // 运行态与 Writer 已接受同一快照，先释放临时名额，再写本次运行配置。
      // 実行状態と Writer が同じスナップショットを受け入れたので、まず一時的な読み取り枠を解放し、それから今回の実行設定を書き込む。
      this.finishResumeRead();
      if (this.transcriptWriter) {
        await recordTranscriptRuntimeConfig(
          this.requireConfig(),
          this.transcriptWriter,
          'headless_writer_created',
        );
      }
      return runner;
    } catch (error) {
      // 恢复读取/接管错误是终态；候选仍在说明只是普通装配失败（目录、模型等），
      // 保留恢复状态允许同打开周期重试，与基线“普通装配失败可重试”一致。
      //
      // 日本語
      // resume の読み取り/引き継ぎエラーは終了状態。候補がまだあるなら単なる通常の組み立て失敗（ディレクトリ、モデルなど）なので、
      // resume 状態を残して同じ open 期間内での再試行を許す（従来の「通常の組み立て失敗は再試行可能」と同じ）。
      if (isResumeReadError(error) || !this.resumeCandidate) {
        this.finishResumeRead();
      } else {
        // Keep the candidate for retry, but never keep process admission while idle.
        // 再試行の候補は保持するが、待機中はプロセスの利用枠を解放する。
        this.releaseResumeLease();
      }
      try {
        this.runner?.dispose();
      } catch (cleanupError) {
        this.logCloseFailure('failed runner', cleanupError);
      }
      this.runner = null;
      await this.transcriptWriter
        ?.close()
        .catch((cleanupError: unknown) =>
          this.logCloseFailure('failed writer', cleanupError),
        );
      this.transcriptWriter = undefined;
      throw error;
    }
  }

  // 【補足】buildQueryRunner() の本体。主な手順:
  // 1. プロンプト組み立て器（SystemPromptAssembler）を Config に設定する。
  // 2. resume の場合は履歴データと、Writer の再読み込み（onRefresh）時に履歴を差し替えるコールバックを用意する。
  // 3. セッション永続化が有効なら transcript writer を取得する（resume 時は既存ファイルを引き継ぐ）。
  // 4. fork でワークツリーを引き継ぐ場合はその状態を復元し、旧形式 transcript を移行する。
  // 5. FileHistoryManager、ツールレジストリ、モデルポリシーのコールバックを用意し、SessionQueryRunner を生成する。
  // 6. 履歴を runner に流し込み（resumeRunnerHistory）、保留中の宣言を再生し、権限確認の通路を取り付ける。
  private async assembleQueryRunner(): Promise<SessionQueryRunner> {
    const config = this.requireConfig();
    const settings = this.requireSettings();
    const cliArgs = this.params.cliArgs;
    const [version, gitBranch] = await Promise.all([
      getVersion(),
      getTranscriptGitBranch(config.getWorkingDir()),
    ]);

    const promptAssembler = new SystemPromptAssembler({
      sessionId: this.sessionId,
    });
    config.setPromptAssembler(promptAssembler);

    const isStreamJson = config.getOutputFormat() === OutputFormat.STREAM_JSON;
    const transcriptStore = config.getTranscriptStore();
    const resumeTranscriptPath = this.params.resumeTranscriptPath;
    let resumeHistory: ResumeHistoryData | null = this.resumeSnapshot
      ? {
          messages: this.resumeSnapshot.messages,
          fileHistorySnapshots: this.resumeSnapshot.fileHistorySnapshots ?? [],
          sourceSessionId:
            this.resumeSnapshot.sourceSessionId ?? this.sessionId,
        }
      : null;
    let resumeReadState: TranscriptResumeReadState | undefined =
      this.resumeReadState;
    const attempt = this.resumeAttempt;
    attempt?.check();
    const binding =
      attempt && this.resumeSnapshot
        ? createSessionResumeWriterBinding(
            this.resumeSnapshot,
            config.getProjectRoot(),
          )
        : undefined;
    if (attempt && !binding) throw new ResumeReadError('unsafe');
    const resumeOption: AcquireSessionWriterOptions['resume'] = resumeReadState
      ? {
          state: resumeReadState,
          onRefresh: async (session, state) => {
            // Core binding 在域外准备并校验项目/工作区（包括 legacy sidecar），不能先发布。
            // Core の binding はこの処理の外側でプロジェクト/ワークスペース（旧形式の sidecar を含む）を準備・検証する。先に公開してはいけない。
            // 【補足】onRefresh は「検証」と「確定（commit）」を分けている。ここでは検証だけ行い、戻り値の関数が呼ばれたときに初めて状態を書き換える。
            let commit: (() => void) | undefined;
            try {
              commit = binding
                ? await binding.onRefresh(session, state)
                : undefined;
            } catch (error) {
              if (isResumeReadError(error)) throw error;
              throw new ResumeReadError('unsafe');
            }
            const refreshed: ResumeHistoryData = {
              messages: session.messages,
              fileHistorySnapshots: session.fileHistorySnapshots,
              sourceSessionId: this.params.forked
                ? (this.resumeSnapshot?.sourceSessionId ?? this.sessionId)
                : session.sessionId,
            };
            attempt?.check();
            return () => {
              commit?.();
              resumeReadState = state;
              this.resumeReadState = state;
              this.cacheResumeArtifactStates(config, state);
              resumeHistory = refreshed;
              if (!binding && this.resumeSnapshot) {
                this.resumeSnapshot.messages = [...refreshed.messages];
                this.resumeSnapshot.fileHistorySnapshots = [
                  ...refreshed.fileHistorySnapshots,
                ];
                this.resumeSnapshot.sourceSessionId = refreshed.sourceSessionId;
              }
            };
          },
        }
      : undefined;
    const transcriptWriter = config.getSessionPersistence()
      ? await transcriptStore.acquireSessionWriter({
          filePath:
            resumeTranscriptPath ??
            getSessionTranscriptPath(config.getProjectRoot(), this.sessionId),
          sessionId: this.sessionId,
          cwd: config.getWorkingDir(),
          entrypoint: HEADLESS_TRANSCRIPT_ENTRYPOINT,
          userType: 'external',
          version,
          gitBranch,
          initialWorkspaceDirectories:
            config.getWorkspaceContext()?.getDirectories?.() ?? [],
          ...(resumeOption ? { resume: resumeOption } : {}),
          ...(attempt ? { coldResume: { attempt } } : {}),
        })
      : undefined;
    this.transcriptWriter = transcriptWriter;
    attempt?.check();
    if (binding && resumeReadState !== resumeOption?.state)
      await this.applyResumeRuntimeConfig(config);
    if (this.terminated) {
      await transcriptWriter?.close();
      throw new Error(`Thread session ${this.sessionId} is closed`);
    }
// fork 接管源 worktree 时，先恢复 worktree 运行态（cwd / sidecar），再做
// legacy transcript 迁移；FileHistory 用恢复后的 cwd 创建。
//
// 日本語
// fork が元のワークツリーを引き継ぐ場合、まずワークツリーの実行状態（cwd / sidecar）を復元し、それから旧形式 transcript の移行を行う。
// FileHistory は復元後の cwd で作成する。
    let acceptLegacyFileHistorySnapshots = !config.getWorktreeSettings();
    if (
      transcriptWriter &&
      this.params.forked &&
      this.resumeSnapshot?.worktreeSession !== undefined
    ) {
      const sourceWorktree = this.resumeSnapshot.worktreeSession;
      const outcome = await applyResumeWorktreeState(
        config,
        sourceWorktree,
        (...args) => transcriptWriter.recordWorktreeState(...args),
      );
      acceptLegacyFileHistorySnapshots =
        outcome.acceptLegacyFileHistorySnapshots;
      if (
        sourceWorktree &&
        !(outcome.status === 'fallback' && outcome.pendingCleanup)
      ) {
        await migrateLegacyWorktreeTranscript({
          sessionId: config.getSessionId(),
          selectedPath:
            this.params.resumeTranscriptPath ??
            transcriptWriter.getSessionFilePath(),
          originalCwd: sourceWorktree.originalCwd,
          relocate: async (originalCwd) => {
            await transcriptWriter.relocate({
              filePath: getSessionTranscriptPath(
                originalCwd,
                config.getSessionId(),
              ),
              cwd:
                outcome.worktreeSession?.worktreeCwd ??
                outcome.worktreeSession?.worktreePath ??
                originalCwd,
              gitBranch: outcome.worktreeSession?.worktreeBranch ?? gitBranch,
              worktreeSession: outcome.worktreeSession,
            });
          },
        });
      }
      if (resumeReadState)
        this.cacheResumeArtifactStates(config, resumeReadState);
      runLogger.log('[worktree.resume] restored fork worktree state', {
        sessionId: this.sessionId,
        status: outcome.status,
        cwd: config.getWorkingDir(),
      });
    }
    if (transcriptWriter) {
      // 先订阅，初始快照由 buildQueryRunner 在释放恢复名额后写入；两次写入之间
      // 发生的 set_model / set_config_option 也能被录制，不会按旧快照恢复成默认值。
      //
      // 日本語
      // 先に購読しておき、初期スナップショットは buildQueryRunner が resume 用の読み取り枠を解放した後に書き込む。2 回の書き込みの間に
      // 起きた set_model / set_config_option も記録されるので、古いスナップショットに基づいてデフォルト値へ戻ってしまうことがない。
      this.runtimeConfigRecorderUnsubscribe?.();
      this.runtimeConfigRecorderUnsubscribe =
        registerTranscriptRuntimeConfigRecorder(
          config,
          () => this.transcriptWriter,
          { sessionId: this.sessionId },
        );
    }
    config.setFileHistoryManager(
      new FileHistoryManager({
        cwd: config.getWorkingDir(),
        sessionId: this.sessionId,
        enabled:
          config.getSessionPersistence() &&
          config.getFileCheckpointingEnabled(),
        acceptLegacySnapshots:
          acceptLegacyFileHistorySnapshots && !config.getWorktreeSettings(),
        recordSnapshot: async (entry) => {
          await transcriptWriter?.recordFileHistorySnapshot(entry);
        },
      }),
    );

    const artifactRuntime = this.broadcast?.artifactRuntime;
    const hostTools =
      this.artifactPresentationEnabled && artifactRuntime
        ? [
            new PresentFilesTool(async (paths) => {
              const observation = await artifactRuntime.present(paths);
              return observation.presented;
            }),
          ]
        : [];
    const hiddenToolName = this.host.requests.hiddenToolName;
    const rootToolRegistry = new RootToolRegistry(
      config,
      () => config.getToolRegistry(),
      hostTools,
      hiddenToolName === undefined
        ? {}
        : { schemaFilter: (tool) => tool.name !== hiddenToolName },
    );
    const toolRegistryFactory: ToolRegistryFactory = {
      create: () => rootToolRegistry,
    };

    // 运行时绑定不在这里注册：`registerSessionRuntimeBinding` 是 Config 上的单槽，
    // SessionQueryRunner 构造时会用它自己那份完整绑定（多出 getTranscriptPath /
    // worktree 同步 / stripThoughts 三项）整体替换掉。早注册一份简版只会被覆盖，
    // 留下「以为生效其实没有」的读代码陷阱，所以直接不写。
    //
    // 日本語
    // 実行時バインディングはここでは登録しない: registerSessionRuntimeBinding は Config 上の単一スロットで、SessionQueryRunner の構築時に
    // runner 自身の完全なバインディング（getTranscriptPath / worktree の同期 / stripThoughts の 3 つが追加されたもの）で丸ごと置き換えられる。
    // ここで簡易版を先に登録しても上書きされるだけで、「効いているように見えて実は効いていない」という読み間違いの罠になるので、あえて書かない。

    // 拉取式模型策略：SDK 声明 modelPolicyProvider 后才启用，回调按 isEnabled() 门禁。
    // プル型（pull）のモデルポリシー: SDK が modelPolicyProvider を宣言したときだけ有効になり、コールバックは isEnabled() で判定する。
    const getModelPolicy = createModelPolicyCallback({
      sessionId: this.sessionId,
      getModelPolicy: (payload, options) =>
        this.host.requests.getModelPolicy(payload, options),
      isEnabled: () => this.modelPolicyProviderEnabled,
    });
    // 镜像一份到 Config：子 agent 不经 SessionQueryRunner，只从 Config 取。
    // Config にも同じものを設定しておく: サブエージェントは SessionQueryRunner を通らず、Config からしか取得しないため。
    config.setModelPolicyCallbacks(getModelPolicy);
    config.queryEventRuntime = this.params.queryEventRuntime;

    // 【補足】SessionQueryRunner に渡す設定一式。システムプロンプト、デフォルトモデル、最大ターン数、圧縮パイプライン、
    // スラッシュコマンド処理、フック調整器、ツールレジストリ、transcript writer、権限モード、
    // 添付ファイル（@参照など）展開時に使う外部コンテキストなどをまとめて渡す。
    const runnerConfig: SessionQueryRunnerConfig = {
      sessionId: this.sessionId,
      queryEventRuntime: this.params.queryEventRuntime,
      promptSurface: isSDKMode() ? 'sdk' : 'headless',
      promptAssembler,
      customSystemPrompt: config.getCustomSystemPrompt() ?? undefined,
      appendSystemPrompt: config.getAppendSystemPrompt() ?? undefined,
      mainThreadAgentDefinition: config.getSessionAgentDefinitionLike(),
      defaultModel: config.getModel(),
      appVersion: version,
// `--max-turns` 缺省与显式 0 都表示不设上限。
// --max-turns の省略と明示的な 0 は、どちらも上限なしを意味する。
      maxTurns: cliArgs.maxTurns === 0 ? undefined : cliArgs.maxTurns,
      compressionPipeline: new CompressionPipeline({
        target: 'main',
        modelProviderManager: config.getModelProviderManager(),
      }),
      includePartialMessages:
        isStreamJson && cliArgs.includePartialMessages === true,
      config,
      onSlashCommand: createSessionSlashHandler(config, settings),
      onBridgeSlashCommand: (input) => this.bridgeDecider().decide(input),
      hookCoordinator: config.getHookSystem()
        ? new DefaultHookCoordinator(config.getHookSystem()!)
        : new NoopHookCoordinator(),
      toolRegistryFactory,
      // 内核原始错误只给宿主做诊断输出（如 headless text 的 critical error），
      // 不进 wire；没有该回调的宿主自然忽略。
      //
      // 日本語
      // カーネルの生のエラーはホストの診断出力（headless の text 出力の critical error など）にだけ渡し、wire には載せない。
      // このコールバックを持たないホストでは自然に無視される。
      onQueryError: (error) => this.host.requests.reportQueryError?.(error),
      ...(transcriptWriter ? { transcriptWriter } : {}),
      permissionMode: config.getPermissionMode(),
      buildAttachmentExternalContext: () => {
        const mcpManager = config.getMcpClientManager();
        const agentRegistry = config.getAgentRegistry?.();
        const memoryContextManager = config.getMemoryContextManager();
        return {
          sdkMemoryFileStates: config.getSdkMemoryFileStates?.() ?? [],
// @server:uri 资源展开的宿主入口；缺了它 MCP resource 不可用。
// @server:uri 形式のリソース展開に使うホスト側の入口。これがないと MCP resource が使えない。
          mcpResources: createMcpResourceAttachmentSource(config),
          ...(mcpManager && {
            mcpClientManager: {
              getConnectedServerInstructions: () =>
                mcpManager.getConnectedServerInstructions(),
              getLazyMcpServerSnapshot: () =>
                mcpManager.getLazyMcpServerSnapshot(),
              getDeclaredMcpToolNames: () =>
                mcpManager.getDeclaredMcpToolNames(),
              peekLazyMode: () => mcpManager.peekLazyMode(),
            },
          }),
          ...(memoryContextManager && { memoryContextManager }),
          permissionMode: config.getPermissionMode(),
          plansDir: config.storage.getPlansDir(),
          sessionId: this.sessionId,
          toolRegistry: rootToolRegistry,
          ...(agentRegistry && { agentRegistry }),
        };
      },
    };

    const runner = new SessionQueryRunner(runnerConfig);
    try {
      await this.resumeRunnerHistory(runner, resumeHistory);
      if (attempt && !transcriptWriter) await this.acceptResumeWithoutWriter();
      attempt?.check();
      if (this.terminated || this.resumeAbort.signal.aborted) {
        if (attempt) throw new ResumeReadError('cancelled');
        throw new Error(`Thread session ${this.sessionId} is closed`);
      }
    } catch (error) {
      await runner.dispose();
      throw error;
    }
    this.runner = runner;
    this.runnerPromise = null;
    // 回放 runner 建好之前到达的 initialize 声明（见 pendingRunnerDeclarations）。
    // runner ができる前に届いた initialize の宣言を再生する（pendingRunnerDeclarations を参照）。
    this.applyRunnerDeclarationsToRunner();
// 宿主提供 canUseTool 时才装 can_use_tool 通道；否则走 hook-only 裁决。
// 不能两条都装：缺失回调会抢先落定，把 hook 的 allow 当迟到裁决丢弃。
//
// 日本語
// ホストが canUseTool を提供するときだけ can_use_tool 通路を取り付ける。そうでなければフックのみで判定する。
// 両方を取り付けてはいけない: 欠けたコールバックが先に結論を出してしまい、フックの allow が遅れて届いた判定として捨てられる。
    installThreadPermissionHandling({
      config,
      canUseTool: this.host.requests.canUseTool,
      permissionPromptChannel: this.host.requests.permissionPromptChannel,
      getSignal: () => this.commands.turnSignal(),
      onInterrupt: () => this.interruptTurn(),
    });
    runLogger.log('[thread-session] query runner ready', {
      sessionId: this.sessionId,
      model: config.getModel(),
    });
    return runner;
  }

  /** 无 Writer 时仍核对 descriptor snapshot；文件变化明确失败，不接受部分或迟到结果。 （Writer がない場合でも descriptor のスナップショットは照合する。ファイルが変わっていれば明確に失敗させ、部分的な結果や遅れて届いた結果は受け入れない） */
  private async acceptResumeWithoutWriter(): Promise<void> {
    const candidate = this.resumeCandidate;
    const attempt = this.resumeAttempt;
    if (!candidate || !attempt || candidate.attempt !== attempt)
      throw new ResumeReadError('unsafe');
    attempt.check();
    if (
      !(await matchesTranscriptSnapshot(candidate.filePath, candidate.snapshot))
    ) {
      throw new ResumeReadError('snapshot');
    }
    attempt.check();
  }

/**
 * resume 时把物化 transcript 的历史灌回 runner；不灌就是失忆会话。
 * 同时恢复 uuid 索引、attachment 上下文、turn 计数与 FileHistory。
 * `sourceSessionId` 只喂给 `runner.resume()`，不进 `submitMessage`。
 *
 * 日本語
 * resume 時に、実体化された transcript の履歴を runner に流し込む。流し込まなければ記憶を失ったセッションになる。
 * 同時に uuid の索引、添付（attachment）のコンテキスト、ターン数、FileHistory も復元する。
 * sourceSessionId は runner.resume() にだけ渡し、submitMessage には渡さない。
 */
  private async resumeRunnerHistory(
    runner: SessionQueryRunner,
    resumeHistory: ResumeHistoryData | null,
  ): Promise<void> {
    const resumeTranscriptPath = this.params.resumeTranscriptPath;
    if (resumeTranscriptPath === undefined) return;
    if (!resumeHistory) {
      // 解析路径那一刻文件还在、这里读不到了（或内容无法投影）：
      // 当全新会话继续。resume 失败不该毁掉整个会话装配，与 loader 自己的 ENOENT 语义一致。
      //
      // 日本語
      // パスを解決した時点ではファイルがあったのに、ここでは読めない（または内容を投影できない）場合:
      // 新規セッションとして続行する。resume の失敗でセッションの組み立て全体を壊すべきではない。loader 自身の ENOENT の扱いと同じ。
      runLogger.warn('[thread-session] resume transcript not loadable', {
        sessionId: this.sessionId,
        transcriptPath: resumeTranscriptPath,
      });
      return;
    }

    const config = this.requireConfig();
    // 截点已在读取历史或物化 fork 时应用，不再对 runtime 投影重复截断。
    // 切り詰め位置は履歴の読み込み時や fork の実体化時に適用済みなので、runtime の投影に対して重ねて切り詰めない。
    const selected = selectSessionResumePoint(
      resumeHistory.messages,
      resumeHistory.fileHistorySnapshots,
      undefined,
      undefined,
    );
    const sourceSessionId = resumeHistory.sourceSessionId;

    await runner.resume(selected.messages, config.getSessionId(), {
      fileHistorySnapshots: selected.fileHistorySnapshots,
      persistFileHistoryToTranscript:
        this.params.forked !== true &&
        sourceSessionId !== config.getSessionId(),
      copyFileHistoryBackups: this.params.forked !== true,
      sourceSessionId,
    });
    runLogger.log('[thread-session] resumed transcript', {
      sessionId: this.sessionId,
      messages: selected.messages.length,
      fileHistorySnapshots: selected.fileHistorySnapshots?.length ?? 0,
      sourceSessionId,
    });
  }

  // ===========================================================================
  // control handler 支撑：后台任务、队列作废、SDK memory
  // control handler の支援処理: バックグラウンドタスク、キューの無効化、SDK memory
  // ===========================================================================

  /**
   * 后台任务登记表按会话独占。
   *
   * 全局单例：`ExecutionLifecycleService` @ core/src/services/executionLifecycleService.ts
   * 是进程级 static，但它的读写都带 `sessionId` 参数，因此多会话下按会话隔离是成立的；
   * 处理：只桥接、不 terminateAll（close 里已注明）。
   *
   * 日本語
   * バックグラウンドタスクの登録表はセッションごとに専有する。
   *
   * グローバルなシングルトン: core/src/services/executionLifecycleService.ts の ExecutionLifecycleService はプロセス全体の static だが、
   * 読み書きにはすべて sessionId 引数が付くので、複数セッションでもセッション単位の分離は成り立つ。
   * 対処: ブリッジするだけで terminateAll はしない（close の中に注記済み）。
   * 【補足】task_registered / task_updated イベントを購読し、バックグラウンドのサブエージェントタスクが現れたら
   * イベントポンプ（startBackgroundSubagentPump）を起動する。
   */
  private setupTaskRegistry(config: Config): void {
    this.ownsTaskRegistry = config.taskRegistry === undefined;
    const registry = config.taskRegistry ?? new TaskRegistry();
    this.taskRegistryRef = registry;
    if (this.ownsTaskRegistry) {
      this.cleanupTaskRegistryBridge = bridgeExecutionLifecycleToRegistry(
        registry,
        { sessionId: this.sessionId, config },
      );
      config.taskRegistry = registry;
    }
    const onTaskChanged = (
      _taskId: string,
      task: { type: string; isBackgrounded?: boolean },
    ) => {
      if (isBackgroundAgentTask(task)) this.startBackgroundSubagentPump();
    };
    const onTaskRegistered = (task: {
      type: string;
      isBackgrounded?: boolean;
    }) => {
      if (isBackgroundAgentTask(task)) this.startBackgroundSubagentPump();
    };
    registry.on('task_registered', onTaskRegistered);
    registry.on('task_updated', onTaskChanged);
    this.cleanupBackgroundSubagentTaskListener = () => {
      registry.off('task_registered', onTaskRegistered);
      registry.off('task_updated', onTaskChanged);
    };
    if (registry.all().some(isBackgroundAgentTask)) {
      this.startBackgroundSubagentPump();
    }
  }

  /** 把带外 control 请求（stop_task / background_tasks）产生的任务事件立即刷到 wire。 （帯域外の control 要求（stop_task / background_tasks）で発生したタスクイベントを、すぐに wire へ流す） */
  flushTaskControlEvents(): void {
    const config = this.config;
    if (!config) return;
    for (const event of drainSubagentSdkEvents(
      this.sessionId,
      (candidate) =>
        candidate.type === 'system' &&
        TASK_LIFECYCLE_SUBTYPES.has(candidate.subtype),
    )) {
      // 原样交出：错误 result 归一化与可见性判定都是宿主的呈现决定。
      // そのまま渡す: エラー result の正規化と表示可否の判断は、どちらもホストの見せ方の判断。
      this.host.events.emit({
        kind: 'threadMessage',
        message: projectTaskSystemEventForSdk(
          event as Extract<QueryEvent, { type: 'system' }>,
          this.sessionId,
        ),
      });
    }
  }

  /** `interrupt {cancel_queued:true}`：整批作废并逐个发 `cancelled` 终态。 （interrupt {cancel_queued:true}: キュー中のコマンドを一括で無効化し、1 つずつ cancelled の終了状態を送る） */
  cancelQueuedCommands(commandUuids: readonly string[]): void {
    this.commands.cancelQueuedCommands(commandUuids);
  }

/**
 * 后台子 Agent 事件泵：turn 结束后 engine 不再消费其队列，这里按 TaskRegistry
 * 中仍在册的后台任务身份继续转发 progress 与正文增量。
 *
 * 日本語
 * バックグラウンドのサブエージェントのイベントポンプ: ターン終了後はエンジンがそのキューを消費しなくなるので、ここで TaskRegistry に
 * まだ登録されているバックグラウンドタスクの身元に基づいて、progress と本文の増分を転送し続ける。
 * 【補足】setInterval で 250ms ごとにポーリングする。timer.unref() はこのタイマーだけが残ってもプロセス終了を妨げないようにする Node.js の機能。
 */
  private startBackgroundSubagentPump(): void {
    if (this.backgroundSubagentPump !== undefined) return;
    const timer = setInterval(
      () => this.pumpBackgroundSubagentEvents(),
      BACKGROUND_SUBAGENT_EVENT_PUMP_INTERVAL_MS,
    );
    timer.unref?.();
    this.backgroundSubagentPump = timer;
  }

  private stopBackgroundSubagentPump(): void {
    if (this.backgroundSubagentPump === undefined) return;
    clearInterval(this.backgroundSubagentPump);
    this.backgroundSubagentPump = undefined;
    this.backgroundSubagentTaskIds.clear();
    this.backgroundSubagentToolUseIds.clear();
  }

  // 【補足】ポンプの 1 回分の処理: セッションが中断済み、登録表がない、またはバックグラウンドのエージェントタスクがなくなったらポンプを止める。
  // タスクの id 類（id / taskId / publicId / toolUseId）を集めて、それに一致するサブエージェントのイベントだけを取り出し、
  // runner.projectSubagentEvent() で SDK 向けメッセージに変換してホストへ送る。例外が出たら警告を出してポンプを止める。
  private pumpBackgroundSubagentEvents(): void {
    try {
      if (this.sessionAbort.signal.aborted) {
        this.stopBackgroundSubagentPump();
        return;
      }
      const registry = this.taskRegistryRef;
      if (!registry) {
        this.stopBackgroundSubagentPump();
        return;
      }
      let hasBackgroundAgent = false;
      for (const task of registry.all()) {
        if (!isBackgroundAgentTask(task)) continue;
        hasBackgroundAgent = true;
        this.backgroundSubagentTaskIds.add(task.id);
        this.backgroundSubagentTaskIds.add(task.taskId);
        if (task.publicId) this.backgroundSubagentTaskIds.add(task.publicId);
        if (task.toolUseId)
          this.backgroundSubagentToolUseIds.add(task.toolUseId);
      }
      if (!hasBackgroundAgent) {
        this.stopBackgroundSubagentPump();
        return;
      }
      const runner = this.runner;
      if (!runner) return;
      for (const event of drainBackgroundSubagentEvents(this.sessionId, {
        taskIds: this.backgroundSubagentTaskIds,
        toolUseIds: this.backgroundSubagentToolUseIds,
      })) {
        for (const message of runner.projectSubagentEvent(event)) {
          this.host.events.emit({ kind: 'threadMessage', message });
        }
      }
    } catch (error) {
      runLogger.warn('[thread-session] background subagent event pump failed', {
        sessionId: this.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      this.stopBackgroundSubagentPump();
    }
  }

/**
 * `flush_memory` / `refresh_memory` / `flush_skill_evolution` 的实现体。
 * 未启用时抛错而不是静默成功，宿主需要知道 flush 没有落地。
 *
 * 日本語
 * flush_memory / refresh_memory / flush_skill_evolution の実装本体。
 * 有効でないときは黙って成功にせず例外を投げる。ホストは flush が実際には行われなかったことを知る必要があるため。
 */
  async flushMemory(_ctx: ThreadCallContext): Promise<void> {
    if (!this.memoryEnabled) {
      throw new Error('SDK memory is not enabled for this session');
    }
    await this.waitForFlush(
      this.host.requests.memory?.flushMemory(),
      'flush_memory',
    );
  }

  async refreshMemory(_ctx: ThreadCallContext): Promise<void> {
    if (!this.memoryEnabled) {
      throw new Error('SDK memory is not enabled for this session');
    }
    await this.host.requests.memory?.refreshMemory();
    this.peekQueryRunner()?.refreshRuntimeContext({
      invalidateRequestSnapshot: true,
    });
  }

  async flushSkillEvolution(_ctx: ThreadCallContext): Promise<void> {
    if (!this.skillEvolutionEnabled) {
      throw new Error('SDK skill evolution is not enabled for this session');
    }
    await this.waitForFlush(
      this.host.requests.memory?.flushSkillEvolution(),
      'flush_skill_evolution',
    );
  }

  /**
   * 有界等待后台管线 flush：超时只告警并回执，排干继续留在后台。
   * 超时后的失败也只记日志，避免 unhandled rejection；超时前失败仍原样上抛，
   * 保持 host 能看到真实错误。
   *
   * 日本語
   * バックグラウンドのパイプラインの flush を上限付きで待つ: タイムアウトしたら警告して応答を返し、排出はバックグラウンドで続ける。
   * タイムアウト後の失敗もログに残すだけにして unhandled rejection を避ける。タイムアウト前の失敗はそのまま上へ投げ、
   * ホストが本当のエラーを見られるようにする。
   * 【補足】Promise.race() で「flush 完了」と「5 秒のタイマー」の早い方を待つ、よくあるタイムアウト実装。
   */
  private async waitForFlush(
    flush: Promise<void> | undefined,
    operation: 'flush_memory' | 'flush_skill_evolution',
  ): Promise<void> {
    if (flush === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      flush.then(() => 'settled' as const),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(
          () => resolve('timeout'),
          FLUSH_CONTROL_WAIT_BOUND_MS,
        );
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (outcome === 'settled') return;
    void flush.catch((error: unknown) => {
      runLogger.warn('[thread-session] flush failed after wait bound', {
        sessionId: this.sessionId,
        operation,
        error,
      });
    });
    runLogger.warn(
      '[thread-session] flush control hit its wait bound; teardown continues in background',
      {
        sessionId: this.sessionId,
        operation,
        waitMs: FLUSH_CONTROL_WAIT_BOUND_MS,
      },
    );
  }

/**
 * 关闭前等在途记忆与 AutoDream 管线排干，避免 Config 释放后仍有写盘访问。
 * 任一管线失败也要等其余结束，再抛出聚合错误。
 *
 * 日本語
 * 閉じる前に、実行中の memory と AutoDream のパイプラインの排出を待つ。Config 解放後にディスク書き込みが残らないようにするため。
 * どれか 1 つが失敗しても残りの終了を待ち、それから集約したエラーを投げる。
 */
  private async drainSessionPipelines(config: Config): Promise<void> {
    // 一条管线失败也要等其他管线结束，避免释放 Config 后仍有后台任务访问它。
    // 1 本のパイプラインが失敗しても他の終了を待つ。Config 解放後にまだバックグラウンドタスクがそれにアクセスすることを避けるため。
    // 【補足】Promise.allSettled() は全 Promise の成功/失敗を待ち、1 つが失敗しても他を待ち続ける（Promise.all() は最初の失敗で即座に reject する）。
    const results = await Promise.allSettled([
      Promise.resolve().then(() => this.host.requests.memory?.drain()),
      Promise.resolve().then(() => drainAutoDream(config)),
    ]);
    const errors = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (errors.length === 1) throw errors[0];
    if (errors.length)
      throw new AggregateError(errors, 'Session pipelines failed');
  }

/** 退出前：排干主线续跑、等待并强收后台任务，逐个上报停止事实。 （終了前: メインの継続実行を排出し、バックグラウンドタスクを待ってから強制終了し、停止した事実を 1 つずつ報告する） */
  private async drainBackgroundWork(): Promise<void> {
    const taskRegistry = this.taskRegistryRef;
    if (!taskRegistry) return;
    await drainBackgroundWorkBeforeClose({
      sessionId: this.sessionId,
      taskRegistry,
      notifyStopped: (notification) =>
        this.host.events.emit({
          kind: 'notice',
          notice: { kind: 'taskNotification', notification },
        }),
      signal: this.sessionAbort.signal,
      policy:
        this.params.backgroundWindDownPolicy ??
        DEFAULT_BACKGROUND_WIND_DOWN_POLICY,
      hasQueuedContinuation: () => this.commands.hasOwnContinuation(),
      drainContinuations: () => this.commands.drainContinuations(),
    });
  }

  // ===========================================================================
  // initialize 请求里会改变会话装配的声明
  // initialize リクエストのうちセッションの組み立てを変える宣言
  // ===========================================================================

/**
 * 集中应用 `initialize` 中会改变会话装配的声明；相对顺序由本方法保证。
 *
 * 硬约束：artifact 解析早于 init 帧；`modelPolicyProvider` 早于推理就绪；
 * hooks 早于回包。提示词类声明必须一次更新，避免互相覆盖；agent 注册放在最后。
 *
 * 日本語
 * initialize のうちセッションの組み立てを変える宣言をまとめて適用する。相互の順序はこのメソッドが保証する。
 *
 * 厳密な制約: artifact の解決は init フレームより前、modelPolicyProvider は推論準備より前、フックは応答より前。
 * プロンプト系の宣言は互いに上書きし合わないよう 1 回で更新する必要がある。agent の登録は最後に行う。
 * 【補足】呼び出し元は handlers/initializeHandlers.ts の initialize()。処理順: mcpRequestMeta → goalMaxTurns →
 * asyncUserInteraction → シェル進捗 → 各種スイッチ → artifact → memory → プロンプト → モデル/推論 → skill 許可リスト → フック/MCP/agent。
 */
  async applyInitializeDeclarations(
    declarations: ThreadSessionDeclarations,
  ): Promise<void> {
    const config = this.requireConfig();

    const rawRequestMeta = declarations.mcpRequestMeta;
    if (rawRequestMeta !== undefined && rawRequestMeta !== null) {
      if (typeof rawRequestMeta !== 'object' || Array.isArray(rawRequestMeta)) {
        throw new Error('mcpRequestMeta must be an object');
      }
      config
        .getMcpClientManager?.()
        ?.setRequestMeta(rawRequestMeta as Record<string, unknown>);
    }

    // worker 把这条放在 handleInitialize 的最开头、早于 permissionMode
    // （headlessSession.ts:4886-4892）；两者作用域不相干（goal manager vs 权限模式），
    // 所以放在本方法首位即可，不需要挤到 handler 里 permissionMode 之前。
    // 非法就抛，与 worker 同文案——静默忽略会让 Host 以为上限生效了。
    //
    // 日本語
    // worker はこれを handleInitialize の一番最初、permissionMode より前に置いている（headlessSession.ts:4886-4892）。
    // 両者の影響範囲は無関係（goal manager と権限モード）なので、このメソッドの先頭に置けば十分で、handler の中で permissionMode より前に押し込む必要はない。
    // 不正値なら worker と同じ文言で例外を投げる。黙って無視すると Host は上限が効いていると誤解してしまう。
    // 【補足】Object.prototype.hasOwnProperty.call(obj, key) は「キー自体が存在するか」を調べる安全な書き方。値が undefined でもキーがあれば true になる。
    if (Object.prototype.hasOwnProperty.call(declarations, 'goalMaxTurns')) {
      const goalMaxTurns = declarations.goalMaxTurns;
      if (typeof goalMaxTurns !== 'number') {
        throw new Error('goalMaxTurns must be a number');
      }
      // 显式传 sessionId：daemon 进程里无参调用会落到 daemon 根 config。
      // sessionId を明示して渡す: daemon プロセスでは引数なしで呼ぶと daemon のルート config に落ちてしまう。
      // 【注意: 実装との差異】このコメントは「sessionId を明示的に渡す」と言っているが、下の行は setGoalMaxTurns(goalMaxTurns) で
      // sessionId を渡していない。代わりにこのセッションの Config（requireConfig()）から GoalManager を取ることでセッション単位にしている。【推測】以前の実装のコメントが残ったもの。
      this.requireConfig().getGoalManager().setGoalMaxTurns(goalMaxTurns);
    }

    if (
      Object.prototype.hasOwnProperty.call(declarations, 'asyncUserInteraction')
    ) {
      const asyncUserInteraction = declarations.asyncUserInteraction;
      if (typeof asyncUserInteraction !== 'boolean') {
        throw new Error('asyncUserInteraction must be a boolean');
      }
      if (asyncUserInteraction && config.shouldHideInteractiveTools()) {
        throw new Error('asyncUserInteraction requires an interactive host');
      }
      await config.setAsyncUserInteractionEnabled(asyncUserInteraction);
    }

    if (
      declarations.includeShellProgress === true &&
      !this.unsubscribeToolProgress
    ) {
      config.setShellProgressEnabled(true);
      this.unsubscribeToolProgress = attachSessionToolProgress({
        snapshots: config.toolCallSnapshots,
        emitNotice: (notice) => this.emitNotice(notice),
      });
    }

    this.modelPolicyProviderEnabled = declarations.modelPolicyProvider === true;
    this.resolveSessionArtifactsEnabled =
      declarations.resolveSessionArtifacts === true;
    this.artifactPresentationEnabled =
      declarations.artifactPresentation === true;
    if (
      this.resolveSessionArtifactsEnabled &&
      this.artifactPresentationEnabled
    ) {
      throw new Error(
        'resolveSessionArtifacts and artifactPresentation are mutually exclusive',
      );
    }
    this.catalogReadyInitializeEnabled =
      supportsCatalogReadyInitialize(declarations);

    const artifactRuntime = this.broadcast?.artifactRuntime;
    if (artifactRuntime) {
      if (this.resolveSessionArtifactsEnabled) {
        artifactRuntime.setHostRefresh(
          createHostArtifactRefresh({
            config,
            sessionId: this.sessionId,
            resolveSessionArtifacts: (payload, options) =>
              this.host.requests.resolveSessionArtifacts(payload, options),
            sessionSignal: this.sessionAbort.signal,
          }),
        );
      } else {
        artifactRuntime.clearHostRefresh();
      }
    }

    // ── SDK memory / skill evolution（宿主实现） ──
    // ── SDK memory / skill evolution（実装はホスト側）──
    const memoryHost = this.host.requests.memory;
    let memoryPromptUpdate: ThreadMemoryPromptUpdate | undefined;
    let hasMemoryDeclaration = false;
    if (memoryHost) {
      const prepared = await memoryHost.prepare({ declarations, config });
      this.memoryEnabled = prepared.memoryEnabled;
      this.skillEvolutionEnabled = prepared.skillEvolutionEnabled;
      this.effectiveMemory = prepared.effectiveMemory;
      this.effectiveSkillEvolution = prepared.effectiveSkillEvolution;
      memoryPromptUpdate = prepared.memoryPromptUpdate;
      hasMemoryDeclaration = prepared.memoryEnabled;
    }

    // ── 提示词装配（三个来源共用一次 updateSystemPromptSources） ──
    // runner 懒建，initialize 握手期必然还没建：声明先落 pendingRunnerDeclarations，
    // 由 applyRunnerDeclarationsToRunner 决定立即应用还是等 buildQueryRunner 回放。
    // runner 已存在（首轮之后的再声明）时立即应用，与旧行为一致。
    //
    // 日本語
    // ── プロンプトの組み立て（3 つの出所で updateSystemPromptSources を 1 回だけ共用）──
    // runner は遅延生成されるので、initialize のハンドシェイク中は必ずまだ存在しない: 宣言はまず pendingRunnerDeclarations に入れ、
    // applyRunnerDeclarationsToRunner がすぐ適用するか buildQueryRunner の再生を待つかを決める。
    // runner が既に存在する場合（最初のターンの後に再宣言された場合）はすぐ適用し、従来の挙動と同じになる。
    const hasSystemPrompt = isStringProp(declarations, 'systemPrompt');
    const hasAppendSystemPrompt = isStringProp(
      declarations,
      'appendSystemPrompt',
    );
    if (
      hasSystemPrompt ||
      hasAppendSystemPrompt ||
      memoryPromptUpdate?.owner === 'sdk'
    ) {
      this.pendingRunnerDeclarations.promptSources = {
        overrideSystemPrompt: hasSystemPrompt
          ? declarations['systemPrompt']
          : null,
        appendSystemPrompt: hasAppendSystemPrompt
          ? declarations['appendSystemPrompt']
          : null,
      };
    }
    // 只有 SDK 声明了 memory 才改 runner 的记忆提示词，否则保持 native 默认。
    // SDK が memory を宣言したときだけ runner の memory プロンプトを変更する。そうでなければ native のデフォルトのまま。
    if (hasMemoryDeclaration) {
      this.pendingRunnerDeclarations.sdkMemoryPrompt = memoryPromptUpdate ?? {
        owner: 'none',
      };
    }
    this.applyRunnerDeclarationsToRunner();

    // ── 模型 / 推理参数 ──
    // ── モデル / 推論パラメータ ──
    if (isStringProp(declarations, 'model')) {
      config.setModel(declarations['model'], true);
      this.hasInitializeRuntimeOverride = true;
    }
    // wire 上推理参数有 camel/蛇形两种拼写；宿主胶水已合并进中立字段。
    // 显式 null 表示清掉，与「没传」不同。
    //
    // 日本語
    // wire 上では推論パラメータに camelCase と snake_case の 2 種類の綴りがあるが、ホスト側の接着コードが中立的なフィールドにまとめ済み。
    // 明示的な null は「消去」を意味し、「渡されなかった」とは区別される。
    const initializeReasoningEffort = parseReasoningEffortLevel(
      declarations.reasoningEffort,
    );
    const initializeContextWindow =
      parseContextWindowControlValue(declarations);
    // 显式 null 表示清掉，与「没传」不同。
    // 明示的な null は「消去」を意味し、「渡されなかった」とは区別される。
    const initializePatch: ModelConfig = {
      ...(initializeReasoningEffort !== undefined ||
      declarations.clearReasoningEffort === true
        ? { reasoning: { effort: initializeReasoningEffort } }
        : {}),
      ...(initializeContextWindow.kind === 'set'
        ? { context: { contextWindow: initializeContextWindow.value } }
        : initializeContextWindow.kind === 'clear'
          ? { context: { contextWindow: undefined } }
          : {}),
    };
    if (initializePatch.reasoning || initializePatch.context) {
      await setModelPreference(config, initializePatch);
      this.hasInitializeRuntimeOverride = true;
    }
    if (isBooleanProp(declarations, 'includePartialMessages')) {
      this.pendingRunnerDeclarations.includePartialMessages =
        declarations['includePartialMessages'];
    }
    if (declarations.modelRequestPatches !== undefined) {
      // 声明期就解析：非法 patch 在 initialize 回错，与旧的立即解析同语义，不推迟到首轮。
      // 宣言時点で解析する: 不正な patch は initialize でエラーを返す。以前の即時解析と同じ意味で、最初のターンまで先送りしない。
      this.pendingRunnerDeclarations.modelRequestPatches =
        parseModelPromptPatches(declarations.modelRequestPatches);
    }
    this.applyRunnerDeclarationsToRunner();

    // ── skill 白名单 ──
    // 非法白名单直接抛，不静默降级。
    //
    // 日本語
    // ── skill の許可リスト（allowlist）──
    // 不正な許可リストはそのまま例外にし、黙って機能を落とすことはしない。
    const skills = declarations.skills;
    if (skills !== undefined) {
      if (
        !Array.isArray(skills) ||
        !skills.every((skill) => typeof skill === 'string')
      ) {
        throw new Error('invalid skills allowlist');
      }
      config.getSkillManager().setSessionSkillAllowlist(skills);
    }

    // ── hook / MCP server / agent 注入 ──
    // ── フック / MCP サーバー / agent の注入 ──
    registerHostHooks({
      config,
      sessionId: this.sessionId,
      declarations,
      runHookCallback: (hookName, payload, options) =>
        this.host.requests.runHookCallback(hookName, payload, {
          ...options,
          // SessionEnd 收尾窗口内发出的 hook 回调要打标，宿主才肯放行（窗口打开期间
          // 跑的只有 SessionEnd hook：turn 已排干、runner 已中止）。标记与窗口双重
          // 校验，缺一个都过不去，见 host/sessionEndCloseout.ts 与 sessionHost.ts。
          //
          // 日本語
          // SessionEnd の後片付けウィンドウ中に出すフックのコールバックには印を付ける必要があり、そうしないとホストが通さない（ウィンドウが開いている間に
          // 走るのは SessionEnd フックだけ: ターンは排出済みで runner は中断済み）。印とウィンドウの二重チェックで、どちらが欠けても通らない。
          // host/sessionEndCloseout.ts と sessionHost.ts を参照。
          ...(this.sessionEndCloseout.view() !== null
            ? { sessionEndCloseout: true }
            : {}),
        }),
    });
    await registerHostMcpServers({
      config,
      declarations,
      sendMcpMessage: (payload, options) =>
        this.host.requests.sendMcpMessage(payload, options),
    });
    this.agentRegistrationFailures = (
      await registerHostAgents({ config, declarations })
    ).failed;
  }

  /**
   * 声明产物（memory / skill evolution 的有效配置回执）；没有声明时返回 undefined。
   * wire 键位（`memory` / `evolution: {skill}`）由宿主的回包组装补
   * （sdk/thread/initializeResponse.ts），本方法只交产品字段。
   *
   * 日本語
   * 宣言の成果物（memory / skill evolution の有効設定の受領内容）。宣言がなければ undefined を返す。
   * wire 上のキー（memory / evolution: {skill}）はホスト側の応答組み立て（sdk/thread/initializeResponse.ts）で補う。このメソッドはプロダクトのフィールドだけを渡す。
   */
  getInitializeDeclarationProducts():
    | ThreadInitializeDeclarationProducts
    | undefined {
    const products: ThreadInitializeDeclarationProducts = {
      ...(this.effectiveMemory ? { memory: this.effectiveMemory } : {}),
      ...(this.effectiveSkillEvolution
        ? { skillEvolution: this.effectiveSkillEvolution }
        : {}),
      ...(this.agentRegistrationFailures.length > 0
        ? { agentsFailed: this.agentRegistrationFailures }
        : {}),
    };
    return Object.keys(products).length > 0 ? products : undefined;
  }

  /**
   * 供 `inferenceReadiness.ts` 经 context getter 读取。必须按调用时的值读取：
   * 声明处理早于 ensure()，装配期快照会读到声明前的 false。消费语义见字段注释。
   *
   * 日本語
   * inferenceReadiness.ts から context の getter 経由で読まれる。必ず呼び出し時点の値を読むこと:
   * 宣言処理は ensure() より先に行われるので、組み立て時のスナップショットだと宣言前の false を読んでしまう。値の意味はフィールドのコメントを参照。
   */
  isCatalogReadyInitializeEnabled(): boolean {
    return this.catalogReadyInitializeEnabled;
  }

  /**
   * initialize 回包后 best-effort 恢复 Host artifact 快照；失败只记 debug，不影响回包。
   *
   * 日本語
   * initialize の応答後に、ベストエフォートで Host の artifact スナップショットを復元する。失敗は debug ログのみで、応答には影響しない。
   */
  recoverHostArtifacts(): void {
    if (!this.resolveSessionArtifactsEnabled) return;
    const artifactRuntime = this.broadcast?.artifactRuntime;
    if (!artifactRuntime) return;
    void artifactRuntime.recoverHostSnapshot().catch((error) => {
      runLogger.debug('[thread-session] initial host artifact refresh failed', {
        sessionId: this.sessionId,
        error,
      });
    });
  }

  // ===========================================================================
  // control handler 上下文
  // control handler のコンテキスト
  // ===========================================================================

  // ===========================================================================
  // 出站
  // 送信（outbound）側の処理
  // ===========================================================================

/**
 * 当前能力快照；宿主渲染成上游的 `system/init`。SDK 靠这一帧发现能力，
 * 缺失会在第一个 result 到达时关闭会话。时机：握手回包前与每轮提交前。
 *
 * 日本語
 * 現在の機能（capability）スナップショット。ホストはこれを上流の system/init として描画する。SDK はこのフレームで機能を発見し、
 * これが欠けていると最初の result が届いた時点でセッションを閉じてしまう。タイミング: ハンドシェイクの応答前と、各ターンの送信前。
 */
  async sessionSnapshot(): Promise<ThreadSessionSnapshot> {
    const config = this.requireConfig();
    const snapshot = await collectSessionInitSnapshot(
      config,
      this.sessionAbort.signal,
      { hiddenToolName: this.host.requests.hiddenToolName },
    );
    return this.independentPlanModeControls
      ? { ...snapshot, permissionMode: config.getPermissionMode() }
      : snapshot;
  }

  async emitInitMessage(): Promise<void> {
    this.host.events.emit({
      kind: 'sessionSnapshot',
      snapshot: await this.sessionSnapshot(),
    });
// init 帧之后发布 AGENTS.md 超限快照。
// init フレームの後で AGENTS.md のサイズ超過スナップショットを公開する。
    this.agentsMdSizeWarningBridge?.onInitialized();
// init 帧之后用 runner 消息快照初始化 artifact；runner 懒建，未建时等下一次 init。
// init フレームの後で runner のメッセージスナップショットから artifact を初期化する。runner は遅延生成なので、未作成なら次回の init を待つ。
    await this.broadcast?.initializeArtifacts();
  }

  /** fork 会话在 `--session-mirror` 下补发继承历史的初始快照。 （fork セッションで --session-mirror のとき、引き継いだ履歴の初期スナップショットを補って送る） */
  private async emitForkTranscriptMirror(): Promise<void> {
    const filePath = this.params.resumeTranscriptPath;
    if (!this.params.forked || filePath === undefined) {
      return;
    }
    const entries = this.forkTranscriptEntries;
    this.forkTranscriptEntries = undefined;
    if (!entries) {
      throw new Error(
        `Fork transcript entries are unavailable for mirroring: ${filePath}`,
      );
    }
    for (const chunk of chunkForkTranscriptEntries(entries)) {
      this.host.events.emit({
        kind: 'transcriptMirror',
        filePath,
        entries: chunk,
      });
    }
  }

  // ===========================================================================
  // 消息队列与插话
  // メッセージキューと割り込み
  // ===========================================================================

  /**
   * 投递一条用户消息。**同步分类 + 入队后立即返回**，绝不等 turn 跑完：宿主的读循环
   * 对每帧都要投递，而进程内所有会话共享一个事件循环，在这里跑完一整轮会卡死其余会话
   * 与宿主的查询面。真正的派发在命令管理器的 `pump()` 里，进度与终态经事件报出去。
   *
   * 日本語
   * ユーザーメッセージを 1 件投入する。「同期的に分類してキューに入れたらすぐ返す」のが原則で、ターンの完了は決して待たない:
   * ホストの読み取りループはフレームごとに投入を行い、プロセス内の全セッションは 1 つのイベントループを共有しているので、ここで 1 ターンを
   * 最後まで実行すると他のセッションやホストの問い合わせ処理が止まってしまう。実際の派遣はコマンド管理器の pump() で行われ、
   * 進捗と終了状態はイベントとして報告される。
   */
  async submitMessage(
    _ctx: ThreadCallContext,
    message: ThreadUserMessage,
  ): Promise<ThreadSubmission> {
    if (this.openingFailure) throw this.openingFailure;
    const restriction = this.config?.getPermissionModeRestriction(
      this.config.getPermissionMode(),
    );
    return this.commands.submit(
      message,
      restriction ? new PermissionModeUnavailableError(restriction) : undefined,
    );
  }

  /**
   * 中止当前 turn。**顺序是硬的**：先打断在跑的 turn，再取排队快照——反过来的话快照里
   * 会少掉被打断那一轮自己重新入队的续跑命令。
   *
   * 日本語
   * 現在のターンを中断する。「順序は厳密」: 先に実行中のターンを中断し、それからキューのスナップショットを取る。逆にすると、
   * 中断されたターン自身が再投入した継続コマンドがスナップショットから漏れてしまう。
   */
  async interrupt(
    _ctx: ThreadCallContext,
    options?: { cancelQueued?: boolean },
  ): Promise<ThreadInterruptResult> {
    this.hooks.cancelStart();
    return this.commands.interrupt(options);
  }

  /**
   * 按 commandUuid 作废一条**仍在排队**的消息。命中在途批次时回 `cancelled: false`：
   * 批次结算时会整批丢弃，但此刻命令已被取走，不能声称取消成功。
   *
   * 日本語
   * commandUuid を指定して「まだキュー中の」メッセージを無効化する。実行中のバッチに当たった場合は cancelled: false を返す:
   * バッチの確定時にまとめて破棄されるが、この時点でコマンドは既に取り出されているので、取り消し成功とは言えないため。
   */
  cancelQueuedMessage(commandUuid: string): { cancelled: boolean } {
    return this.commands.cancelQueuedMessage(commandUuid);
  }

  /** 当前排队中的命令 uuid。`interrupt` 与 `rewind` 的空闲门禁要用。 （現在キュー中のコマンドの uuid。interrupt と rewind の「待機中か」の判定で使う） */
  queuedCommandUuids(): readonly string[] {
    return this.commands.queuedUuids();
  }

  isTurnRunning(): boolean {
    return this.commands.isTurnRunning();
  }

  isInitialized(): boolean {
    return this.initialized;
  }

/**
 * 本会话已启用的插件（含 `--plugin-dir` 的 flag 来源）。
 * 会话尚未装配时返回空，不因启动中而失败。
 *
 * 日本語
 * このセッションで有効なプラグイン（--plugin-dir のフラグ由来のものを含む）。
 * セッションがまだ組み立てられていなければ空を返し、起動中であることを理由に失敗はしない。
 */
  getEnabledPlugins(): readonly LoadedPlugin[] {
    return this.config?.getEnabledPlugins() ?? [];
  }

  // ===========================================================================
  // 出站：会话只产语义事件，wire 形状一律归宿主
  // 送信: セッションは意味的なイベントだけを生成し、wire の形はすべてホストが決める
  // ===========================================================================

  /** 一条会话级状态通知（模型目录 / 命令目录 / 产物 / 状态 / plan / goal / hook / 记忆）。 （セッション単位の状態通知 1 件（モデル一覧 / コマンド一覧 / 成果物 / 状態 / plan / goal / フック / memory）） */
  private emitNotice(notice: ThreadNotice): void {
    this.host.events.emit({ kind: 'notice', notice });
  }

  private terminate(termination: ThreadTerminationReason): void {
    if (this.terminated) return;
    this.terminated = true;
    // resolve 而不是回调：承接方 attach 在 ThreadSession.termination 上，promise 语义
    // 保证它恰好收到一次，这里不需要自己防重入之外的任何记账。
    //
    // 日本語
    // コールバックではなく resolve を使う: 受け取り側は ThreadSession.termination に接続しており、Promise の性質上ちょうど 1 回だけ受け取ることが
    // 保証される。そのため、ここでは再入防止以外の記帳は必要ない。
    this.resolveTermination(termination);
  }

  requireConfig(): Config {
    if (this.openingFailure) throw this.openingFailure;
    if (!this.config) {
      throw new Error(`Thread session ${this.sessionId} is not started`);
    }
    return this.config;
  }

  requireSettings(): LoadedSettings {
    if (!this.settings) {
      throw new Error(`Thread session ${this.sessionId} is not started`);
    }
    return this.settings;
  }

  /** 本会话设置加载所用的来源过滤；apply_flag_settings 重载设置时复用同一份。 （このセッションの設定読み込みで使った読み込み元の絞り込み。apply_flag_settings で設定を読み直すときも同じものを使う） */
  getSettingSources(): readonly SettingSource[] | undefined {
    return this.settingSources;
  }

  requireTaskRegistry(): TaskRegistry {
    if (!this.taskRegistryRef) {
      throw new Error(`Thread session ${this.sessionId} is not started`);
    }
    return this.taskRegistryRef;
  }

// 能力面：每个方法一行委托给 handlers/；状态与装配产物留在本类。
// 機能面: 各メソッドは 1 行で handlers/ に委譲する。状態と組み立て結果はこのクラスに残す。
// 【補足】以下のメソッドは handlers/*.ts の関数に this（ThreadSessionInternals として）と ctx を渡すだけ。
// ロジックを読むときは対応する handlers/ のファイルを見ること。

  // ── goalHandlers ──
  // goal（目標）関連の操作。handlers/goalHandlers.ts へ委譲

  setGoal(
    ctx: ThreadCallContext,
    goal: {
      objective?: string;
      status?: string;
      creditsBudget?: number | null;
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<ThreadGoalResult> {
    return goalHandlers.setGoal(this, ctx, goal);
  }

  setGoalMaxTurns(
    ctx: ThreadCallContext,
    maxTurns: number | null,
  ): Promise<{ goalMaxTurns: number }> {
    return goalHandlers.setGoalMaxTurns(this, ctx, maxTurns);
  }

  getGoal(ctx: ThreadCallContext): Promise<ThreadGoalResult> {
    return goalHandlers.getGoal(this, ctx);
  }

  resumeGoal(ctx: ThreadCallContext): Promise<ThreadGoalResult> {
    return goalHandlers.resumeGoal(this, ctx);
  }

  clearGoal(ctx: ThreadCallContext): Promise<{ cleared: boolean }> {
    return goalHandlers.clearGoal(this, ctx);
  }

  // ── modeHandlers ──
  // 権限モード / plan モード関連の操作。handlers/modeHandlers.ts へ委譲

  setPermissionMode(
    ctx: ThreadCallContext,
    request: { mode: string; preservePlanMode?: boolean },
  ): Promise<void> {
    return modeHandlers.setPermissionMode(this, ctx, request);
  }

  setPlanMode(
    ctx: ThreadCallContext,
    active: boolean,
  ): Promise<ThreadPlanModeResult> {
    return modeHandlers.setPlanMode(this, ctx, active);
  }

  getPlanMode(ctx: ThreadCallContext): Promise<ThreadPlanModeResult> {
    return modeHandlers.getPlanMode(this, ctx);
  }

  // ── modelHandlers ──
  // モデル・推論設定関連の操作。handlers/modelHandlers.ts へ委譲

  setModel(
    ctx: ThreadCallContext,
    request: {
      model?: string;
      reasoningEffort?: string | null;
      contextWindow?: unknown;
    },
  ): Promise<void> {
    return modelHandlers.setModel(this, ctx, request);
  }

  setContextWindow(ctx: ThreadCallContext, value: unknown): Promise<void> {
    return modelHandlers.setContextWindow(this, ctx, value);
  }

  setMaxThinkingTokens(
    ctx: ThreadCallContext,
    maxThinkingTokens: number,
  ): Promise<void> {
    return modelHandlers.setMaxThinkingTokens(this, ctx, maxThinkingTokens);
  }

  // ── contextHandlers ──
  // 作業ディレクトリ・rewind・コンテキスト使用量関連の操作。handlers/contextHandlers.ts へ委譲

  addDirectories(
    ctx: ThreadCallContext,
    directories: readonly string[],
  ): Promise<ThreadAddDirectoriesResult> {
    return contextHandlers.addDirectories(this, ctx, directories);
  }

  seedReadState(
    ctx: ThreadCallContext,
    entries: ReadonlyArray<{ path: string; mtime: number }>,
  ): Promise<void> {
    return contextHandlers.seedReadState(this, ctx, entries);
  }

  rewind(
    ctx: ThreadCallContext,
    request: { userMessageId: string; scope?: string; dryRun?: boolean },
  ): Promise<ThreadRewindResult> {
    return contextHandlers.rewind(this, ctx, request);
  }

  rewindFiles(
    ctx: ThreadCallContext,
    request: { userMessageId: string; dryRun?: boolean },
  ): Promise<ThreadRewindResult> {
    return contextHandlers.rewindFiles(this, ctx, request);
  }

  getContextUsage(ctx: ThreadCallContext): Promise<Record<string, unknown>> {
    return contextHandlers.getContextUsage(this, ctx);
  }

  // ── configurationHandlers ──
  // 設定・プラグイン・スキル・プロキシ関連の操作。handlers/configurationHandlers.ts へ委譲

  getSettings(ctx: ThreadCallContext): Promise<Record<string, unknown>> {
    return configurationHandlers.getSettings(this, ctx);
  }

  applyFlagSettings(
    ctx: ThreadCallContext,
    settings: Record<string, unknown>,
  ): Promise<ThreadAppliedFlagSettings> {
    return configurationHandlers.applyFlagSettings(this, ctx, settings);
  }

  reloadPlugins(
    ctx: ThreadCallContext,
    options: { readonly pluginIds?: readonly string[] } = {},
  ): Promise<Record<string, unknown>> {
    return configurationHandlers.reloadPlugins(this, ctx, options);
  }

  reloadSkills(ctx: ThreadCallContext): Promise<Record<string, unknown>> {
    return configurationHandlers.reloadSkills(this, ctx);
  }

  setProxy(
    ctx: ThreadCallContext,
    proxy: string | undefined,
  ): Promise<ThreadProxyResult> {
    return configurationHandlers.setProxy(this, ctx, proxy);
  }

  /** daemon 级代理继承：只更新本会话 Config，进程级 runtime 由宿主统一重建。 （daemon レベルのプロキシの継承: このセッションの Config だけを更新する。プロセス全体のランタイムはホストがまとめて作り直す） */
  applyDaemonProxy(proxy: string | undefined): void {
    this.requireConfig().setProxy(proxy);
  }

  // ── taskHandlers ──
  // バックグラウンドタスク関連の操作。handlers/taskHandlers.ts へ委譲

  stopTask(ctx: ThreadCallContext, taskId: string): Promise<ThreadTaskResult> {
    return taskHandlers.stopTask(this, ctx, taskId);
  }

  backgroundTasks(
    ctx: ThreadCallContext,
    options?: { toolUseId?: string },
  ): Promise<ThreadTaskResult> {
    return taskHandlers.backgroundTasks(this, ctx, options);
  }

  // ── metaHandlers ──
  // セッションのタイトル・識別情報・side_question（脇道の質問）関連の操作。handlers/metaHandlers.ts へ委譲

  generateSessionTitle(
    ctx: ThreadCallContext,
    request: {
      sourceUserMessageId?: string;
      description?: string;
      persist?: boolean;
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<ThreadSessionTitleResult> {
    return metaHandlers.generateSessionTitle(this, ctx, request);
  }

  setSessionTitle(ctx: ThreadCallContext, title: string): Promise<void> {
    return metaHandlers.setSessionTitle(this, ctx, title);
  }

  getSessionIdentity(ctx: ThreadCallContext): Promise<Record<string, unknown>> {
    return metaHandlers.getSessionIdentity(this, ctx);
  }

  sideQuestion(
    ctx: ThreadCallContext,
    request: {
      question: string;
      history?: readonly unknown[];
      customContext?: Readonly<Record<string, string>>;
    },
  ): Promise<ThreadSideQuestionResult> {
    return metaHandlers.sideQuestion(this, ctx, request);
  }

  /** 当前会话自己的 MCP 视图；进程池按 sessionId 查不到时的兜底。 （このセッション自身の MCP ビュー。プロセスのプールで sessionId から見つからなかったときの代替） */
  getMcpClientManager(): SessionMcpManager | undefined {
    return this.config?.getMcpClientManager?.();
  }

  // ── initializeHandlers ──
  // initialize（ハンドシェイク）。handlers/initializeHandlers.ts へ委譲

  /**
   * 握手。八步顺序是硬的，逐条出处见 handlers/initializeHandlers.ts 的头注；回包出门
   * 之后的三步收尾经返回值的 `afterResponseSent` 交回宿主执行。
   *
   * 日本語
   * ハンドシェイク。8 ステップの順序は厳密で、各ステップの根拠は handlers/initializeHandlers.ts の冒頭コメントを参照。
   * 応答を送った後の 3 ステップの後処理は、戻り値の afterResponseSent を通じてホストに返して実行させる。
   */
  initialize(
    ctx: ThreadCallContext,
    declarations: ThreadSessionDeclarations,
  ): Promise<ThreadInitializeResult> {
    return initializeHandlers.initialize(this, ctx, declarations);
  }

// handlers/ 内部包视图：用方法而非字段快照暴露可变状态，保证取值时机一致。
// handlers/ 向けの内部ビュー: 可変な状態はフィールドのスナップショットではなくメソッドで公開し、値を取るタイミングを揃える。
// 【補足】get cwd() のような get アクセサは、呼び出し側からはプロパティとして読める（session.cwd）が中身はメソッド。

  get cwd(): string {
    return this.params.cwd;
  }

  get cliArgs(): CliArgs {
    return this.params.cliArgs;
  }

  /** 会话级中止信号。反向请求与长等待默认挂它。 （セッション単位の中断シグナル。逆方向リクエストや長い待ちはデフォルトでこれに紐づける） */
  get signal(): AbortSignal {
    return this.sessionAbort.signal;
  }

  /**
   * 当前打开的 SessionEnd 收尾窗口；未打开时是 null。宿主（SDKServer）的出站门禁
   * 每次放行前现读它——窗口只在 close() 的 fireEnd 期间打开，见 host/sessionEndCloseout.ts。
   *
   * 日本語
   * 現在開いている SessionEnd の後片付けウィンドウ。開いていなければ null。ホスト（SDKServer）の送信ゲートは、通すたびにこれを読み直す。
   * ウィンドウは close() の fireEnd の間だけ開く。host/sessionEndCloseout.ts を参照。
   */
  get sessionEndCloseoutView(): SessionEndCloseoutView | null {
    return this.sessionEndCloseout.view();
  }

  /** 会话独占的后台任务登记表；未装配时抛。 （セッション専有のバックグラウンドタスク登録表。組み立て前なら例外を投げる） */
  get taskRegistry(): TaskRegistry {
    return this.requireTaskRegistry();
  }

  // 【注意: 実装との差異】このコメントは MCP 制御面の説明だが、直下のメソッドは isTerminated()（セッションが終了済みかを返す）。
  // 【推測】メソッドの移動・削除の際にコメントだけ残ったもの。MCP ビューは getMcpClientManager() を参照。
  /** MCP 控制面；runner 装配好之前是 undefined（它要 config.getMcpClientManager()）。 （MCP の制御面。runner の組み立て前は undefined（config.getMcpClientManager() が必要なため）） */
  isTerminated(): boolean {
    return this.terminated;
  }

  /** 当前已装配的 runner；懒建，未建时回 null，不触发装配。 （現在組み立て済みの runner。遅延生成なので、未作成なら null を返し、組み立ては起動しない） */
  peekQueryRunner(): SessionQueryRunner | null {
    return this.runner;
  }

  /** 触发 runner 装配并等它就绪（memoized，失败可重试）。 （runner の組み立てを起動して準備完了を待つ（メモ化済み、失敗時は再試行可能）） */
  ensureQueryRunner(): Promise<SessionQueryRunner> {
    return this.getQueryRunner();
  }

  setInitialized(value: boolean): void {
    this.initialized = value;
  }

  getCurrentSettings(): LoadedSettings {
    return this.requireSettings();
  }

  setCurrentSettings(value: LoadedSettings): void {
    this.settings = value;
  }

  /** 懒建 bridge 判定器：命令面重载后调 `invalidate()`，下一次判定重建 service。 （bridge 判定器を遅延生成する: コマンド面を読み直した後は invalidate() を呼び、次の判定で service を作り直す） */
  private bridgeDecider(): SessionBridgeSlashDecider {
    if (!this.bridgeSlashDecider) {
      this.bridgeSlashDecider = new SessionBridgeSlashDecider(
        this.requireConfig(),
        this.sessionAbort.signal,
      );
    }
    return this.bridgeSlashDecider;
  }

  getPromptSuggestionsEnabled(): boolean {
    return this.promptSuggestionsEnabled;
  }

  setPromptSuggestionsEnabled(value: boolean): void {
    this.promptSuggestionsEnabled = value;
    if (!value && getPromptSuggestionFeatureConfig().forkEnabled) {
      this.runner?.cancelPromptSuggestion();
    }
  }

  isIndependentPlanModeControls(): boolean {
    return this.independentPlanModeControls;
  }

  setIndependentPlanModeControls(value: boolean): void {
    this.independentPlanModeControls = value;
  }

  /** 请求结束会话。等价于宿主调 `close()`，但由会话内部触发。 （セッションの終了を要求する。ホストが close() を呼ぶのと同じだが、セッション内部から起動される） */
  endSession(): void {
    void this.close();
  }

  /** 推理面就绪（绑 auth → 等目录可信 → 对齐模型），见 inferenceReadiness.ts。 （推論面の準備（認証を結び付け → ディレクトリの信頼を待つ → モデルを揃える）。inferenceReadiness.ts を参照） */
  ensureInferenceReady(): Promise<void> {
    return this.inference.ensure();
  }

  /** SessionStart hook：先确保 runner 装配好再跑一次，见 sessionHooks.ts。 （SessionStart フック: runner の組み立てを済ませてから 1 回実行する。sessionHooks.ts を参照） */
  ensureSessionStartHooks(): Promise<void> {
    return this.hooks.ensureStart();
  }

  /** 产出能力快照事件。握手回包之前、以及每轮提交之前各一次。 （機能スナップショットのイベントを出す。ハンドシェイクの応答前と、各ターンの送信前にそれぞれ 1 回） */
  emitInitSnapshot(): Promise<void> {
    return this.emitInitMessage();
  }

/**
 * 启动会话状态广播面；必须在 initialize 回包之后，否则命令目录会被再发一次变更。
 *
 * 日本語
 * セッション状態のブロードキャスト面を開始する。initialize の応答後でなければならない。そうしないとコマンド一覧の変更がもう一度送られてしまう。
 */
  startSessionBroadcast(
    declarations: ThreadSessionDeclarations,
    initialCommands: readonly unknown[],
  ): void {
    this.broadcast?.startAfterInitialize({
      declarations,
      initialCommands: initialCommands as never,
    });
  }
}

// 【補足】request_set_id を検証する: 1〜128 文字の文字列なら採用し、それ以外（型違い・空・長すぎ）は undefined として無視する。
function normalizeRequestSetId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    ? value
    : undefined;
}

// 【補足】戻り値の型 obj is ... は型ガード（type guard）。true を返した分岐では obj[key] が boolean として扱われる（Java にはない仕組み）。
/** 判断对象上的布尔属性。 （オブジェクトのブール型プロパティかどうかを判定する。） */
function isBooleanProp<K extends string>(
  obj: Record<string, unknown>,
  key: K,
): obj is Record<string, unknown> & Record<K, boolean> {
  const val = obj[key];
  return key in obj && typeof val === 'boolean';
}

/** catalog-ready initialize 的最短超时声明。 （catalog-ready initialize とみなす最短のタイムアウト宣言（120 秒）） */
const SDK_CATALOG_READY_INITIALIZE_MIN_TIMEOUT_MS = 120_000;

/** 后台子 Agent 事件泵的轮询间隔；与宿主 live projection 的轮询同量级。 （バックグラウンドのサブエージェントのイベントポンプのポーリング間隔。ホストのライブ投影のポーリングと同程度） */
const BACKGROUND_SUBAGENT_EVENT_PUMP_INTERVAL_MS = 250;

/**
 * `supportsCatalogReadyInitialize`：显式能力位，或宿主给出足够长的
 * `initializeTimeoutMs`。本会话只用它驱动完整运行时就绪。
 *
 * 日本語
 * supportsCatalogReadyInitialize の判定: 明示的な機能フラグがあるか、ホストが十分に長い initializeTimeoutMs を指定しているか。
 * このセッションでは完全なランタイムの準備を行うかどうかの判断にだけ使う。
 */
function supportsCatalogReadyInitialize(
  declarations: ThreadSessionDeclarations,
): boolean {
  if (declarations.supportsCatalogReadyInitialize === true) {
    return true;
  }
  const initializeTimeoutMs = declarations.initializeTimeoutMs;
  return (
    typeof initializeTimeoutMs === 'number' &&
    Number.isFinite(initializeTimeoutMs) &&
    initializeTimeoutMs >= SDK_CATALOG_READY_INITIALIZE_MIN_TIMEOUT_MS
  );
}

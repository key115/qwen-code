/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getLastApiPromptCancellation } from '@qwen-code/qwen-code-core/services/session-api-history.js';

import type {
  Config,
  ConfigInitializeOptions,
} from '@qwen-code/qwen-code-core/config/config.js';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { buildSessionRecoveryPlanFromApiHistory } from '@qwen-code/qwen-code-core/core/session-recovery.js';
import { TURN_INTERRUPTION_HISTORY_TAIL_COUNT } from '@qwen-code/qwen-code-core/core/turn-interruption.js';
import { computeInitialTurnFromHistory } from '@qwen-code/qwen-code-core/services/session-turn-state.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { StreamJsonInputReader } from './io/StreamJsonInputReader.js';
import { StreamJsonOutputAdapter } from './io/StreamJsonOutputAdapter.js';
import { ModSession } from '../services/mod-session.js';
import { waitForPendingMemoryTasks } from './memory-tasks.js';
import { cancelAndSettleWorkflowRuns } from './workflow-shutdown.js';
import { ControlContext } from './control/ControlContext.js';
import { ControlDispatcher } from './control/ControlDispatcher.js';
import { ControlService } from './control/ControlService.js';
import type {
  CLIMessage,
  CLIUserMessage,
  CLIControlRequest,
  CLIControlResponse,
  ControlCancelRequest,
} from './types.js';
import {
  isCLIUserMessage,
  isCLIAssistantMessage,
  isCLISystemMessage,
  isCLIResultMessage,
  isCLIPartialAssistantMessage,
  isControlRequest,
  isControlResponse,
  isControlCancel,
} from './types.js';
import { createMinimalSettings } from '../config/settings.js';
import { readHumanInputFromSdkMessage } from './sdk-human-input.js';
import type { LoadedSettings } from '../config/settings.js';
import {
  runNonInteractive,
  TurnInterruptedError,
} from '../nonInteractiveCli.js';
import {
  finalizeStartupProfile,
  profileCheckpoint,
} from '../utils/startupProfiler.js';
import {
  settleChatRecording,
  subscribeToHeadlessChatRecordingFailures,
} from './chat-recording-failure.js';

// 【補足】このファイルの役割: `--input-format stream-json` で起動された非対話セッション（SDK 連携モード）の本体。
// stdin から 1 行 1 JSON（NDJSON）のメッセージを読み続け、種類ごとに振り分ける常駐ループを提供する。
// - 制御メッセージ（control_request / control_response / control_cancel_request）は ControlDispatcher へ。
// - ユーザーメッセージはキューに積み、1 件ずつ runNonInteractive()（packages/cli/src/nonInteractiveCli.ts）で処理する。
// - モニター（Monitor ツール）の開始・通知やターン続行（continue_last_turn）も同じ作業キューで直列実行する。
// 最初のメッセージが control_request(initialize) なら「SDK モード」、ユーザーメッセージなら「ダイレクトモード」。
// 呼び出し元: packages/cli/src/llm.tsx（入力形式が stream-json のとき runNonInteractiveStreamJson() を動的 import して呼ぶ）。
// 出力は StreamJsonOutputAdapter（stdout へ NDJSON）、終了時は memory-tasks.ts / workflow-shutdown.ts で後片付けする。
const debugLogger = createDebugLogger('NON_INTERACTIVE_SESSION');
// 【補足】stdin の EOF 後、バックグラウンドのメモリタスク完了を待つ最大時間（ミリ秒）。drainAndShutdown() で使う。
const EOF_MEMORY_WAIT_TIMEOUT_MS = 5_000;

// 【補足】モニター開始（task_started system メッセージ）の通知待ちキューの要素。
interface MonitorStartedQueueItem {
  task_id: string;
  tool_use_id?: string;
  description: string;
}

// 【補足】モニター通知のキュー要素。displayText は SDK へ見せる表示用テキスト、modelText はモデルへ送る本文、
// sdkNotification は task_notification system メッセージとして SDK に送るメタ情報。
interface MonitorQueueItem {
  displayText: string;
  modelText: string;
  sdkNotification: {
    task_id: string;
    tool_use_id?: string;
    status: string;
  };
}

// 【補足】1 本の stream-json セッションを表すクラス（export されず、runNonInteractiveStreamJson() からのみ生成）。
// 主な状態:
// - userMessageQueue / monitorStartedQueue / monitorQueue / pendingContinueTurn: 直列に処理する作業キュー。
// - sessionAbortController: セッション全体の中断。activeTurnAbortController: 実行中ターンだけの中断（interrupt 用）。
// - memoryWaitStopController: ターン内のメモリタスク待機を EOF 時に打ち切るためのシグナル。
// - controlSystemEnabled: null=未判定、true=SDK モード（制御プレーンあり）、false=ダイレクトモード。
// - processingPromise: 作業キュー処理ループ（processPendingWork）が動作中ならその Promise。二重起動防止に使う。
class Session {
  private userMessageQueue: CLIUserMessage[] = [];
  private monitorStartedQueue: MonitorStartedQueueItem[] = [];
  private monitorQueue: MonitorQueueItem[] = [];
  private pendingContinueTurn: boolean = false;
  private continueTurnInProgress: boolean = false;
  private readonly sessionAbortController: AbortController;
  private readonly memoryWaitStopController = new AbortController();
  private activeTurnAbortController: AbortController | null = null;
  private config: Config;
  private sessionId: string;
  private promptIdCounter: number | null = null;
  private inputReader: StreamJsonInputReader;
  private outputAdapter: StreamJsonOutputAdapter;
  private readonly modSession?: ModSession;
  private controlContext: ControlContext | null = null;
  private dispatcher: ControlDispatcher | null = null;
  private controlService: ControlService | null = null;
  private controlSystemEnabled: boolean | null = null;
  private shutdownHandler: (() => void) | null = null;
  private initialPrompt: CLIUserMessage | null = null;
  private processingPromise: Promise<void> | null = null;
  private isShuttingDown: boolean = false;
  private configInitialized: boolean = false;
  private monitorNotificationsRegistered: boolean = false;
  private monitorRegistrationsRegistered: boolean = false;
  private settings: LoadedSettings;
  private readonly unsubscribeRecordingFailure: () => void;

  // Single initialization promise that resolves when session is ready for user messages.
  // Created lazily once initialization actually starts.
  //
  // 日本語
  // セッションがユーザーメッセージを受け付けられる状態になったときに resolve される、唯一の初期化 Promise。
  // 実際に初期化が始まった時点で遅延生成される。
  // 【補足】resolve / reject 関数をフィールドに保持し、別メソッド（completeInitialization / failInitialization）から
  // 外部的に完了させる（Java の CompletableFuture.complete() に近い使い方）。
  private initializationPromise: Promise<void> | null = null;
  private initializationResolve: (() => void) | null = null;
  private initializationReject: ((error: Error) => void) | null = null;

  constructor(
    config: Config,
    initialPrompt?: CLIUserMessage,
    settings: LoadedSettings = createMinimalSettings(),
  ) {
    this.config = config;
    this.settings = settings;
    this.sessionId = config.getSessionId();
    this.sessionAbortController = new AbortController();
    this.initialPrompt = initialPrompt ?? null;

    this.inputReader = new StreamJsonInputReader();
    this.outputAdapter = new StreamJsonOutputAdapter(
      config,
      config.getIncludePartialMessages(),
    );
    this.modSession = ModSession.create(config, settings, this.outputAdapter);
    this.unsubscribeRecordingFailure = subscribeToHeadlessChatRecordingFailures(
      config,
      this.outputAdapter,
    );

    this.setupSignalHandlers();
  }

  // 【補足】初期化 Promise がまだ無ければ作る。Promise の executor は同期実行されるので、
  // このメソッドを抜けた時点で initializationResolve / initializationReject は代入済み。
  private ensureInitializationPromise(): void {
    if (this.initializationPromise) {
      return;
    }
    this.initializationPromise = new Promise<void>((resolve, reject) => {
      this.initializationResolve = () => {
        resolve();
        this.initializationResolve = null;
        this.initializationReject = null;
      };
      this.initializationReject = (error: Error) => {
        reject(error);
        this.initializationResolve = null;
        this.initializationReject = null;
      };
    });
  }

  /**
   * Mints the next promptId for this process.
   *
   * The counter is seeded from the resumed transcript on first use. Without
   * that seed a `--resume`/`--continue` chain restarts at 1 every process and
   * re-mints promptIds the previous run already persisted, so one transcript
   * carries several turns under a single id: the key the rewind mapping from
   * #9466 anchors on (it fails closed to a positional walk when ids repeat),
   * and the `prompt_id` on persisted `ui_telemetry` records, which is what
   * the next resume reads back to seed from. Headless turns write no
   * file-history snapshots themselves, but one retained from an earlier
   * interactive turn outlives the conversation-only rewind that discarded its
   * turn, so this seed still reads `file_history_snapshot` ordinals — or the
   * replacement turn re-wears that identity (#11408).
   *
   * ACP seeds through this same helper (`primeTurnFromHistory`). Interactive
   * mode seeds too, but by its own inline count of resumed user turns
   * (`seedPromptCount` in AppContainer), which ignores the turns the
   * transcript actually claims.
   *
   * Seeding is lazy because resumed data only becomes authoritative after
   * `config.initialize()` re-reads the session file, which this class defers
   * until the first control request.
   *
   * 日本語
   * このプロセスで次に使う promptId を発行する。
   *
   * カウンターは初回使用時に、再開（resume）したトランスクリプトから初期値を取る。この初期化が無いと、
   * `--resume`/`--continue` で連鎖したプロセスが毎回 1 から数え直し、前回の実行が既に永続化した promptId を
   * 再発行してしまう。その結果 1 つのトランスクリプトで複数のターンが同じ ID を持つことになる。この ID は、
   * #9466 の巻き戻し（rewind）マッピングが基準にするキー（ID が重複すると安全側に倒して位置ベースの走査になる）であり、
   * 永続化された `ui_telemetry` レコードの `prompt_id` でもある（次回の再開時に初期値として読み戻されるのはこれ）。
   * Headless のターン自身はファイル履歴スナップショットを書かないが、以前の対話ターンで残されたスナップショットは、
   * 会話のみの巻き戻しでそのターンが捨てられた後も残る。そのため、この初期化は `file_history_snapshot` の
   * 序数も読む。そうしないと、置き換え後のターンがその ID を再び名乗ってしまう（#11408）。
   *
   * ACP も同じヘルパー（`primeTurnFromHistory`）で初期化する。対話モードも初期化するが、
   * 再開したユーザーターン数を独自にその場で数える方式（AppContainer の `seedPromptCount`）であり、
   * トランスクリプトが実際に主張しているターンは無視する。
   *
   * 初期化を遅延させるのは、再開データが正となるのは `config.initialize()` がセッションファイルを
   * 読み直した後であり、このクラスはそれを最初の制御リクエストまで遅らせるため。
   * 【補足】戻り値の形式は `<sessionId>########<連番>`。
   */
  private getNextPromptId(): string {
    if (this.promptIdCounter === null) {
      const records =
        this.config.getResumedSessionData?.()?.conversation.messages;
      this.promptIdCounter = records
        ? computeInitialTurnFromHistory(records, this.sessionId)
        : 0;
    }
    this.promptIdCounter++;
    return `${this.sessionId}########${this.promptIdCounter}`;
  }

  // 【補足】Config の初期化（ツール登録・MCP 接続など）を 1 回だけ行う。SDK モードでは initialize 制御リクエスト処理後、
  // ダイレクトモードでは最初のユーザーメッセージ受信時に呼ばれる。options には SDK MCP サーバーへの送信関数が入る。
  // 成功後にモニターのコールバック登録も行う。
  private async ensureConfigInitialized(
    options?: ConfigInitializeOptions,
  ): Promise<void> {
    if (this.configInitialized) {
      return;
    }

    debugLogger.debug('[Session] Initializing config');

    try {
      // llm.tsx has already emitted warnings known before stream-json
      // initialization starts. Keep that snapshot so only warnings produced
      // by the deferred initialize() call are written here.
      // 日本語
      // llm.tsx は stream-json の初期化開始前に判明していた警告を既に出力している。その時点のスナップショットを
      // 保持しておき、ここでは遅延実行した initialize() が新たに出した警告だけを書き出す。
      const emittedWarnings = new Set(this.config.getWarnings());
      // Bracket `config.initialize()` with the same profiler checkpoints
      // the non-stream-json branch in `llm.tsx` uses so the
      // `config_initialize_dur` derived phase shows up in stream-json
      // startup profiles. `profileCheckpoint` is a no-op when
      // `QWEN_CODE_PROFILE_STARTUP` is unset, so this adds zero overhead
      // off the profiling path. Without these, stream-json profiles read
      // as missing the initialize phase entirely, which made the MCP
      // discovery timings look like they happened "before init".
      //
      // 日本語
      // `llm.tsx` の非 stream-json 分岐と同じプロファイラーのチェックポイントで `config.initialize()` を挟み、
      // 派生フェーズ `config_initialize_dur` が stream-json の起動プロファイルにも現れるようにする。
      // `profileCheckpoint` は `QWEN_CODE_PROFILE_STARTUP` 未設定時は何もしないので、プロファイル取得時以外の
      // オーバーヘッドはゼロ。これが無いと stream-json のプロファイルでは initialize フェーズが丸ごと欠け、
      // MCP 探索の計測値が「init より前」に起きたように見えてしまっていた。
      profileCheckpoint('config_initialize_start');
      await this.config.initialize(options);
      profileCheckpoint('config_initialize_end');
      for (const warning of this.config.getWarnings()) {
        if (emittedWarnings.has(warning)) continue;
        emittedWarnings.add(warning);
        process.stderr.write(`${warning}\n`);
      }
      // Stream-json sessions feed prompts straight to the model after init.
      // Under progressive MCP availability `initialize()` returns before
      // MCP servers settle, so we must explicitly await discovery here —
      // otherwise the first prompt would see only built-in tools.
      // 日本語
      // stream-json セッションは初期化後すぐにプロンプトをモデルへ渡す。MCP を段階的に利用可能にする方式では
      // `initialize()` は MCP サーバーの準備完了前に戻るため、ここで明示的に探索完了を待つ必要がある。
      // そうしないと最初のプロンプトには組み込みツールしか見えない。
      await this.config.waitForMcpReady();
      // Surface MCP failures on stderr — same rationale as llm.tsx's
      // non-interactive branch: per-server errors are caught inside
      // `discoverAllMcpToolsIncremental` and never reach a TTY otherwise,
      // so a script using stream-json with broken MCP config would
      // silently run with only built-in tools.
      // Defensive against tests that pass a stubbed Config without
      // `getFailedMcpServerNames`.
      //
      // 日本語
      // MCP の失敗を stderr に出す。llm.tsx の非対話分岐と同じ理由: サーバーごとのエラーは
      // `discoverAllMcpToolsIncremental` 内で捕捉されて TTY には届かないため、MCP 設定が壊れたまま stream-json を
      // 使うスクリプトは、組み込みツールだけで黙って動き続けてしまう。
      // `getFailedMcpServerNames` を持たないスタブ Config を渡すテストに対する防御も兼ねる。
      const failedMcpServers =
        typeof this.config.getFailedMcpServerNames === 'function'
          ? this.config.getFailedMcpServerNames()
          : [];
      if (failedMcpServers.length > 0) {
        process.stderr.write(
          `Warning: MCP server(s) failed to start: ${failedMcpServers.join(', ')}. ` +
            `Continuing with built-in tools and any servers that did connect.\n`,
        );
      }
      // Finalize the startup profile here so `config_initialize_*` and the
      // MCP discovery events captured during init/discovery make it into
      // the on-disk profile. llm.tsx's stream-json branch deliberately
      // skips finalize because the profiler's `finalized` guard would
      // otherwise suppress every event emitted during the
      // `Session.ensureConfigInitialized` flow above.
      //
      // 日本語
      // ここで起動プロファイルを確定させ、`config_initialize_*` と、初期化・探索中に記録された MCP 探索イベントが
      // ディスク上のプロファイルに含まれるようにする。llm.tsx の stream-json 分岐は意図的に確定処理を飛ばしている。
      // そうしないとプロファイラーの `finalized` ガードにより、上の `Session.ensureConfigInitialized` の流れで
      // 出たイベントがすべて捨てられてしまうため。
      finalizeStartupProfile(this.config.getSessionId());
      this.configInitialized = true;
      this.registerMonitorRegistrations();
      this.registerMonitorNotifications();
    } catch (error) {
      debugLogger.error('[Session] Failed to initialize config:', error);
      throw error;
    }
  }

  // 【補足】MonitorRegistry（Monitor ツールで起動した監視プロセスの登録簿）に通知コールバックを登録する。
  // 通知はすぐには処理せず monitorQueue に積み、作業キューで「通知ターン」としてモデルに送る。
  // running 状態の通知は、登録簿上でまだ running のものだけを受け付ける（停止済みモニターの遅延通知を捨てる）。
  private registerMonitorNotifications(): void {
    if (this.monitorNotificationsRegistered) {
      return;
    }

    const registry = this.config.getMonitorRegistry();
    registry.setNotificationCallback((displayText, modelText, meta) => {
      if (this.isShuttingDown || this.sessionAbortController.signal.aborted) {
        return;
      }
      if (meta.status === 'running' && typeof registry.get === 'function') {
        const entry = registry.get(meta.monitorId);
        if (!entry || entry.status !== 'running') return;
      }
      this.enqueueMonitorNotification({
        displayText,
        modelText,
        sdkNotification: {
          task_id: meta.monitorId,
          tool_use_id: meta.toolUseId,
          status: meta.status,
        },
      });
    });
    this.monitorNotificationsRegistered = true;
  }

  // 【補足】モニター新規登録時のコールバックを登録する。monitorStartedQueue に積み、
  // processPendingWork() で task_started の system メッセージとして SDK に通知する。
  private registerMonitorRegistrations(): void {
    if (this.monitorRegistrationsRegistered) {
      return;
    }

    const registry = this.config.getMonitorRegistry();
    registry.setRegisterCallback((entry) => {
      if (this.isShuttingDown || this.sessionAbortController.signal.aborted) {
        return;
      }
      this.enqueueMonitorStarted({
        task_id: entry.monitorId,
        tool_use_id: entry.toolUseId,
        description: entry.description,
      });
    });
    this.monitorRegistrationsRegistered = true;
  }

  /**
   * Mark initialization as complete
   * （初期化を完了としてマークする）
   */
  private completeInitialization(): void {
    if (this.initializationResolve) {
      debugLogger.debug('[Session] Initialization complete');
      this.initializationResolve();
      this.initializationResolve = null;
      this.initializationReject = null;
    }
  }

  /**
   * Mark initialization as failed
   * （初期化を失敗としてマークする）
   */
  private failInitialization(error: Error): void {
    if (this.initializationReject) {
      debugLogger.error('[Session] Initialization failed:', error);
      this.initializationReject(error);
      this.initializationResolve = null;
      this.initializationReject = null;
    }
  }

  /**
   * Wait for session to be ready for user messages
   * （セッションがユーザーメッセージを受け付け可能になるまで待つ）
   * 【補足】初期化がまだ始まっていない（Promise 未生成）ならすぐ戻る。初期化失敗時は reject が伝播する。
   */
  private async waitForInitialization(): Promise<void> {
    if (!this.initializationPromise) {
      return;
    }
    await this.initializationPromise;
  }

  // 【補足】制御プレーン一式（ControlContext / ControlDispatcher / ControlService）を遅延生成する。
  // ControlContext にはターン中断（onInterrupt）や continue_last_turn 受付のコールバックを渡し、
  // コントローラー側からこのクラスの状態を操作できるようにしている。
  private ensureControlSystem(): void {
    if (this.controlContext && this.dispatcher && this.controlService) {
      return;
    }
    this.controlContext = new ControlContext({
      config: this.config,
      streamJson: this.outputAdapter,
      sessionId: this.sessionId,
      abortSignal: this.sessionAbortController.signal,
      getActiveTurnAbortSignal: () => this.activeTurnAbortController?.signal,
      settings: this.settings,
      permissionMode: this.config.getApprovalMode(),
      waitForInitialization: () => this.waitForInitialization(),
      onInterrupt: () => this.handleInterrupt(),
      onContinueLastTurn: () => this.requestContinueLastTurn(),
    });
    this.dispatcher = new ControlDispatcher(this.controlContext);
    this.controlService = new ControlService(
      this.controlContext,
      this.dispatcher,
    );
  }

  // 【補足】SDK モード（controlSystemEnabled === true）のときだけディスパッチャーを返す。ダイレクトモードでは null。
  private getDispatcher(): ControlDispatcher | null {
    if (this.controlSystemEnabled !== true) {
      return null;
    }
    if (!this.dispatcher) {
      this.ensureControlSystem();
    }
    return this.dispatcher;
  }

  /**
   * Handle the first message to determine session mode (SDK vs direct).
   * This is synchronous from the message loop's perspective - it starts
   * async work but does not return a promise that the loop awaits.
   *
   * The initialization completes asynchronously and resolves initializationPromise
   * when ready for user messages.
   *
   * 日本語
   * 最初のメッセージを処理してセッションのモード（SDK かダイレクトか）を決める。
   * メッセージループから見ると同期的な処理であり、非同期処理を開始はするが、ループが await する Promise は返さない。
   *
   * 初期化は非同期に完了し、ユーザーメッセージを受け付け可能になった時点で initializationPromise を resolve する。
   * 【補足】判定: initialize の control_request → SDK モード / ユーザーメッセージ → ダイレクトモード /
   * それ以外 → 制御プレーン無効（メッセージ自体は捨てる）。initialize 以外の control_request が最初に来た場合は
   * SDK モードにはなるが、その要求自体は無視される。
   */
  private handleFirstMessage(
    message:
      | CLIMessage
      | CLIControlRequest
      | CLIControlResponse
      | ControlCancelRequest,
  ): void {
    if (isControlRequest(message)) {
      const request = message as CLIControlRequest;
      this.controlSystemEnabled = true;
      this.ensureControlSystem();

      if (request.request.subtype === 'initialize') {
        // Start SDK mode initialization (fire-and-forget from loop perspective)
        // SDK モードの初期化を開始する（ループから見ると投げっぱなし（fire-and-forget））
        // 【補足】`void` 演算子は「Promise を意図的に await しない」ことを示し、lint の floating promise 警告を避ける。
        void this.initializeSdkMode(request);
        return;
      }

      debugLogger.debug(
        '[Session] Ignoring non-initialize control request during initialization',
      );
      return;
    }

    if (isCLIUserMessage(message)) {
      this.controlSystemEnabled = false;
      // Start direct mode initialization (fire-and-forget from loop perspective)
      // ダイレクトモードの初期化を開始する（ループから見ると投げっぱなし）
      void this.initializeDirectMode(message as CLIUserMessage);
      return;
    }

    this.controlSystemEnabled = false;
  }

  /**
   * SDK mode initialization flow
   * Dispatches initialize request and initializes config with MCP support
   *
   * 日本語
   * SDK モードの初期化フロー。
   * initialize リクエストをディスパッチし、MCP サポート付きで Config を初期化する。
   */
  private async initializeSdkMode(request: CLIControlRequest): Promise<void> {
    this.ensureInitializationPromise();
    try {
      // Dispatch the initialize request first
      // This registers SDK MCP servers in the control context
      //
      // 日本語
      // まず initialize リクエストをディスパッチする。
      // これにより SDK MCP サーバーが制御コンテキストに登録される。
      await this.dispatcher?.dispatch(request, true);

      // Get sendSdkMcpMessage callback from SdkMcpController
      // This callback is used by McpClientManager to send MCP messages
      // from CLI MCP clients to SDK MCP servers via the control plane
      //
      // 日本語
      // SdkMcpController から sendSdkMcpMessage コールバックを取得する。
      // このコールバックは McpClientManager が、CLI 側の MCP クライアントから SDK 側の MCP サーバーへ
      // 制御プレーン経由で MCP メッセージを送るのに使う。
      const sendSdkMcpMessage =
        this.dispatcher?.sdkMcpController.createSendSdkMcpMessage();

      // Initialize config with SDK MCP message support
      // SDK MCP メッセージのサポート付きで Config を初期化する
      await this.ensureConfigInitialized({ sendSdkMcpMessage });

      // Initialization complete!
      // 初期化が完了した
      this.completeInitialization();
    } catch (error) {
      debugLogger.error('[Session] SDK mode initialization failed:', error);
      this.failInitialization(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  /**
   * Direct mode initialization flow
   * Enqueues the first user message, then initializes config
   *
   * 日本語
   * ダイレクトモードの初期化フロー。
   * 最初のユーザーメッセージをキューに積み、その後 Config を初期化する。
   */
  private async initializeDirectMode(
    userMessage: CLIUserMessage,
  ): Promise<void> {
    this.ensureInitializationPromise();
    try {
      // Enqueue the first user message before awaiting initialization. Any
      // message that arrives while config is still initializing is enqueued by
      // the read loop, so waiting here would let it overtake this one and run
      // first. processUserMessage awaits initialization before touching
      // config, so enqueuing early cannot start work too soon.
      //
      // 日本語
      // 初期化を待つ前に最初のユーザーメッセージをキューに積む。Config の初期化中に届いたメッセージは
      // 読み取りループがキューに積むため、ここで待ってしまうとそれらが先に積まれ、この最初のメッセージを追い越して
      // 先に実行されてしまう。processUserMessage は Config に触れる前に初期化完了を待つので、
      // 早めに積んでも処理が早すぎるタイミングで始まることはない。
      this.enqueueUserMessage(userMessage);

      // Initialize config
      // Config を初期化する
      await this.ensureConfigInitialized();

      // Initialization complete!
      // 初期化が完了した
      this.completeInitialization();
    } catch (error) {
      debugLogger.error('[Session] Direct mode initialization failed:', error);
      this.failInitialization(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  }

  /**
   * Handle control request asynchronously (fire-and-forget from main loop).
   * Errors are handled internally.
   *
   * 日本語
   * 制御リクエストを非同期に処理する（メインループからは投げっぱなし）。エラーは内部で処理する。
   * 【補足】初期化中（initializationResolve が残っている）に 2 回目の initialize が来たらエラー応答を返す。
   * 初期化後の initialize は初期化完了を待ってからディスパッチし、初期化失敗ならエラー応答を返す。
   */
  private handleControlRequestAsync(request: CLIControlRequest): void {
    const dispatcher = this.getDispatcher();
    if (!dispatcher) {
      debugLogger.warn('[Session] Control system not enabled');
      return;
    }

    if (
      request.request.subtype === 'initialize' &&
      this.initializationResolve !== null
    ) {
      this.outputAdapter.send({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: request.request_id,
          error: 'Session initialization is in progress. Try again when ready.',
        },
      });
      return;
    }

    // Fire-and-forget: dispatch runs concurrently
    // The dispatcher's pendingIncomingRequests tracks completion
    //
    // 日本語
    // 投げっぱなし: ディスパッチは並行して実行される。
    // 完了はディスパッチャーの pendingIncomingRequests が追跡する（終了時に waitForAllPendingWork() で待つ）。
    // 【補足】`(async () => { ... })()` は即時実行の非同期関数（IIFE）。
    void (async () => {
      if (request.request.subtype === 'initialize') {
        try {
          await this.waitForInitialization();
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.outputAdapter.send({
            type: 'control_response',
            response: {
              subtype: 'error',
              request_id: request.request_id,
              error: `Session initialization failed: ${message}`,
            },
          });
          return;
        }
      }
      await dispatcher.dispatch(request);
    })().catch((error) => {
      debugLogger.error('[Session] Control request dispatch error:', error);
      // Error response is already sent by dispatcher.dispatch()
      // エラー応答は dispatcher.dispatch() 側で送信済み
    });
  }

  /**
   * Handle control response - MUST be synchronous
   * This resolves pending outgoing requests, breaking the deadlock cycle.
   *
   * 日本語
   * 制御レスポンスを処理する。必ず同期的に行うこと。
   * これにより、CLI から送信して応答待ちになっているリクエストが解決され、デッドロックの循環を断ち切る。
   * 【補足】例: CLI → SDK へ can_use_tool を送ってツール実行が待機中のとき、その応答をループが即座に処理しないと
   * ターンが永遠に進まない。
   */
  private handleControlResponse(response: CLIControlResponse): void {
    const dispatcher = this.getDispatcher();
    if (!dispatcher) {
      return;
    }

    dispatcher.handleControlResponse(response);
  }

  // 【補足】control_cancel_request を受け、該当 request_id の処理中リクエストを取り消す。
  private handleControlCancel(cancelRequest: ControlCancelRequest): void {
    const dispatcher = this.getDispatcher();
    if (!dispatcher) {
      return;
    }

    dispatcher.handleCancel(cancelRequest.request_id);
  }

  // 【補足】キューから取り出したユーザーメッセージ 1 件を 1 ターンとして実行する（processPendingWork() から呼ばれる）。
  // 1. テキスト化（extractUserMessageText）、テキスト以外のブロックの分離（splitUserMessageBlocks）、
  //    人間入力の判定（readHumanInputFromSdkMessage）。テキストが空なら何もしない。
  // 2. 初期化完了を待ち、promptId を発行し、ターン用 AbortController を用意する。
  // 3. runNonInteractive() に共通の出力アダプター・制御サービスを渡して実行する。
  //    `...(cond ? { x } : {})` は条件付きでプロパティを追加するスプレッド構文。
  // 4. 例外はログのみ（エラー result の出力は runNonInteractive 側で行われる【推測】）。最後にターンを終了する。
  private async processUserMessage(userMessage: CLIUserMessage): Promise<void> {
    const input = extractUserMessageText(userMessage);
    const promptParts = splitUserMessageBlocks(userMessage);
    const humanInput = readHumanInputFromSdkMessage(userMessage);
    if (!input) {
      debugLogger.debug('[Session] No text content in user message');
      return;
    }

    // Wait for initialization to complete before processing user messages
    // ユーザーメッセージを処理する前に初期化の完了を待つ
    await this.waitForInitialization();

    const promptId = this.getNextPromptId();
    const turnAbortController = this.startTurn();

    try {
      await runNonInteractive(this.config, this.settings, input, promptId, {
        ...(humanInput ? { humanInput } : {}),
        ...(promptParts ? { promptParts } : {}),
        ...(isToolMessage(userMessage) ? { fromTool: true } : {}),
        modSession: this.modSession,
        abortController: turnAbortController,
        memoryWaitStopSignal: this.memoryWaitStopController.signal,
        adapter: this.outputAdapter,
        controlService: this.controlService ?? undefined,
        captureMonitorNotifications: false,
        captureMonitorRegistrations: false,
        recoverableCancellation: true,
      });
    } catch (error) {
      debugLogger.error('[Session] Query execution error:', error);
    } finally {
      this.finishTurn(turnAbortController);
    }
  }

  /**
   * Handle a continue_last_turn control request: classify the last turn
   * from chat history and, when it was interrupted, schedule a
   * continuation turn on the work queue. Returns the control reply
   * payload; the continuation itself runs serialized with user messages.
   *
   * 日本語
   * continue_last_turn 制御リクエストを処理する。チャット履歴から最後のターンを分類し、中断されていた場合は
   * 作業キューに続行ターンを予約する。戻り値は制御応答のペイロード。続行ターン自体はユーザーメッセージと直列に実行される。
   * 【補足】ControlContext の onContinueLastTurn として登録され、制御コントローラーから呼ばれる。
   * 拒否条件: 終了処理中 / LLM クライアント未初期化 / 中断ターンが無い / 既に続行ターンが予約・実行中。
   * interruption は 'interrupted_prompt'（ユーザー入力後、モデル応答の完了前に停止）か
   * 'interrupted_turn'（ツール実行中に停止）。分類は packages/core/src/core/session-recovery.ts。
   */
  private async requestContinueLastTurn(): Promise<Record<string, unknown>> {
    await this.waitForInitialization();

    if (this.isShuttingDown || this.sessionAbortController.signal.aborted) {
      debugLogger.debug(
        '[Session] continue_last_turn rejected: session is shutting down',
      );
      return { accepted: false, interruption: 'none' };
    }

    const llmClient = this.config.getLlmClient();
    if (!llmClient || !llmClient.isInitialized()) {
      debugLogger.debug(
        '[Session] continue_last_turn rejected: gemini client is not ready',
      );
      return { accepted: false, interruption: 'none' };
    }

    const chat = llmClient.getChat();
    const historyTail =
      chat.getHistoryForRecovery?.(TURN_INTERRUPTION_HISTORY_TAIL_COUNT) ??
      chat.getHistoryTailShallow?.(TURN_INTERRUPTION_HISTORY_TAIL_COUNT) ??
      chat.getHistoryTail(TURN_INTERRUPTION_HISTORY_TAIL_COUNT);
    const cancellation = getLastApiPromptCancellation(
      chat.getHistoryShallow(),
      await this.config.getChatRecordingService()!.readActiveTranscriptChain(),
    );
    const recoveryPlan = buildSessionRecoveryPlanFromApiHistory({
      sessionId: this.sessionId,
      apiHistory: cancellation ? [] : historyTail,
      completedToolCallIds: chat.getCompletedToolCallIds?.(),
    });
    debugLogger.info('[Session] requestContinueLastTurn recovery', {
      sessionId: this.sessionId,
      kind: recoveryPlan.kind,
    });
    if (!recoveryPlan.continuation) {
      debugLogger.debug(
        '[Session] continue_last_turn rejected: no interrupted turn',
      );
      return { accepted: false, interruption: 'none' };
    }
    const interruption =
      recoveryPlan.kind === 'interrupted_prompt'
        ? 'interrupted_prompt'
        : 'interrupted_turn';
    if (this.pendingContinueTurn || this.continueTurnInProgress) {
      debugLogger.debug(
        '[Session] continue_last_turn rejected: continuation already pending',
        { kind: recoveryPlan.kind },
      );
      return { accepted: false, interruption };
    }

    this.pendingContinueTurn = true;
    this.ensureProcessingStarted();
    debugLogger.info('[Session] continue_last_turn accepted', {
      sessionId: this.sessionId,
      kind: recoveryPlan.kind,
    });
    return { accepted: true, interruption };
  }

  /**
   * Run a scheduled continuation turn. The authoritative interruption
   * re-detection happens inside runNonInteractive (history may have moved
   * since the request was accepted); a turn that became clean by then is
   * a no-op result message.
   *
   * 日本語
   * 予約された続行ターンを実行する。中断状態の最終的な再判定は runNonInteractive 内で行われる
   * （リクエスト受理後に履歴が変わっている可能性があるため）。その時点で中断状態が解消されていたターンは、
   * 何もしない result メッセージになる。
   * 【補足】入力テキストは空文字で、continueInterrupted: true により履歴の続きから再開させる。
   */
  private async processContinueTurn(): Promise<void> {
    this.continueTurnInProgress = true;
    let resultAlreadyEmitted = false;
    let turnAbortController: AbortController | null = null;
    try {
      await this.waitForInitialization();

      const promptId = this.getNextPromptId();
      turnAbortController = this.startTurn();
      await runNonInteractive(this.config, this.settings, '', promptId, {
        modSession: this.modSession,
        abortController: turnAbortController,
        memoryWaitStopSignal: this.memoryWaitStopController.signal,
        adapter: this.outputAdapter,
        controlService: this.controlService ?? undefined,
        continueInterrupted: true,
        captureMonitorNotifications: false,
        captureMonitorRegistrations: false,
        recoverableCancellation: true,
        onResultEmitted: () => {
          resultAlreadyEmitted = true;
        },
      });
    } catch (error) {
      debugLogger.error('[Session] Continue turn execution error:', error);
      const message = error instanceof Error ? error.message : String(error);
      if (resultAlreadyEmitted) {
        // A result was already flushed before the failure, so we can't emit a
        // terminal error result without breaking the one-result contract.
        // Surface a structured diagnostic instead of a silent stop so SDK
        // consumers still see that the continuation failed mid-stream.
        //
        // 日本語
        // 失敗の前に result が既に出力されているため、「result は 1 ターンに 1 つ」という約束を破らずに
        // 終端のエラー result を出すことはできない。黙って止まる代わりに構造化された診断（system メッセージ）を出し、
        // SDK 利用側が続行がストリーム途中で失敗したことを把握できるようにする。
        this.outputAdapter.emitSystemMessage('continue_turn_failed', {
          error: message,
        });
        return;
      }
      throw new Error(`Continue turn failed: ${message}`, { cause: error });
    } finally {
      if (turnAbortController) {
        this.finishTurn(turnAbortController);
      }
      this.continueTurnInProgress = false;
    }
  }

  // 【補足】溜まったモニター通知をまとめて 1 回の「通知ターン」としてモデルへ送る。
  // 1. キャンセル済みモニターの running 通知を除外する。
  // 2. 各通知を user メッセージ（表示用）と task_notification system メッセージとして SDK に出力する。
  // 3. modelText を連結し、SendMessageType.Notification として runNonInteractive() を実行する。
  private async processMonitorNotificationBatch(
    batch: MonitorQueueItem[],
  ): Promise<void> {
    await this.waitForInitialization();

    batch = batch.filter((item) => {
      if (item.sdkNotification.status !== 'running') {
        return true;
      }
      return (
        this.config.getMonitorRegistry().get(item.sdkNotification.task_id)
          ?.status !== 'cancelled'
      );
    });
    if (batch.length === 0) {
      return;
    }

    for (const item of batch) {
      this.outputAdapter.emitUserMessage([{ text: item.displayText }]);
      this.outputAdapter.emitSystemMessage(
        'task_notification',
        item.sdkNotification,
      );
    }

    const combinedModelText = batch.map((n) => n.modelText).join('\n\n');
    const combinedDisplayText = batch.map((n) => n.displayText).join('; ');

    const promptId = this.getNextPromptId();
    const turnAbortController = this.startTurn();
    try {
      await runNonInteractive(
        this.config,
        this.settings,
        combinedModelText,
        promptId,
        {
          modSession: this.modSession,
          abortController: turnAbortController,
          memoryWaitStopSignal: this.memoryWaitStopController.signal,
          adapter: this.outputAdapter,
          controlService: this.controlService ?? undefined,
          sendMessageType: SendMessageType.Notification,
          notificationDisplayText: combinedDisplayText,
          captureMonitorNotifications: false,
          captureMonitorRegistrations: false,
          recoverableCancellation: true,
        },
      );
    } finally {
      this.finishTurn(turnAbortController);
    }
  }

  // 【補足】作業キューを直列に処理するループ。優先順位は
  // 続行ターン（pendingContinueTurn）→ ユーザーメッセージ → モニター開始通知 → モニター通知バッチ。
  // 各処理の例外はエラー result として SDK に通知し、ループ自体は継続する。終了処理中・中断時はループを抜ける。
  private async processPendingWork(): Promise<void> {
    if (this.isShuttingDown || this.sessionAbortController.signal.aborted) {
      return;
    }

    while (
      (this.pendingContinueTurn ||
        this.userMessageQueue.length > 0 ||
        this.monitorStartedQueue.length > 0 ||
        this.monitorQueue.length > 0) &&
      !this.isShuttingDown &&
      !this.sessionAbortController.signal.aborted
    ) {
      if (this.pendingContinueTurn) {
        this.pendingContinueTurn = false;
        try {
          await this.processContinueTurn();
        } catch (error) {
          debugLogger.error('[Session] Error processing continue turn:', error);
          await this.emitErrorResult(error);
        }
        continue;
      }

      if (this.userMessageQueue.length > 0) {
        const userMessage = this.userMessageQueue.shift()!;
        try {
          await this.processUserMessage(userMessage);
        } catch (error) {
          debugLogger.error('[Session] Error processing user message:', error);
          await this.emitErrorResult(error);
        }
        continue;
      }

      const started = this.monitorStartedQueue.shift();
      if (started) {
        this.outputAdapter.emitSystemMessage('task_started', started);
        continue;
      }

      if (this.monitorQueue.length === 0) {
        continue;
      }
      const batch = this.monitorQueue.splice(0);
      try {
        await this.processMonitorNotificationBatch(batch);
      } catch (error) {
        debugLogger.error(
          '[Session] Error processing monitor notification batch:',
          error,
        );
        await this.emitErrorResult(error);
      }
    }
  }

  private enqueueUserMessage(userMessage: CLIUserMessage): void {
    this.userMessageQueue.push(userMessage);
    this.ensureProcessingStarted();
  }

  private enqueueMonitorStarted(started: MonitorStartedQueueItem): void {
    this.monitorStartedQueue.push(started);
    this.ensureProcessingStarted();
  }

  private enqueueMonitorNotification(notification: MonitorQueueItem): void {
    this.monitorQueue.push(notification);
    this.ensureProcessingStarted();
  }

  // 【補足】作業キュー処理ループが動いていなければ起動する。ループ終了時（finally）に、
  // 終了判定とキュー投入のすれ違いで残った作業があれば再起動する（取りこぼし防止）。
  private ensureProcessingStarted(): void {
    if (this.processingPromise) {
      return;
    }

    this.processingPromise = this.processPendingWork().finally(() => {
      this.processingPromise = null;
      if (
        (this.pendingContinueTurn ||
          this.userMessageQueue.length > 0 ||
          this.monitorStartedQueue.length > 0 ||
          this.monitorQueue.length > 0) &&
        !this.isShuttingDown &&
        !this.sessionAbortController.signal.aborted
      ) {
        this.ensureProcessingStarted();
      }
    });
  }

  // 【補足】エラーを is_error な result メッセージとして SDK に出力する。先にチャット記録の flush を最大 2 秒待つ
  // （finalize: false なのでレコーダーは確定させない）。
  private async emitErrorResult(
    error: unknown,
    numTurns: number = 0,
    durationMs: number = 0,
    apiDurationMs: number = 0,
  ): Promise<void> {
    await settleChatRecording(this.config, { finalize: false });
    const message = error instanceof Error ? error.message : String(error);
    this.outputAdapter.emitResult({
      isError: true,
      errorMessage: message,
      durationMs,
      apiDurationMs,
      numTurns,
      usage: undefined,
    });
  }

  // 【補足】interrupt 制御リクエストで呼ばれる。実行中ターンだけを TurnInterruptedError 付きで中断し、セッションは継続する。
  private handleInterrupt(): void {
    debugLogger.info('[Session] Interrupt requested');
    this.activeTurnAbortController?.abort(new TurnInterruptedError());
  }

  // 【補足】ターン用の AbortController を作り、実行中ターンとして記録する。セッションが既に中断済みなら最初から中断状態にする。
  private startTurn(): AbortController {
    const controller = new AbortController();
    if (this.sessionAbortController.signal.aborted) {
      controller.abort(this.sessionAbortController.signal.reason);
    }
    this.activeTurnAbortController = controller;
    return controller;
  }

  // 【補足】ターン終了。別のターンが既に始まっていた場合に誤って消さないよう、同一のコントローラーのときだけクリアする。
  private finishTurn(controller: AbortController): void {
    if (this.activeTurnAbortController === controller) {
      this.activeTurnAbortController = null;
    }
  }

  private abortSession(): void {
    this.activeTurnAbortController?.abort();
    this.sessionAbortController.abort();
  }

  // 【補足】SIGINT（Ctrl+C）/ SIGTERM を受けたら終了中フラグを立ててセッション全体を中断する。
  // 解除は run() の finally から呼ばれる cleanupSignalHandlers() で行う。
  private setupSignalHandlers(): void {
    this.shutdownHandler = () => {
      debugLogger.info('[Session] Shutdown signal received');
      this.isShuttingDown = true;
      this.abortSession();
    };

    process.on('SIGINT', this.shutdownHandler);
    process.on('SIGTERM', this.shutdownHandler);
  }

  /**
   * Wait for all pending work to complete before shutdown
   * （終了前に、保留中のすべての作業の完了を待つ）
   */
  private async waitForAllPendingWork(): Promise<void> {
    // 1. Wait for initialization to complete (or fail)
    // 1. 初期化の完了（または失敗）を待つ
    try {
      await this.waitForInitialization();
    } catch (error) {
      debugLogger.error(
        '[Session] Initialization error during shutdown:',
        error,
      );
    }

    // 2. Wait for all control request handlers using dispatcher's tracking
    // 2. ディスパッチャーの追跡情報を使い、すべての制御リクエストハンドラーの完了を待つ
    if (this.dispatcher) {
      const pendingCount = this.dispatcher.getPendingIncomingRequestCount();
      if (pendingCount > 0) {
        debugLogger.debug(
          `[Session] Waiting for ${pendingCount} pending control request handlers`,
        );
      }
      await this.dispatcher.waitForPendingIncomingRequests();
    }

    // 3. Wait for user message processing queue
    // 3. ユーザーメッセージ処理キューを待つ
    // 【補足】while にしているのは、待っている間に ensureProcessingStarted() がループを再起動し、
    // processingPromise が新しい Promise に差し替わる場合があるため。
    while (this.processingPromise) {
      debugLogger.debug('[Session] Waiting for user message processing');
      try {
        await this.processingPromise;
      } catch (error) {
        debugLogger.error('[Session] Error in user message processing:', error);
      }
    }

    // 4. A continuation accepted before shutdown may never have run: the work
    // loop's `!isShuttingDown` guard skips it once shutdown begins, so an SDK
    // consumer that received `{ accepted: true }` would wait forever. Emit a
    // terminal error result so it learns the continuation was abandoned.
    //
    // 日本語
    // 4. 終了前に受理された続行ターンは一度も実行されないことがある。終了処理が始まると作業ループの
    // `!isShuttingDown` ガードによりスキップされるため、`{ accepted: true }` を受け取った SDK 利用側は永遠に待つことになる。
    // 終端のエラー result を出し、続行が放棄されたことを知らせる。
    if (this.pendingContinueTurn) {
      this.pendingContinueTurn = false;
      await this.emitErrorResult(
        new Error('Continuation abandoned: session shut down before it ran'),
      );
    }
  }

  // 【補足】エラー時の即時終了。セッションを中断し、バックグラウンドタスクを止めてから保留作業の後始末を待つ。
  // 呼び出し元: run() の catch。正常な EOF 時は drainAndShutdown() を使う。
  private async shutdown(): Promise<void> {
    debugLogger.debug('[Session] Shutting down');

    this.isShuttingDown = true;
    this.abortSession();
    this.abortTaskRegistries();
    this.stopMonitorCallbacks();

    // Wait for all pending work
    // 保留中のすべての作業を待つ
    // 【補足】待機中に新たに登録されたバックグラウンドタスクも止めるため、abortTaskRegistries() をもう一度呼ぶ【推測】。
    await this.waitForAllPendingWork();
    this.abortTaskRegistries();

    this.finishShutdown();
  }

  // 【補足】stdin の EOF（正常終了）時の終了処理。セッションを即座に中断せず、キュー済みの作業を最後まで処理してから、
  // メモリタスクに最大 EOF_MEMORY_WAIT_TIMEOUT_MS の猶予を与えて終了する。
  private async drainAndShutdown(): Promise<void> {
    debugLogger.debug('[Session] Draining pending work before shutdown');

    // The EOF window must bound the memory wait, never the foreground work
    // still queued at EOF. An absolute deadline armed here would be spent
    // by that work itself, and every memory wait beginning after it would
    // enter an already-aborted signal and wait nothing, so the retained
    // tasks never get their window (R7-1). Release the in-turn waits now —
    // stopping a wait does not cancel its tasks — and give the final
    // retained-memory drain its own fresh bounded window below.
    //
    // 日本語
    // EOF の猶予時間で制限すべきはメモリタスクの待機であって、EOF 時点でまだキューに残っている前面の作業ではない。
    // ここで絶対的な期限を設定すると、その作業自体に時間を使い切られてしまい、その後に始まるメモリ待機はすべて
    // 既に中断済みのシグナルで開始され何も待たなくなる。結果として残されたタスクには猶予が与えられない（R7-1）。
    // そこで、ターン内の待機は今すぐ解放し（待機をやめてもタスク自体はキャンセルされない）、
    // 最後の残存メモリタスクの待機には、下で新たに専用の上限付き猶予を与える。
    this.memoryWaitStopController.abort();
    // Abort monitors and stop callbacks first, then drain anything already
    // queued so EOF does not remain coupled to monitor process lifetime.
    // 日本語
    // まずモニターを中断してコールバックを止め、その後で既にキューにあるものを処理し切る。
    // これにより EOF での終了がモニタープロセスの生存期間に縛られないようにする。
    this.abortTaskRegistries();
    this.stopMonitorCallbacks();
    await this.waitForAllPendingWork();
    try {
      if (
        this.configInitialized &&
        !this.sessionAbortController.signal.aborted
      ) {
        const client = this.config.getLlmClient();
        if (client) {
          const finalMemoryWindow = new AbortController();
          const finalMemoryWindowTimer = setTimeout(
            () => finalMemoryWindow.abort(),
            EOF_MEMORY_WAIT_TIMEOUT_MS,
          );
          try {
            await waitForPendingMemoryTasks(
              client,
              this.sessionAbortController.signal,
              finalMemoryWindow.signal,
            );
          } finally {
            clearTimeout(finalMemoryWindowTimer);
          }
        }
      }
    } catch (error) {
      // 【補足】セッション中断（シグナル受信など）による AbortError は想定内なので握りつぶし、それ以外は再送出する。
      if (!this.sessionAbortController.signal.aborted) throw error;
    } finally {
      this.abortTaskRegistries();
      this.finishShutdown();
    }
  }

  // 【補足】モニター・バックグラウンドシェル・バックグラウンドタスクの各レジストリにある実行中の処理をすべて中断する。
  // モニターは notify: false で、中断による通知を発生させない。
  private abortTaskRegistries(): void {
    this.config.getMonitorRegistry().abortAll({ notify: false });
    this.config.getBackgroundShellRegistry().abortAll();
    this.config.getBackgroundTaskRegistry().abortAll();
  }

  // 【補足】最終的にセッションを中断し、ディスパッチャー（未完了の制御リクエスト等）を停止する。
  private finishShutdown(): void {
    this.abortSession();
    this.dispatcher?.shutdown();
  }

  // 【補足】registerMonitor*() で登録したコールバックを解除し、終了処理中に新たな通知がキューに入らないようにする。
  private stopMonitorCallbacks(): void {
    if (
      !this.monitorNotificationsRegistered &&
      !this.monitorRegistrationsRegistered
    ) {
      return;
    }

    const registry = this.config.getMonitorRegistry();
    if (this.monitorNotificationsRegistered) {
      registry.setNotificationCallback(undefined);
      this.monitorNotificationsRegistered = false;
    }
    if (this.monitorRegistrationsRegistered) {
      registry.setRegisterCallback(undefined);
      this.monitorRegistrationsRegistered = false;
    }
  }

  private cleanupSignalHandlers(): void {
    if (this.shutdownHandler) {
      process.removeListener('SIGINT', this.shutdownHandler);
      process.removeListener('SIGTERM', this.shutdownHandler);
      this.shutdownHandler = null;
    }
  }

  // 【補足】リソース解放。ModSession を閉じ、チャット記録失敗の購読を解除する。runNonInteractiveStreamJson() の finally から呼ばれる。
  async dispose(): Promise<void> {
    await this.modSession?.close();
    this.unsubscribeRecordingFailure();
  }

  /**
   * Main message processing loop
   *
   * CRITICAL: This loop must NEVER await handlers that might need to
   * send control requests and wait for responses. Such handlers must
   * be started in fire-and-forget mode, allowing the loop to continue
   * reading responses that resolve pending requests.
   *
   * Message handling order:
   * 1. control_response - FIRST, synchronously resolves pending requests
   * 2. First message - determines mode, starts async initialization
   * 3. control_request - fire-and-forget, tracked by dispatcher
   * 4. control_cancel - synchronous
   * 5. user_message - enqueued for processing
   *
   * 日本語
   * メインのメッセージ処理ループ。
   *
   * 重要: このループは、制御リクエストを送信して応答を待つ可能性のあるハンドラーを決して await してはならない。
   * そのようなハンドラーは投げっぱなし（fire-and-forget）で開始し、ループが読み取りを続けて、
   * 保留中のリクエストを解決する応答を受け取れるようにする必要がある。
   *
   * メッセージの処理順:
   * 1. control_response - 最優先。保留中のリクエストを同期的に解決する
   * 2. 最初のメッセージ - モードを決定し、非同期の初期化を開始する
   * 3. control_request - 投げっぱなし。ディスパッチャーが追跡する
   * 4. control_cancel - 同期的に処理
   * 5. user_message - キューに積んで別途処理する
   * 【補足】ループ終了（EOF）後は drainAndShutdown()、例外時は shutdown() を呼び、
   * どちらの場合も finally で実行中ワークフローのキャンセルとシグナルハンドラーの解除を行う。
   */
  async run(): Promise<void> {
    try {
      debugLogger.info('[Session] Starting session', this.sessionId);

      // Handle initial prompt if provided (fire-and-forget)
      // 初期プロンプトがあれば処理する（投げっぱなし）
      // 【補足】初期プロンプトは llm.tsx から渡された input（-p 等で指定した入力）を runNonInteractiveStreamJson() が包んだもの。
      if (this.initialPrompt !== null) {
        this.handleFirstMessage(this.initialPrompt);
      }

      try {
        for await (const message of this.inputReader.read()) {
          if (this.sessionAbortController.signal.aborted) {
            break;
          }

          // ============================================================
          // CRITICAL: Handle control_response FIRST and SYNCHRONOUSLY
          // This resolves pending outgoing requests, breaking deadlock.
          // ============================================================
          // 重要: control_response は最優先かつ同期的に処理する。
          // これにより送信済みで応答待ちのリクエストが解決され、デッドロックを防ぐ。
          if (isControlResponse(message)) {
            this.handleControlResponse(message as CLIControlResponse);
            continue;
          }

          // Handle first message to determine session mode
          // 最初のメッセージでセッションのモードを決める
          if (this.controlSystemEnabled === null) {
            this.handleFirstMessage(message);
            continue;
          }

          // ============================================================
          // CRITICAL: Handle control_request in FIRE-AND-FORGET mode
          // DON'T await - let handler run concurrently while loop continues
          // Dispatcher's pendingIncomingRequests tracks completion
          // ============================================================
          // 重要: control_request は投げっぱなしで処理する。
          // await せず、ループを続けながらハンドラーを並行実行させる。完了はディスパッチャーの pendingIncomingRequests が追跡する。
          if (isControlRequest(message)) {
            this.handleControlRequestAsync(message as CLIControlRequest);
          } else if (isControlCancel(message)) {
            // Cancel is synchronous - OK to handle inline
            // キャンセルは同期処理なので、その場で処理してよい
            this.handleControlCancel(message as ControlCancelRequest);
          } else if (isCLIUserMessage(message)) {
            // User messages are enqueued, processing runs separately
            // ユーザーメッセージはキューに積み、処理は別に実行される
            // 【補足】下の else if: assistant / system / result / stream_event は CLI の出力側の型なので入力としては
            // 黙って無視し、それ以外の未知の型だけ警告ログを出す。
            this.enqueueUserMessage(message as CLIUserMessage);
          } else if (
            !isCLIAssistantMessage(message) &&
            !isCLISystemMessage(message) &&
            !isCLIResultMessage(message) &&
            !isCLIPartialAssistantMessage(message)
          ) {
            debugLogger.warn(
              '[Session] Unknown message type:',
              JSON.stringify(message, null, 2),
            );
          }

          if (this.isShuttingDown) {
            break;
          }
        }
      } catch (streamError) {
        debugLogger.error('[Session] Stream reading error:', streamError);
        throw streamError;
      }

      // Stdin closed - mark input as closed in dispatcher
      // This will reject all current pending outgoing requests AND any future requests
      // that might be registered by async message handlers still running
      //
      // 日本語
      // stdin が閉じた。ディスパッチャーに入力終了を記録する。
      // これにより、現在応答待ちの送信リクエストに加え、まだ動いている非同期ハンドラーが今後登録しうるリクエストも
      // すべて reject される（応答が二度と来ないため）。
      if (this.dispatcher) {
        this.dispatcher.markInputClosed();
      }

      await this.drainAndShutdown();
    } catch (error) {
      debugLogger.error('[Session] Error:', error);
      await this.shutdown();
      throw error;
    } finally {
      try {
        // 【補足】正常終了・異常終了どちらでも、実行中のワークフローを中断して最大 2 秒だけ後始末を待つ。
        await cancelAndSettleWorkflowRuns(this.config.getWorkflowRunRegistry());
      } finally {
        this.cleanupSignalHandlers();
      }
    }
  }
}

/**
 * Whether a user message answers a tool call or carries tool blocks, so no
 * person typed it.
 *
 * 日本語
 * ユーザーメッセージがツール呼び出しへの応答であるか、ツールブロックを含んでいるか（つまり人間が入力したものではないか）を判定する。
 * 【補足】true なら processUserMessage() が runNonInteractive() に fromTool: true を渡す。
 */
function isToolMessage(message: CLIUserMessage): boolean {
  if (message.parent_tool_use_id != null) return true;
  const content = message.message.content;
  return (
    Array.isArray(content) &&
    content.some(
      (block) =>
        !!block &&
        typeof block === 'object' &&
        'type' in block &&
        (block.type === 'tool_result' || block.type === 'tool_use'),
    )
  );
}

/**
 * The text blocks and the other blocks of a message that has both kinds, the
 * other blocks serialized as `extractUserMessageText` does.
 *
 * 日本語
 * テキストブロックとそれ以外のブロックの両方を持つメッセージについて、テキスト部分とそれ以外のブロックを分けて返す。
 * それ以外のブロックは `extractUserMessageText` と同じ方法（JSON 文字列化）で直列化する。
 * 【補足】content が文字列の場合や、テキスト以外のブロックが無い場合は undefined。結果は runNonInteractive() の promptParts になる。
 */
function splitUserMessageBlocks(
  message: CLIUserMessage,
): { text: string; blocks: string[] } | undefined {
  const content = message.message.content;
  if (!Array.isArray(content)) return undefined;
  const text: string[] = [];
  const blocks: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if ('type' in block && block.type === 'text' && 'text' in block) {
      if (typeof block.text === 'string' && block.text) text.push(block.text);
    } else {
      blocks.push(JSON.stringify(block));
    }
  }
  return blocks.length ? { text: text.join('\n'), blocks } : undefined;
}

// 【補足】ユーザーメッセージを 1 つの文字列にする。content が文字列ならそのまま、配列なら text ブロックはその本文、
// それ以外のブロック（tool_result 等）は JSON 文字列化し、空要素を除いて改行で連結する。何も無ければ null。
function extractUserMessageText(message: CLIUserMessage): string | null {
  const content = message.message.content;
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    const parts = content
      .map((block) => {
        if (!block || typeof block !== 'object') {
          return '';
        }
        if ('type' in block && block.type === 'text' && 'text' in block) {
          return typeof block.text === 'string' ? block.text : '';
        }
        return JSON.stringify(block);
      })
      .filter((part) => part.length > 0);

    return parts.length > 0 ? parts.join('\n') : null;
  }

  return null;
}

// 【補足】stream-json 入力モードの公開エントリーポイント。packages/cli/src/llm.tsx から呼ばれる。
// input（コマンドライン等で渡された初期プロンプト）が空でなければ、それを最初のユーザーメッセージとして Session に渡す。
// Session.run() が stdin の EOF まで動き続け、終了後にチャット記録を確定（finalize: true）してリソースを解放する。
export async function runNonInteractiveStreamJson(
  config: Config,
  input: string,
  settings: LoadedSettings = createMinimalSettings(),
): Promise<void> {
  let initialPrompt: CLIUserMessage | undefined = undefined;
  if (input && input.trim().length > 0) {
    const sessionId = config.getSessionId();
    initialPrompt = {
      type: 'user',
      session_id: sessionId,
      message: {
        role: 'user',
        content: input.trim(),
      },
      parent_tool_use_id: null,
    };
  }

  const manager = new Session(config, initialPrompt, settings);
  try {
    await manager.run();
  } finally {
    await settleChatRecording(config, { finalize: true });
    await manager.dispose();
  }
}

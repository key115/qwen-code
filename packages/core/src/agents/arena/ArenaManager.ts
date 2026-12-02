/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { GitWorktreeService } from '../../services/gitWorktreeService.js';
import { Storage } from '../../config/storage.js';
import {
  APPROVAL_MODES,
  type ApprovalMode,
  type Config,
} from '../../config/config.js';
import {
  assembleSystemPrompt,
  getCoreSystemPrompt,
  resolveMainSessionOutputStyle,
} from '../../core/prompts.js';
import type { OutputStyleDefinition } from '../../core/output-styles.js';
import { resolveEffectiveOutputStyle } from '../../core/output-styles.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { isNodeError } from '../../utils/errors.js';
import { atomicWriteJSON } from '../../utils/atomicFileWrite.js';
import { runSideQuery } from '../../utils/sideQuery.js';
import type { AnsiOutput } from '../../utils/terminalSerializer.js';
import { ArenaEventEmitter, ArenaEventType } from './arena-events.js';
import type { AgentSpawnConfig, Backend, DisplayMode } from '../index.js';
import { detectBackend, DISPLAY_MODE } from '../index.js';
import type { InProcessBackend } from '../backends/InProcessBackend.js';
import {
  AgentEventType,
  type AgentStatusChangeEvent,
} from '../runtime/agent-events.js';
import {
  type ArenaConfig,
  type ArenaConfigFile,
  type ArenaControlSignal,
  type ArenaStartOptions,
  type ArenaAgentResult,
  type ArenaSessionResult,
  type ArenaAgentState,
  type ArenaCallbacks,
  type ArenaStatusFile,
  ArenaSessionStatus,
  ARENA_MAX_AGENTS,
  safeAgentId,
} from './types.js';
import {
  AgentStatus,
  isTerminalStatus,
  isSettledStatus,
  isSuccessStatus,
  lastVisibleAnswer,
} from '../runtime/agent-types.js';
import {
  logArenaSessionStarted,
  logArenaAgentCompleted,
  logArenaSessionEnded,
  makeArenaSessionStartedEvent,
  makeArenaAgentCompletedEvent,
  makeArenaSessionEndedEvent,
} from '../../telemetry/index.js';
import type { ArenaSessionEndedStatus } from '../../telemetry/index.js';
import {
  buildFallbackApproachSummary,
  summarizeUnifiedDiff,
} from './diff-summary.js';

const debugLogger = createDebugLogger('ARENA');

const ARENA_POLL_INTERVAL_MS = 500;
const ARENA_SUMMARY_TIMEOUT_MS = 20_000;
const ARENA_SUMMARY_MAX_DIFF_CHARS = 6_000;
const ARENA_SUMMARY_MAX_TRANSCRIPT_CHARS = 6_000;

interface ArenaTranscriptEntry {
  role: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'info';
  content: string;
  thought?: boolean;
  metadata?: Record<string, unknown>;
  timestamp: number;
}

interface ArenaSummaryInput {
  result: ArenaAgentResult;
  transcript?: ArenaTranscriptEntry[];
}

/**
 * ArenaManager orchestrates multi-model competitive execution.
 *
 * It manages:
 * - Git worktree creation for isolated environments
 * - Parallel agent execution via PTY subprocesses (through Backend)
 * - Event emission for UI updates
 * - Result collection and comparison
 * - Active agent switching, input routing, and screen capture
 *
 * 日本語
 * ArenaManager は複数のモデルによる競争実行を管理します。
 * Git ワークツリーを用意して実行環境を分け、Backend 経由の PTY 子プロセスでエージェントを並行実行します。UI の更新用にイベントを通知し、結果を集めて比較します。操作対象のエージェントの切り替え、入力の転送、画面の取得も行います。
 */
export class ArenaManager {
  private readonly config: Config;
  private readonly eventEmitter: ArenaEventEmitter;
  private readonly worktreeService: GitWorktreeService;
  private readonly arenaBaseDir: string;
  private readonly callbacks: ArenaCallbacks;
  private backend: Backend | null = null;
  private cachedResult: ArenaSessionResult | null = null;

  private sessionId: string | undefined;
  /** Short directory name used for worktree paths (derived from sessionId). （ワークツリーのパスに使う短いディレクトリ名です。sessionId から導出します。） */
  private worktreeDirName: string | undefined;
  private sessionStatus: ArenaSessionStatus = ArenaSessionStatus.INITIALIZING;
  private agents: Map<string, ArenaAgentState> = new Map();
  private arenaConfig: ArenaConfig | undefined;

  private startedAt: number | undefined;
  private masterAbortController: AbortController | undefined;
  private terminalCols: number;
  private terminalRows: number;
  private pollingInterval: ReturnType<typeof setInterval> | null = null;
  private lifecyclePromise: Promise<void> | null = null;
  /** Cleanup functions for in-process event bridge listeners. （プロセス内のイベントを中継するリスナーの後片付けを行う関数です。） */
  private eventBridgeCleanups: Array<() => void> = [];
  /** Guard to prevent double-emitting the session-ended telemetry event. （セッション終了のテレメトリを二重に通知しないための判定です。） */
  private sessionEndedLogged = false;

  constructor(config: Config, callbacks: ArenaCallbacks = {}) {
    this.config = config;
    this.callbacks = callbacks;
    this.eventEmitter = new ArenaEventEmitter();
    const arenaSettings = config.getAgentsSettings().arena;
    // Use the user-configured base dir, or default to ~/.qwen/arena.
    //
    // 日本語
    // ユーザーが指定した基準ディレクトリを使います。指定がなければ ~/.qwen/arena です。
    this.arenaBaseDir =
      arenaSettings?.worktreeBaseDir ??
      path.join(Storage.getGlobalQwenDir(), 'arena');
    this.worktreeService = new GitWorktreeService(
      config.getWorkingDir(),
      this.arenaBaseDir,
    );
    this.terminalCols = process.stdout.columns || 120;
    this.terminalRows = process.stdout.rows || 40;
  }

  // ─── Public API ────────────────────────────────────────────────
  //
  // 日本語
  // 公開 API

  /**
   * Get the event emitter for subscribing to Arena events.
   *
   * 日本語
   * Arena のイベントの購読に使うイベント送信元を取得します。
   */
  getEventEmitter(): ArenaEventEmitter {
    return this.eventEmitter;
  }

  /**
   * Get the current session ID.
   *
   * 日本語
   * 現在のセッション ID を取得します。
   */
  getSessionId(): string | undefined {
    return this.sessionId;
  }

  /**
   * Get the current session status.
   *
   * 日本語
   * 現在のセッション状態を取得します。
   */
  getSessionStatus(): ArenaSessionStatus {
    return this.sessionStatus;
  }

  /**
   * Get the current task description (available while session is active).
   *
   * 日本語
   * 現在のタスクの説明を取得します。セッションが進行中の場合に取得できます。
   */
  getTask(): string | undefined {
    return this.arenaConfig?.task;
  }

  /**
   * Get all agent states.
   *
   * 日本語
   * すべてのエージェントの状態を取得します。
   */
  getAgentStates(): ArenaAgentState[] {
    return Array.from(this.agents.values());
  }

  /**
   * Get a specific agent state.
   *
   * 日本語
   * 指定したエージェントの状態を取得します。
   */
  getAgentState(agentId: string): ArenaAgentState | undefined {
    return this.agents.get(agentId);
  }

  /**
   * Get the cached session result (available after session completes).
   *
   * 日本語
   * キャッシュしたセッションの結果を取得します。セッションの完了後に利用できます。
   */
  getResult(): ArenaSessionResult | null {
    return this.cachedResult;
  }

  /**
   * Get the underlying backend for direct access.
   * Returns null before the session initializes a backend.
   *
   * 日本語
   * 直接アクセスするためのバックエンドを取得します。セッションがバックエンドを初期化する前は null を返します。
   */
  getBackend(): Backend | null {
    return this.backend;
  }

  /**
   * Store the outer lifecycle promise so cancel/stop can wait for start()
   * to fully unwind before proceeding with cleanup.
   *
   * 日本語
   * 外側の起動処理の Promise を保持します。キャンセルや停止は、start() が完全に終わるのを待ってから片付けられます。
   */
  setLifecyclePromise(p: Promise<void>): void {
    this.lifecyclePromise = p;
  }

  /**
   * Wait for the start lifecycle to fully settle (including error handling
   * and listener teardown). Resolves immediately if no lifecycle is active.
   *
   * 日本語
   * エラー処理とリスナーの解除まで含め、起動処理全体が終了するのを待ちます。進行中でなければすぐに完了します。
   */
  async waitForSettled(): Promise<void> {
    if (this.lifecyclePromise) {
      await this.lifecyclePromise;
    }
  }

  // ─── PTY Interaction ───────────────────────────────────────────
  //
  // 日本語
  // PTY の操作

  /**
   * Switch the active agent for screen display and input routing.
   *
   * 日本語
   * 表示する画面と入力を送る先を、指定したエージェントに切り替えます。
   */
  switchToAgent(agentId: string): void {
    this.backend?.switchTo(agentId);
  }

  /**
   * Switch to the next agent in order.
   *
   * 日本語
   * 順番で次のエージェントへ切り替えます。
   */
  switchToNextAgent(): void {
    this.backend?.switchToNext();
  }

  /**
   * Switch to the previous agent in order.
   *
   * 日本語
   * 順番で前のエージェントへ切り替えます。
   */
  switchToPreviousAgent(): void {
    this.backend?.switchToPrevious();
  }

  /**
   * Get the ID of the currently active agent.
   *
   * 日本語
   * 現在操作中のエージェントの ID を取得します。
   */
  getActiveAgentId(): string | null {
    return this.backend?.getActiveAgentId() ?? null;
  }

  /**
   * Get the screen snapshot for the currently active agent.
   *
   * 日本語
   * 現在操作中のエージェントの画面のスナップショットを取得します。
   */
  getActiveSnapshot(): AnsiOutput | null {
    return this.backend?.getActiveSnapshot() ?? null;
  }

  /**
   * Get the screen snapshot for a specific agent.
   *
   * 日本語
   * 指定したエージェントの画面のスナップショットを取得します。
   */
  getAgentSnapshot(
    agentId: string,
    scrollOffset: number = 0,
  ): AnsiOutput | null {
    return this.backend?.getAgentSnapshot(agentId, scrollOffset) ?? null;
  }

  /**
   * Get the maximum scrollback length for an agent's terminal buffer.
   *
   * 日本語
   * 指定したエージェントの端末が保持できるスクロールバックの最大長を取得します。
   */
  getAgentScrollbackLength(agentId: string): number {
    return this.backend?.getAgentScrollbackLength(agentId) ?? 0;
  }

  /**
   * Forward keyboard input to the currently active agent.
   *
   * 日本語
   * キーボード入力を、現在操作中のエージェントへ転送します。
   */
  forwardInput(data: string): boolean {
    return this.backend?.forwardInput(data) ?? false;
  }

  /**
   * Resize all agent terminals.
   *
   * 日本語
   * 全エージェントの端末のサイズを変更します。
   */
  resizeAgents(cols: number, rows: number): void {
    this.terminalCols = cols;
    this.terminalRows = rows;
    this.backend?.resizeAll(cols, rows);
  }

  // ─── Session Lifecycle ─────────────────────────────────────────
  //
  // 日本語
  // セッションのライフサイクル

  /**
   * Start an Arena session.
   *
   *
   * 日本語
   * Arena セッションを開始します。options は Arena の起動オプションです。セッションの結果を返す Promise を返します。
   * @param options - Arena start options
   * @returns Promise resolving to the session result
   */
  async start(options: ArenaStartOptions): Promise<ArenaSessionResult> {
    // Validate options
    //
    // 日本語
    // オプションを検証します。
    this.validateStartOptions(options);

    if (this.config.getAgentExecutionBackend?.() === 'container') {
      throw new Error(
        'Container execution is required; team and Arena agents are unsupported.',
      );
    }

    // Use caller-provided terminal size if available
    //
    // 日本語
    // 呼び出し元が端末サイズを指定していれば、その値を使います。
    if (options.cols && options.cols > 0) {
      this.terminalCols = options.cols;
    }
    if (options.rows && options.rows > 0) {
      this.terminalRows = options.rows;
    }

    this.sessionId = this.config.getSessionId();
    this.worktreeDirName = await this.deriveWorktreeDirName(this.sessionId);
    this.startedAt = Date.now();
    this.sessionStatus = ArenaSessionStatus.INITIALIZING;
    this.masterAbortController = new AbortController();

    const sourceRepoPath = this.config.getWorkingDir();
    const arenaSettings = this.config.getAgentsSettings().arena;

    this.arenaConfig = {
      sessionId: this.sessionId,
      task: options.task,
      models: options.models,
      maxRoundsPerAgent:
        options.maxRoundsPerAgent ?? arenaSettings?.maxRoundsPerAgent,
      timeoutSeconds: options.timeoutSeconds ?? arenaSettings?.timeoutSeconds,
      approvalMode: options.approvalMode,
      sourceRepoPath,
      chatHistory: options.chatHistory,
    };

    debugLogger.info(`Starting Arena session: ${this.sessionId}`);
    debugLogger.info(`Task: ${options.task}`);
    debugLogger.info(
      `Models: ${options.models.map((m) => m.modelId).join(', ')}`,
    );

    // Fail fast on missing git or non-repo directory before any UI output
    // so the user gets a clean, single error message without the
    // "Arena started…" banner.
    //
    // 日本語
    // Git がない場合やディレクトリがリポジトリでない場合は、UI への出力より先に失敗を返します。
    // 「Arena started…」のバナーを表示せず、
    // エラーメッセージ一件だけをユーザーに表示するためです。
    const gitCheck = await this.worktreeService.checkGitAvailable();
    if (!gitCheck.available) {
      throw new Error(gitCheck.error!);
    }
    const isRepo = await this.worktreeService.isGitRepository();
    if (!isRepo) {
      throw new Error(
        'Failed to start arena: current directory is not a git repository.',
      );
    }

    // Emit session start event
    //
    // 日本語
    // セッションの開始イベントを通知します。
    this.eventEmitter.emit(ArenaEventType.SESSION_START, {
      sessionId: this.sessionId,
      task: options.task,
      models: options.models,
      timestamp: Date.now(),
    });

    // Log arena session start telemetry
    //
    // 日本語
    // Arena セッション開始のテレメトリを記録します。
    logArenaSessionStarted(
      this.config,
      makeArenaSessionStartedEvent({
        arena_session_id: this.sessionId,
        model_ids: options.models.map((m) => m.modelId),
        task_length: options.task.length,
      }),
    );

    try {
      // Detect and initialize the backend.
      // Priority: explicit option > agents.displayMode setting > auto-detect
      //
      // 日本語
      // バックエンドを検出して初期化します。
      // 明示されたオプション、agents.displayMode の設定、自動検出の順で優先します。
      const displayMode =
        options.displayMode ??
        (this.config.getAgentsSettings().displayMode as
          | DisplayMode
          | undefined);
      await this.initializeBackend(displayMode);

      // If cancelled during backend init, bail out early
      //
      // 日本語
      // バックエンドの初期化中にキャンセルされた場合は、この時点で戻ります。
      if (this.masterAbortController?.signal.aborted) {
        this.sessionStatus = ArenaSessionStatus.CANCELLED;
        const result = await this.collectResults();
        this.emitSessionEnded('cancelled');
        return result;
      }

      // Set up worktrees for all agents
      //
      // 日本語
      // すべてのエージェントのワークツリーを用意します。
      this.emitProgress(`Setting up environment for agents…`);
      await this.setupWorktrees();

      // If cancelled during worktree setup, bail out early
      //
      // 日本語
      // ワークツリーを用意する途中でキャンセルされた場合は戻ります。
      if (this.masterAbortController?.signal.aborted) {
        this.sessionStatus = ArenaSessionStatus.CANCELLED;
        const result = await this.collectResults();
        this.emitSessionEnded('cancelled');
        return result;
      }

      // Emit worktree info for each agent
      //
      // 日本語
      // 各エージェントのワークツリー情報を通知します。
      const worktreeInfo = Array.from(this.agents.values())
        .map(
          (agent, i) =>
            `  ${i + 1}. ${agent.model.modelId} → ${agent.worktree.path}`,
        )
        .join('\n');
      this.emitProgress(`Environment ready. Agent worktrees:\n${worktreeInfo}`);

      // Start all agents in parallel via PTY
      //
      // 日本語
      // PTY を使い、すべてのエージェントを並行に動かします。
      this.emitProgress('Launching agents…');
      this.sessionStatus = ArenaSessionStatus.RUNNING;
      await this.runAgents();

      // Mark session as idle (agents finished but still alive) unless
      // already cancelled/timed out.
      //
      // 日本語
      // すでにキャンセル済みか時間切れでなければ、セッションを待機状態に設定します。
      // エージェントは作業を終えましたが、プロセスは動作しています。
      if (this.sessionStatus === ArenaSessionStatus.RUNNING) {
        this.sessionStatus = ArenaSessionStatus.IDLE;
      }

      // Collect results (uses this.sessionStatus for result status)
      //
      // 日本語
      // 結果を集めます。結果の状態には this.sessionStatus を使います。
      const result = await this.collectResults();
      this.cachedResult = result;

      // Emit session complete event
      //
      // 日本語
      // セッション完了のイベントを通知します。
      this.eventEmitter.emit(ArenaEventType.SESSION_COMPLETE, {
        sessionId: this.sessionId,
        result,
        timestamp: Date.now(),
      });

      this.callbacks.onArenaComplete?.(result);

      // NOTE: session-ended telemetry is NOT emitted here.
      // The session is "done running" but the user hasn't picked a winner
      // or discarded yet.  The ended event fires from applyAgentResult()
      // (status: 'selected') or cleanup/cleanupRuntime (status: 'discarded').
      //
      // 日本語
      // この時点ではセッション終了のテレメトリを送信しません。
      // セッションの実行は終わっていますが、ユーザーはまだ勝者を選んでいません。
      // 結果も破棄していません。終了イベントは applyAgentResult() が
      // 'selected' のとき、または cleanup と cleanupRuntime が 'discarded' のときに送ります。

      return result;
    } catch (error) {
      this.sessionStatus = ArenaSessionStatus.FAILED;

      const errorMessage =
        error instanceof Error ? error.message : String(error);

      // Emit session error event
      //
      // 日本語
      // セッションのエラーイベントを通知します。
      this.eventEmitter.emit(ArenaEventType.SESSION_ERROR, {
        sessionId: this.sessionId,
        error: errorMessage,
        timestamp: Date.now(),
      });

      // Log arena session failed telemetry
      //
      // 日本語
      // Arena セッションの失敗をテレメトリに記録します。
      this.emitSessionEnded('failed');

      this.callbacks.onArenaError?.(
        error instanceof Error ? error : new Error(errorMessage),
      );

      throw error;
    }
  }

  /**
   * Cancel the current Arena session.
   *
   * 日本語
   * 現在の Arena セッションをキャンセルします。
   */
  async cancel(): Promise<void> {
    if (!this.sessionId) {
      return;
    }

    debugLogger.info(`Cancelling Arena session: ${this.sessionId}`);

    // Stop polling
    //
    // 日本語
    // ポーリングを止めます。
    this.stopPolling();

    // Abort the master controller
    //
    // 日本語
    // 全体のコントローラーを中止します。
    this.masterAbortController?.abort();

    // Force stop all PTY processes (sends Ctrl-C)
    //
    // 日本語
    // Ctrl-C を送り、全ての PTY プロセスを強制停止します。
    this.backend?.stopAll();

    // Final stats sync so telemetry reflects the latest counters.
    // For PTY agents: read each agent's status file one last time.
    // For in-process agents: pull counters from the interactive object.
    //
    // 日本語
    // テレメトリに最新のカウンターを反映するため、最後に統計を同期します。
    // PTY エージェントでは、各エージェントの状態ファイルを最後にもう一度読みます。
    // プロセス内のエージェントでは、対話用のオブジェクトからカウンターを取得します。
    await this.pollAgentStatuses().catch(() => {});
    for (const agent of this.agents.values()) {
      if (!isTerminalStatus(agent.status)) {
        agent.syncStats?.();
      }
    }

    // Update agent statuses — skip agents already in a terminal state
    // (COMPLETED, FAILED, CANCELLED) so we don't overwrite a successful result.
    //
    // 日本語
    // エージェントの状態を更新します。すでに終了状態のエージェントは飛ばし、
    // COMPLETED、FAILED、CANCELLED の確定済みの結果を上書きしません。
    for (const agent of this.agents.values()) {
      if (!isTerminalStatus(agent.status)) {
        agent.abortController.abort();
        agent.stats.durationMs = Date.now() - agent.startedAt;
        this.updateAgentStatus(agent.agentId, AgentStatus.CANCELLED);
      }
    }

    this.sessionStatus = ArenaSessionStatus.CANCELLED;

    // NOTE: session-ended telemetry is NOT emitted here.
    // start() emits 'cancelled' when it unwinds through its early-cancel
    // paths.  If cancel() is called after start() has already returned
    // (all agents done, user viewing results), the ended event fires
    // from cleanup() / cleanupRuntime() instead.
    //
    // 日本語
    // この時点ではセッション終了のテレメトリを送信しません。
    // 起動の早い段階でキャンセルした場合は、start() が処理を終了しながら 'cancelled' を通知します。
    // start() が戻った後に cancel() を呼ぶ場合、
    // つまり全エージェントが完了し、ユーザーが結果を表示しているときは、
    // cleanup() または cleanupRuntime() が終了イベントを通知します。
  }

  /**
   * Clean up the Arena session (remove worktrees, kill processes, etc.).
   *
   * 日本語
   * Arena セッションを片付けます。ワークツリーの削除やプロセスの停止などを行います。
   */
  async cleanup(): Promise<void> {
    if (!this.sessionId) {
      return;
    }

    debugLogger.info(`Cleaning up Arena session: ${this.sessionId}`);

    // If no session-ended event was emitted yet, emit before tearing down.
    // Use 'cancelled' if the session was explicitly stopped, 'discarded' if
    // the user simply left without picking a winner.
    //
    // 日本語
    // セッション終了イベントをまだ送っていなければ、リソースを解放する前に通知します。
    // セッションを明示的に停止した場合は 'cancelled'、
    // 勝者を選ばず退出しただけなら 'discarded' を使います。
    this.emitSessionEnded(
      this.sessionStatus === ArenaSessionStatus.CANCELLED
        ? 'cancelled'
        : 'discarded',
    );

    // Stop polling in case cleanup is called without cancel
    //
    // 日本語
    // cancel を経由せず cleanup を呼んだ場合に備え、ポーリングを停止します。
    this.stopPolling();

    // Remove in-process event bridge listeners
    //
    // 日本語
    // プロセス内のイベント中継リスナーを登録解除します。
    this.teardownEventBridge();

    // Clean up backend resources
    //
    // 日本語
    // バックエンドのリソースを片付けます。
    if (this.backend) {
      await this.backend.cleanup();
    }

    // Clean up worktrees
    //
    // 日本語
    // ワークツリーを片付けます。
    await this.worktreeService.cleanupSession(this.worktreeDirName!);

    this.agents.clear();
    this.cachedResult = null;
    this.sessionId = undefined;
    this.worktreeDirName = undefined;
    this.arenaConfig = undefined;
    this.backend = null;
    this.sessionEndedLogged = false;
  }

  /**
   * Clean up runtime resources (processes, backend, memory) without removing
   * worktrees or session files on disk. Used when preserveArtifacts is enabled.
   *
   * 日本語
   * ワークツリーやセッションのファイルをディスクから削除せず、プロセス、バックエンド、メモリなどのランタイムリソースを解放します。preserveArtifacts が有効な場合に使います。
   */
  async cleanupRuntime(): Promise<void> {
    if (!this.sessionId) {
      return;
    }

    debugLogger.info(
      `Cleaning up Arena runtime (preserving artifacts): ${this.sessionId}`,
    );

    // If no session-ended event was emitted yet, emit before tearing down.
    //
    // 日本語
    // セッション終了イベントをまだ送っていなければ、リソースを解放する前に通知します。
    this.emitSessionEnded(
      this.sessionStatus === ArenaSessionStatus.CANCELLED
        ? 'cancelled'
        : 'discarded',
    );

    this.stopPolling();

    // Remove in-process event bridge listeners
    //
    // 日本語
    // プロセス内のイベント中継リスナーを登録解除します。
    this.teardownEventBridge();

    if (this.backend) {
      await this.backend.cleanup();
    }

    this.agents.clear();
    this.cachedResult = null;
    this.sessionId = undefined;
    this.worktreeDirName = undefined;
    this.arenaConfig = undefined;
    this.backend = null;
    this.sessionEndedLogged = false;
  }

  /**
   * Apply the result from a specific agent to the main working directory.
   *
   * 日本語
   * 指定したエージェントの結果をメインの作業ディレクトリに適用します。
   */
  async applyAgentResult(
    agentId: string,
  ): Promise<{ success: boolean; error?: string }> {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return { success: false, error: `Agent ${agentId} not found` };
    }

    if (!isSuccessStatus(agent.status)) {
      return {
        success: false,
        error: `Agent ${agentId} has not completed (current status: ${agent.status})`,
      };
    }

    const applyResult = await this.worktreeService.applyWorktreeChanges(
      agent.worktree.path,
    );

    if (applyResult.success) {
      this.emitSessionEnded('selected', agent.model.modelId);
    }

    return applyResult;
  }

  /**
   * Get the diff for a specific agent's changes.
   *
   * 日本語
   * 指定したエージェントの変更の差分を取得します。
   */
  async getAgentDiff(agentId: string): Promise<string> {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return `Agent ${agentId} not found`;
    }

    return this.worktreeService.getWorktreeDiff(agent.worktree.path);
  }

  // ─── Private: Telemetry ───────────────────────────────────────
  //
  // 日本語
  // 非公開のテレメトリ処理

  /**
   * Emit the `arena_session_ended` telemetry event exactly once.
   *
   * Called from:
   *  - start() early-cancel paths → 'cancelled'
   *  - start() catch block → 'failed'
   *  - applyAgentResult() on success → 'selected' (with winner)
   *  - cleanup() / cleanupRuntime() → 'discarded' (user left without picking)
   *
   * 日本語
   * arena_session_ended のテレメトリイベントを一度だけ送ります。
   * start() の早期キャンセルは 'cancelled'、catch は 'failed' で通知します。applyAgentResult() の成功時は勝者とともに 'selected'、勝者を選ばず退出した後の cleanup() や cleanupRuntime() は 'discarded' で通知します。
   */
  private emitSessionEnded(
    status: ArenaSessionEndedStatus,
    winnerModelId?: string,
  ): void {
    if (this.sessionEndedLogged) return;
    this.sessionEndedLogged = true;

    const agents = Array.from(this.agents.values());
    logArenaSessionEnded(
      this.config,
      makeArenaSessionEndedEvent({
        arena_session_id: this.sessionId ?? '',
        status,
        duration_ms: this.startedAt ? Date.now() - this.startedAt : 0,
        display_backend: this.backend?.type,
        agent_count: agents.length,
        completed_agents: agents.filter(
          (a) => a.status === AgentStatus.COMPLETED,
        ).length,
        failed_agents: agents.filter((a) => a.status === AgentStatus.FAILED)
          .length,
        cancelled_agents: agents.filter(
          (a) => a.status === AgentStatus.CANCELLED,
        ).length,
        winner_model_id: winnerModelId,
      }),
    );
  }

  // ─── Private: Progress ─────────────────────────────────────────
  //
  // 日本語
  // 非公開の進捗処理

  /**
   * Emit a progress message via SESSION_UPDATE so the UI can display
   * setup status.
   *
   * 日本語
   * UI で準備中の状態を表示できるよう、SESSION_UPDATE で進捗メッセージを通知します。
   */
  private emitProgress(
    message: string,
    type: 'info' | 'warning' | 'success' = 'info',
  ): void {
    if (!this.sessionId) return;
    this.eventEmitter.emit(ArenaEventType.SESSION_UPDATE, {
      sessionId: this.sessionId,
      type,
      message,
      timestamp: Date.now(),
    });
  }

  // ─── Private: Validation ───────────────────────────────────────
  //
  // 日本語
  // 非公開の検証処理

  private validateStartOptions(options: ArenaStartOptions): void {
    if (!options.models || options.models.length < 2) {
      throw new Error('Arena requires at least 2 models to compare');
    }

    if (options.models.length > ARENA_MAX_AGENTS) {
      throw new Error(`Arena supports a maximum of ${ARENA_MAX_AGENTS} models`);
    }

    if (!options.task || options.task.trim().length === 0) {
      throw new Error('Arena requires a task/prompt');
    }

    // Check for duplicate model IDs
    //
    // 日本語
    // モデル ID の重複を確認します。
    const modelIds = options.models.map((m) => m.modelId);
    const uniqueIds = new Set(modelIds);
    if (uniqueIds.size !== modelIds.length) {
      throw new Error('Arena models must have unique identifiers');
    }

    // Check for collisions after filesystem-safe normalization.
    // safeAgentId replaces characters like / \ : to '--', so distinct
    // model IDs (e.g. "org/model" and "org--model") can map to the same
    // status/control file path and corrupt each other's state.
    //
    // 日本語
    // ファイル名に使える形へ正規化した後の衝突を検査します。
    // safeAgentId で区切り記号などを置き換えるため、
    // 異なるモデル ID が同じ状態ファイルや制御ファイルのパスに対応し、
    // 互いの状態を上書きしないようにします。
    const safeIds = modelIds.map((id) => safeAgentId(id));
    const uniqueSafeIds = new Set(safeIds);
    if (uniqueSafeIds.size !== safeIds.length) {
      const collisions = modelIds.filter(
        (id, i) => safeIds.indexOf(safeIds[i]!) !== i,
      );
      throw new Error(
        `Arena model IDs collide after path normalization: ${collisions.join(', ')}. ` +
          'Choose model IDs that remain unique when special characters (/ \\ : etc.) are replaced.',
      );
    }
  }

  // ─── Private: Backend Initialization ───────────────────────────
  //
  // 日本語
  // 非公開のバックエンド初期化処理

  /**
   * Initialize the backend.
   *
   * 日本語
   * バックエンドを初期化します。
   */
  private async initializeBackend(displayMode?: DisplayMode): Promise<void> {
    const { backend, warning } = await detectBackend(displayMode, this.config);
    await backend.init();
    this.backend = backend;

    if (warning && this.sessionId) {
      this.eventEmitter.emit(ArenaEventType.SESSION_UPDATE, {
        sessionId: this.sessionId,
        type: 'warning',
        message: warning,
        timestamp: Date.now(),
      });
    }

    // Surface attach hint for external tmux sessions
    //
    // 日本語
    // 外部の tmux セッションへ接続する方法を表示します。
    const attachHint = backend.getAttachHint();
    if (attachHint && this.sessionId) {
      this.eventEmitter.emit(ArenaEventType.SESSION_UPDATE, {
        sessionId: this.sessionId,
        type: 'info',
        message: `To view agent panes, run: ${attachHint}`,
        timestamp: Date.now(),
      });
    }
  }

  // ─── Private: Worktree Setup ───────────────────────────────────
  //
  // 日本語
  // 非公開のワークツリー準備処理

  /**
   * Derive a short, filesystem-friendly directory name from the full session ID.
   * Uses the first 8 hex characters of the UUID. If that path already exists,
   * appends a numeric suffix (-2, -3, …) until an unused name is found.
   *
   * 日本語
   * 完全なセッション ID から、ファイルシステムに使いやすい短いディレクトリ名を導出します。UUID の先頭の 16 進数 8 桁を使います。そのパスがすでに使用中なら、未使用の名前が見つかるまで -2、-3、… の数値の接尾辞を付けます。
   */
  private async deriveWorktreeDirName(sessionId: string): Promise<string> {
    const shortId = sessionId.replaceAll('-', '').slice(0, 8);
    let candidate = shortId;
    let suffix = 2;

    while (true) {
      const candidatePath = path.join(this.arenaBaseDir, candidate);
      try {
        await fs.access(candidatePath);
        candidate = `${shortId}-${suffix}`;
        suffix++;
      } catch {
        return candidate;
      }
    }
  }

  private async setupWorktrees(): Promise<void> {
    if (!this.arenaConfig) {
      throw new Error('Arena config not initialized');
    }

    debugLogger.info('Setting up worktrees for Arena agents');

    const worktreeNames = this.arenaConfig.models.map((m) => m.modelId);

    const result = await this.worktreeService.setupWorktrees({
      sessionId: this.worktreeDirName!,
      sourceRepoPath: this.arenaConfig.sourceRepoPath,
      worktreeNames,
      metadata: { arenaSessionId: this.arenaConfig.sessionId },
    });

    if (!result.success) {
      const errorMessages = result.errors
        .map((e) => `${e.name}: ${e.error}`)
        .join('; ');
      throw new Error(`Failed to set up worktrees: ${errorMessages}`);
    }

    // Create agent states
    //
    // 日本語
    // エージェントの状態を作成します。
    for (let i = 0; i < this.arenaConfig.models.length; i++) {
      const model = this.arenaConfig.models[i]!;
      const worktreeName = worktreeNames[i]!;
      const worktree = result.worktreesByName[worktreeName];

      if (!worktree) {
        throw new Error(
          `No worktree created for model ${model.modelId} (name: ${worktreeName})`,
        );
      }

      const agentId = model.modelId;

      const agentState: ArenaAgentState = {
        agentId,
        model,
        status: AgentStatus.INITIALIZING,
        worktree,
        abortController: new AbortController(),
        agentSessionId: `${this.sessionId}#${agentId}`,
        stats: {
          rounds: 0,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          durationMs: 0,
          toolCalls: 0,
          successfulToolCalls: 0,
          failedToolCalls: 0,
        },
        startedAt: 0,
        accumulatedText: '',
      };

      this.agents.set(agentId, agentState);
    }

    debugLogger.info(`Created ${this.agents.size} agent worktrees`);
  }

  // ─── Private: Agent Execution ──────────────────────────────────
  //
  // 日本語
  // 非公開のエージェント実行処理

  private async runAgents(): Promise<void> {
    if (!this.arenaConfig) {
      throw new Error('Arena config not initialized');
    }

    debugLogger.info('Starting Arena agents sequentially via backend');

    const backend = this.requireBackend();

    // Wire up exit handler on the backend
    //
    // 日本語
    // バックエンドに終了ハンドラーを接続します。
    backend.setOnAgentExit((agentId, exitCode, signal) => {
      this.handleAgentExit(agentId, exitCode, signal);
    });

    const isInProcess = backend.type === DISPLAY_MODE.IN_PROCESS;

    // Spawn agents sequentially — each spawn completes before starting the next.
    // This creates a visual effect where panes appear one by one.
    //
    // 日本語
    // 一つの起動が終わってから次を開始するよう、エージェントを順に起動します。
    // 画面上ではペインが一つずつ表示されます。
    for (const agent of this.agents.values()) {
      await this.spawnAgentPty(agent);
    }

    this.emitProgress('All agents are now live and working on the task.');

    // For in-process mode, set up event bridges instead of file-based polling.
    // For PTY mode, start polling agent status files.
    //
    // 日本語
    // プロセス内モードではファイルをポーリングせず、イベントを中継します。
    // PTY モードではエージェントの状態ファイルのポーリングを開始します。
    if (isInProcess) {
      this.setupInProcessEventBridge(backend as InProcessBackend);
    } else {
      this.startPolling();
    }

    // Set up timeout
    //
    // 日本語
    // タイムアウトを設定します。
    const timeoutSeconds = this.arenaConfig.timeoutSeconds;

    // Wait for all agents to reach IDLE or TERMINATED, or timeout.
    // Unlike waitForAll (which waits for PTY exit), this resolves as soon
    // as every agent has finished its first task in interactive mode.
    //
    // 日本語
    // 全エージェントが IDLE または TERMINATED になるか、時間切れになるまで待ちます。
    // PTY の終了を待つ waitForAll と違い、
    // 対話モードで全エージェントが最初のタスクを終えた時点で完了します。
    const allSettled = await this.waitForAllAgentsSettled(
      timeoutSeconds ? timeoutSeconds * 1000 : undefined,
    );

    // Stop polling when all agents are done (no-op for in-process mode)
    //
    // 日本語
    // 全エージェントがタスクを終えたらポーリングを止めます。プロセス内モードでは何もしません。
    if (!isInProcess) {
      this.stopPolling();
    }

    if (!allSettled) {
      debugLogger.info('Arena session timed out, stopping remaining agents');
      this.sessionStatus = ArenaSessionStatus.CANCELLED;

      // Terminate remaining active agents
      //
      // 日本語
      // 動作中の残りのエージェントを終了させます。
      for (const agent of this.agents.values()) {
        if (!isTerminalStatus(agent.status)) {
          backend.stopAgent(agent.agentId);
          agent.abortController.abort();
          agent.stats.durationMs = Date.now() - agent.startedAt;
          this.updateAgentStatus(agent.agentId, AgentStatus.CANCELLED);
        }
      }
    }

    debugLogger.info('All Arena agents settled or timed out');
  }

  private async spawnAgentPty(agent: ArenaAgentState): Promise<void> {
    if (!this.arenaConfig) {
      return;
    }

    const backend = this.requireBackend();

    const { agentId, model, worktree } = agent;

    debugLogger.info(`Spawning agent PTY: ${agentId}`);

    agent.startedAt = Date.now();
    this.updateAgentStatus(agentId, AgentStatus.RUNNING);

    // Emit agent start event
    //
    // 日本語
    // エージェントの開始イベントを通知します。
    this.eventEmitter.emit(ArenaEventType.AGENT_START, {
      sessionId: this.arenaConfig.sessionId,
      agentId,
      model,
      worktreePath: worktree.path,
      timestamp: Date.now(),
    });

    this.callbacks.onAgentStart?.(agentId, model);

    // Build the CLI command to spawn the agent as a full interactive instance
    //
    // 日本語
    // エージェントを通常の対話セッションとして起動する CLI コマンドを組み立てます。
    const spawnConfig = this.buildAgentSpawnConfig(agent);

    try {
      await backend.spawnAgent(spawnConfig);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      agent.error = errorMessage;
      this.updateAgentStatus(agentId, AgentStatus.FAILED);

      this.eventEmitter.emit(ArenaEventType.AGENT_ERROR, {
        sessionId: this.requireConfig().sessionId,
        agentId,
        error: errorMessage,
        timestamp: Date.now(),
      });

      debugLogger.error(`Failed to spawn agent: ${agentId}`, error);
    }
  }

  private requireBackend(): Backend {
    if (!this.backend) {
      throw new Error('Arena backend not initialized.');
    }
    return this.backend;
  }

  private requireConfig(): ArenaConfig {
    if (!this.arenaConfig) {
      throw new Error('Arena config not initialized');
    }
    return this.arenaConfig;
  }

  private handleAgentExit(
    agentId: string,
    exitCode: number | null,
    _signal: number | null,
  ): void {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return;
    }

    // Already failed/cancelled (e.g. via cancel)
    //
    // 日本語
    // cancel などによってすでに失敗またはキャンセルが確定しています。
    if (isTerminalStatus(agent.status)) {
      return;
    }

    agent.stats.durationMs = Date.now() - agent.startedAt;

    if (
      exitCode !== 0 &&
      exitCode !== null &&
      !agent.abortController.signal.aborted
    ) {
      agent.error = `Process exited with code ${exitCode}`;
      this.eventEmitter.emit(ArenaEventType.AGENT_ERROR, {
        sessionId: this.requireConfig().sessionId,
        agentId,
        error: agent.error,
        timestamp: Date.now(),
      });
    }

    this.updateAgentStatus(
      agentId,
      agent.abortController.signal.aborted
        ? AgentStatus.CANCELLED
        : AgentStatus.FAILED,
    );
    debugLogger.info(`Agent exited: ${agentId} (exit code: ${exitCode})`);
  }

  /**
   * The output style an arena peer inherits from the main session.
   *
   * A peer is a headless agent whose whole job is to produce a diff, so it
   * follows the main session's own rules — no style when a custom system
   * prompt replaces the base one, and the headless drop — and additionally
   * refuses a style that removes the software-engineering guidance the peers
   * are judged on.
   *
   * 日本語
   * Arena の並行エージェントがメインセッションから継承する出力スタイルです。
   * 並行エージェントは差分を作るヘッドレスのエージェントです。既定のシステムプロンプトをカスタムのプロンプトで置き換えた場合にスタイルを使わないことや、ヘッドレスでの除外など、メインセッションと同じ規則に従います。さらに、評価対象になる開発時の指示を取り除くスタイルは拒否します。
   */
  private resolvePeerOutputStyle(): OutputStyleDefinition | undefined {
    const style = resolveEffectiveOutputStyle(
      resolveMainSessionOutputStyle(this.config),
      'headless',
    );
    return style?.keepCodingInstructions ? style : undefined;
  }

  /**
   * Build the spawn configuration for an agent subprocess.
   *
   * The agent is launched as a full interactive CLI instance, running in
   * its own worktree with the specified model. The task is passed via
   * the --prompt argument so the CLI enters interactive mode and
   * immediately starts working on the task.
   *
   * 日本語
   * エージェントを子プロセスとして起動する設定を作ります。
   * エージェントは、独自のワークツリーで指定したモデルを使う通常の対話 CLI として起動します。タスクは --prompt 引数で渡すので、CLI は対話モードに入り、すぐにタスクの作業を始めます。
   */
  private buildAgentSpawnConfig(agent: ArenaAgentState): AgentSpawnConfig {
    const { agentId, model, worktree } = agent;

    // Build CLI args for spawning an interactive agent.
    // Note: --cwd is NOT a valid CLI flag; the working directory is set
    // via AgentSpawnConfig.cwd which becomes the PTY's cwd.
    //
    // 日本語
    // 対話型のエージェントを起動する CLI 引数を組み立てます。
    // --cwd は有効な CLI フラグではありません。作業ディレクトリは
    // AgentSpawnConfig.cwd で設定し、PTY の作業ディレクトリになります。
    const args: string[] = [];

    // Set the model and auth type
    //
    // 日本語
    // モデルと認証種別を設定します。
    args.push('--model', model.modelId);
    args.push('--auth-type', model.authType);

    // Pass the task via --prompt-interactive (-i) so the CLI enters
    // interactive mode AND immediately starts working on the task.
    // (--prompt runs non-interactively and would exit after completion.)
    //
    // 日本語
    // --prompt-interactive（-i）でタスクを渡し、
    // CLI を対話モードにしてすぐにタスクを実行させます。
    // --prompt は非対話で実行し、完了後に終了します。
    if (this.arenaConfig?.task) {
      args.push('--prompt-interactive', this.arenaConfig.task);
    }

    // Set approval mode if specified
    //
    // 日本語
    // 承認モードの指定があれば設定します。
    if (this.arenaConfig?.approvalMode) {
      args.push('--approval-mode', this.arenaConfig.approvalMode);
    }

    // Pass the agent's session ID so the child CLI uses it for telemetry
    // correlation instead of generating a random UUID.
    //
    // 日本語
    // エージェントのセッション ID を子の CLI へ渡します。
    // ランダムな UUID を生成せず、テレメトリを同じセッションに関連付けられます。
    args.push('--session-id', agent.agentSessionId);

    // Construct env vars for the agent
    //
    // 日本語
    // エージェントに渡す環境変数を組み立てます。
    const arenaSessionDir = this.getArenaSessionDir();
    const env: Record<string, string> = {
      QWEN_CODE: '1',
      ARENA_AGENT_ID: agentId,
      ARENA_SESSION_ID: this.arenaConfig?.sessionId ?? '',
      ARENA_SESSION_DIR: arenaSessionDir,
    };

    // If the model has auth overrides, pass them via env
    //
    // 日本語
    // モデルに認証の上書き設定があれば、環境変数で渡します。
    if (model.apiKey) {
      env['QWEN_API_KEY'] = model.apiKey;
    }
    if (model.baseUrl) {
      env['QWEN_BASE_URL'] = model.baseUrl;
    }

    const spawnConfig: AgentSpawnConfig = {
      agentId,
      command: process.execPath, // Use the same Node.js binary（同じ Node.js バイナリを使います。）
      args: [path.resolve(process.argv[1]!), ...args], // Re-launch the CLI entry point (must be absolute path since cwd changes)（CLI のエントリーポイントを起動し直します。作業ディレクトリが変わるので、絶対パスが必要です。）
      cwd: worktree.path,
      env,
      cols: this.terminalCols,
      rows: this.terminalRows,
      inProcess: {
        agentName: model.modelId,
        initialTask: this.arenaConfig?.task,
        approvalMode: toApprovalMode(this.arenaConfig?.approvalMode),
        runtimeConfig: {
          promptConfig: {
            // Stable base + context only. The volatile auto-memory section is
            // appended once by AgentCore.buildChatSystemPrompt when the
            // in-process worker builds its system instruction; classifying it
            // here too would duplicate the section (the per-agent Config
            // inherits a non-empty getAutoMemoryPrompt() from this base).
            //
            // 日本語
            // ここでは安定した基本プロンプトとコンテキストだけを使います。
            // 内容が変化し得る自動メモリの節は、プロセス内のワーカーが
            // システム指示を作るときに AgentCore.buildChatSystemPrompt が一度だけ加えます。
            // ここでも加えると、エージェントごとの Config が基の設定から
            // 空でない getAutoMemoryPrompt() を継承しているため、同じ節が二重になります。
            systemPrompt: assembleSystemPrompt({
              base: getCoreSystemPrompt(
                undefined,
                model.modelId,
                undefined,
                'headless',
                this.resolvePeerOutputStyle(),
                this.config.isTodoWriteEnabled(),
                this.config.getCodeModeOnly(),
              ),
              contextFiles: this.config.getUserMemory(),
            }),
          },
          modelConfig: { model: model.modelId },
          runConfig: {
            max_turns: this.arenaConfig?.maxRoundsPerAgent,
            max_time_minutes: this.arenaConfig?.timeoutSeconds
              ? Math.ceil(this.arenaConfig.timeoutSeconds / 60)
              : undefined,
          },
        },
        authOverrides: {
          authType: model.authType,
          apiKey: model.apiKey,
          baseUrl: model.baseUrl,
        },
        chatHistory: this.arenaConfig?.chatHistory,
      },
    };

    debugLogger.info(
      `[buildAgentSpawnConfig] agentId=${agentId}, command=${spawnConfig.command}, cliEntry=${process.argv[1]}, resolvedEntry=${path.resolve(process.argv[1]!)}`,
    );
    debugLogger.info(
      `[buildAgentSpawnConfig] args=${JSON.stringify(spawnConfig.args)}`,
    );
    debugLogger.info(
      `[buildAgentSpawnConfig] cwd=${spawnConfig.cwd}, env keys=${Object.keys(env).join(',')}`,
    );

    return spawnConfig;
  }

  // ─── Private: Status & Results ─────────────────────────────────
  //
  // 日本語
  // 非公開の状態と結果の処理

  /** Decide whether a status transition is valid. Returns the new status or null. （状態遷移が有効か確認し、新しい状態または null を返します。） */
  private resolveTransition(
    current: AgentStatus,
    incoming: AgentStatus,
  ): AgentStatus | null {
    if (current === incoming) return null;
    if (isTerminalStatus(current)) {
      // Allow revival: COMPLETED → RUNNING (agent received new input)
      //
      // 日本語
      // エージェントが新しい入力を受け取った場合は、COMPLETED から RUNNING への復帰を許可します。
      if (
        current === AgentStatus.COMPLETED &&
        incoming === AgentStatus.RUNNING
      ) {
        return incoming;
      }
      return null;
    }
    return incoming;
  }

  private updateAgentStatus(
    agentId: string,
    newStatus: AgentStatus,
    options?: { roundCancelledByUser?: boolean },
  ): void {
    const agent = this.agents.get(agentId);
    if (!agent) {
      return;
    }

    const previousStatus = agent.status;
    agent.status = newStatus;

    this.eventEmitter.emit(ArenaEventType.AGENT_STATUS_CHANGE, {
      sessionId: this.requireConfig().sessionId,
      agentId,
      previousStatus,
      newStatus,
      timestamp: Date.now(),
    });

    const label = agent.model.modelId;

    // Emit a success message when an agent finishes its initial task.
    //
    // 日本語
    // エージェントが最初のタスクを完了したら成功メッセージを通知します。
    if (
      this.sessionStatus === ArenaSessionStatus.RUNNING &&
      previousStatus === AgentStatus.RUNNING &&
      newStatus === AgentStatus.IDLE
    ) {
      if (options?.roundCancelledByUser) {
        this.emitProgress(`Agent ${label} is cancelled by user.`, 'warning');
      } else {
        this.emitProgress(`Agent ${label} finished initial task.`, 'success');
      }
    }

    // Emit progress messages for follow-up transitions (only after
    // the initial task — the session is IDLE once all agents first settle).
    //
    // 日本語
    // 後続の状態変化を進捗として通知します。最初のタスクを終えたエージェントが対象です。
    // 全エージェントが初回の処理を終えるとセッションは IDLE になります。
    if (this.sessionStatus === ArenaSessionStatus.IDLE) {
      if (
        previousStatus === AgentStatus.IDLE &&
        newStatus === AgentStatus.RUNNING
      ) {
        this.emitProgress(`Agent ${label} is working on a follow-up task…`);
      } else if (
        previousStatus === AgentStatus.RUNNING &&
        newStatus === AgentStatus.IDLE
      ) {
        if (options?.roundCancelledByUser) {
          this.emitProgress(`Agent ${label} is cancelled by user.`, 'warning');
        } else {
          this.emitProgress(
            `Agent ${label} finished follow-up task.`,
            'success',
          );
        }
      }
    }

    // Emit AGENT_COMPLETE when agent reaches a terminal status
    //
    // 日本語
    // エージェントが終了状態に達したら AGENT_COMPLETE を通知します。
    if (isTerminalStatus(newStatus)) {
      const result = this.buildAgentResult(agent);

      this.eventEmitter.emit(ArenaEventType.AGENT_COMPLETE, {
        sessionId: this.requireConfig().sessionId,
        agentId,
        result,
        timestamp: Date.now(),
      });

      // Log arena agent completed telemetry
      //
      // 日本語
      // Arena エージェントの完了をテレメトリに記録します。
      const agentTelemetryStatus =
        newStatus === AgentStatus.COMPLETED
          ? ('completed' as const)
          : newStatus === AgentStatus.FAILED
            ? ('failed' as const)
            : ('cancelled' as const);
      logArenaAgentCompleted(
        this.config,
        makeArenaAgentCompletedEvent({
          arena_session_id: this.sessionId ?? '',
          agent_session_id: agent.agentSessionId,
          agent_model_id: agent.model.modelId,
          status: agentTelemetryStatus,
          duration_ms: agent.stats.durationMs,
          rounds: agent.stats.rounds,
          total_tokens: agent.stats.totalTokens,
          input_tokens: agent.stats.inputTokens,
          output_tokens: agent.stats.outputTokens,
          tool_calls: agent.stats.toolCalls,
          successful_tool_calls: agent.stats.successfulToolCalls,
          failed_tool_calls: agent.stats.failedToolCalls,
        }),
      );

      this.callbacks.onAgentComplete?.(result);
    }
  }

  private buildAgentResult(agent: ArenaAgentState): ArenaAgentResult {
    return {
      agentId: agent.agentId,
      model: agent.model,
      status: agent.status,
      worktree: agent.worktree,
      finalText: agent.accumulatedText || undefined,
      error: agent.error,
      stats: { ...agent.stats },
      startedAt: agent.startedAt,
      endedAt: Date.now(),
    };
  }

  // ─── Arena Session Directory ──────────────────────────────────
  //
  // 日本語
  // Arena のセッションディレクトリ

  /**
   * Get the arena session directory for the current session.
   * All status and control files are stored here.
   *
   * Returns the absolute path to the session directory, e.g.
   * `~/.qwen/worktrees/<sessionId>/`.  The directory contains:
   * - `config.json` — consolidated session config + per-agent status
   * - `agents/<safeAgentId>.json` — individual agent status files
   * - `control/` — control signals (shutdown, cancel)
   *
   * 日本語
   * 現在の Arena セッションのディレクトリを取得します。状態ファイルと制御ファイルをすべてここに保存します。
   * ~/.qwen/worktrees/<sessionId>/ のような絶対パスを返します。config.json はセッション設定と各エージェントの状態をまとめたファイルです。agents/<safeAgentId>.json は個別の状態ファイルで、control/ にはシャットダウンやキャンセルのシグナルがあります。
   */
  getArenaSessionDir(): string {
    if (!this.arenaConfig) {
      throw new Error('Arena config not initialized');
    }
    return GitWorktreeService.getSessionDir(
      this.worktreeDirName!,
      this.arenaBaseDir,
    );
  }

  // ─── Private: Polling & Control Signals ──────────────────────
  //
  // 日本語
  // 非公開のポーリングと制御シグナルの処理

  /**
   * Wait for all agents to reach IDLE or TERMINATED state.
   * Returns true if all agents settled, false if timeout was reached.
   *
   * 日本語
   * すべてのエージェントが IDLE または TERMINATED になるまで待ちます。全件が該当状態になれば true、時間切れに達したら false を返します。
   */
  private waitForAllAgentsSettled(timeoutMs?: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const checkSettled = () => {
        for (const agent of this.agents.values()) {
          if (!isSettledStatus(agent.status)) {
            return false;
          }
        }
        return true;
      };

      if (checkSettled()) {
        resolve(true);
        return;
      }

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs !== undefined) {
        timeoutHandle = setTimeout(() => {
          clearInterval(pollHandle);
          resolve(false);
        }, timeoutMs);
      }

      // Re-check periodically (piggybacks on the same polling interval)
      //
      // 日本語
      // 同じポーリング間隔に合わせて定期的に再確認します。
      const pollHandle = setInterval(() => {
        if (checkSettled()) {
          clearInterval(pollHandle);
          if (timeoutHandle) clearTimeout(timeoutHandle);
          resolve(true);
        }
      }, ARENA_POLL_INTERVAL_MS);
    });
  }

  /**
   * Start polling agent status files at a fixed interval.
   *
   * 日本語
   * エージェントの状態ファイルを一定間隔で確認し始めます。
   */
  private startPolling(): void {
    if (this.pollingInterval) {
      return;
    }

    this.pollingInterval = setInterval(() => {
      this.pollAgentStatuses().catch((error) => {
        debugLogger.error('Error polling agent statuses:', error);
      });
    }, ARENA_POLL_INTERVAL_MS);
  }

  /**
   * Stop the polling interval.
   *
   * 日本語
   * 繰り返しのポーリングを止めます。
   */
  private stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
  }

  /**
   * Set up event bridges for in-process agents.
   * Subscribes to each AgentInteractive's events to update ArenaManager state.
   * Listeners are tracked in `eventBridgeCleanups` for teardown.
   *
   * 日本語
   * プロセス内のエージェント用にイベントの中継を設定します。各 AgentInteractive のイベントを購読して ArenaManager の状態を更新します。終了時に解除できるよう、リスナーを eventBridgeCleanups で管理します。
   */
  private setupInProcessEventBridge(backend: InProcessBackend): void {
    for (const agent of this.agents.values()) {
      const interactive = backend.getAgent(agent.agentId);
      if (!interactive) continue;

      const emitter = interactive.getEventEmitter();
      if (!emitter) continue;

      // AgentInteractive emits canonical AgentStatus values — no mapping needed.
      //
      // 日本語
      // AgentInteractive は正式な AgentStatus の値で通知するので、変換は要りません。

      const syncStats = () => {
        const { totalToolCalls, totalDurationMs, ...rest } =
          interactive.getStats();
        Object.assign(agent.stats, rest, {
          toolCalls: totalToolCalls,
          durationMs: totalDurationMs,
        });
      };

      agent.syncStats = syncStats;

      const applyStatus = (
        incoming: AgentStatus,
        options?: { roundCancelledByUser?: boolean },
      ) => {
        const resolved = this.resolveTransition(agent.status, incoming);
        if (!resolved) return;
        if (resolved === AgentStatus.FAILED) {
          agent.error =
            interactive.getLastRoundError() || interactive.getError();
        }
        if (isSettledStatus(resolved)) {
          agent.stats.durationMs = Date.now() - agent.startedAt;
        }
        this.updateAgentStatus(agent.agentId, resolved, options);
      };

      // Sync stats before mapping so counters are up-to-date even when
      // the provider omits usage_metadata events.
      //
      // 日本語
      // 状態を反映する前に統計を同期し、プロバイダーが usage_metadata のイベントを送らない場合も
      // 最新のカウンターを使います。
      const onStatusChange = (event: AgentStatusChangeEvent) => {
        syncStats();
        applyStatus(event.newStatus, {
          roundCancelledByUser: event.roundCancelledByUser,
        });
        // Write status files so external consumers get a consistent
        // file-based view regardless of backend mode.
        //
        // 日本語
        // 状態ファイルを書き、外部の利用側がバックエンドのモードにかかわらず
        // 一貫した情報をファイルから取得できるようにします。
        this.flushInProcessStatusFiles().catch((err) =>
          debugLogger.error('Failed to flush in-process status files:', err),
        );
      };

      const onUsageMetadata = () => {
        syncStats();
        this.flushInProcessStatusFiles().catch((err) =>
          debugLogger.error('Failed to flush in-process status files:', err),
        );
      };

      emitter.on(AgentEventType.STATUS_CHANGE, onStatusChange);
      emitter.on(AgentEventType.USAGE_METADATA, onUsageMetadata);

      // Store cleanup functions so listeners can be removed during teardown
      //
      // 日本語
      // 終了時にリスナーを解除できるよう、後片付けの関数を保存します。
      this.eventBridgeCleanups.push(() => {
        emitter.off(AgentEventType.STATUS_CHANGE, onStatusChange);
        emitter.off(AgentEventType.USAGE_METADATA, onUsageMetadata);
      });

      // Reconcile: if the agent already transitioned before the bridge was
      // attached (e.g. fast completion or createChat failure during spawn),
      // backfill stats and apply its current status now so
      // waitForAllAgentsSettled sees it.
      //
      // 日本語
      // 状態を照合します。中継を取り付けるより前にエージェントの状態が変わっていたら、
      // たとえば短時間で完了した場合や起動中に createChat が失敗した場合は、
      // 現在の統計を取り込み、状態も反映します。
      // こうすると waitForAllAgentsSettled がその状態を参照できます。
      syncStats();
      applyStatus(interactive.getStatus());
    }

    // Flush status files once after reconciliation so that agents which
    // already settled before the bridge was attached still get written to disk.
    //
    // 日本語
    // 照合の後に状態ファイルを一度書き出し、
    // 中継の取り付け前に終わったエージェントの情報もディスクへ残します。
    this.flushInProcessStatusFiles().catch((err) =>
      debugLogger.error('Failed to flush in-process status files:', err),
    );
  }

  /**
   * Remove all event bridge listeners registered by setupInProcessEventBridge.
   *
   * 日本語
   * setupInProcessEventBridge が登録したイベント中継のリスナーをすべて解除します。
   */
  private teardownEventBridge(): void {
    for (const cleanup of this.eventBridgeCleanups) {
      cleanup();
    }
    this.eventBridgeCleanups.length = 0;
  }

  /**
   * Read per-agent status files from `<arenaSessionDir>/agents/` directory.
   * Updates agent stats, emits AGENT_STATS_UPDATE events, and writes a
   * consolidated `status.json` at the arena session root.
   *
   * 日本語
   * <arenaSessionDir>/agents/ からエージェントごとの状態ファイルを読み込みます。エージェントの統計を更新し、AGENT_STATS_UPDATE を送って、Arena セッションのルートに統合した status.json を書き込みます。
   */
  private async pollAgentStatuses(): Promise<void> {
    const sessionDir = this.getArenaSessionDir();
    const agentsDir = path.join(sessionDir, 'agents');
    const consolidatedAgents: Record<string, ArenaStatusFile> = {};

    for (const agent of this.agents.values()) {
      // Only poll agents that are actively working
      //
      // 日本語
      // 作業中のエージェントだけをポーリングします。
      if (
        isSettledStatus(agent.status) ||
        agent.status === AgentStatus.INITIALIZING
      ) {
        continue;
      }

      try {
        const statusPath = path.join(
          agentsDir,
          `${safeAgentId(agent.agentId)}.json`,
        );
        const content = await fs.readFile(statusPath, 'utf-8');
        const statusFile = JSON.parse(content) as ArenaStatusFile;

        // Collect for consolidated file
        //
        // 日本語
        // 統合ファイルに書く情報を集めます。
        consolidatedAgents[agent.agentId] = statusFile;

        // Update agent stats from the status file.
        //
        // 日本語
        // 状態ファイルからエージェントの統計を更新します。
        agent.stats = {
          ...agent.stats,
          ...statusFile.stats,
        };
        if (statusFile.finalSummary) {
          agent.accumulatedText = statusFile.finalSummary;
        }

        // Detect state transitions from the sideband status file
        //
        // 日本語
        // メインの経路とは別の状態ファイルから状態遷移を検出します。
        const resolved = this.resolveTransition(
          agent.status,
          statusFile.status,
        );
        if (resolved) {
          if (resolved === AgentStatus.FAILED && statusFile.error) {
            agent.error = statusFile.error;
          }
          this.updateAgentStatus(agent.agentId, resolved);
        }

        this.callbacks.onAgentStatsUpdate?.(agent.agentId, statusFile.stats);
      } catch (error: unknown) {
        // File may not exist yet (agent hasn't written first status)
        //
        // 日本語
        // エージェントがまだ最初の状態を書いておらず、ファイルが存在しない場合があります。
        if (isNodeError(error) && error.code === 'ENOENT') {
          continue;
        }
        debugLogger.error(
          `Error reading status for agent ${agent.agentId}:`,
          error,
        );
      }
    }

    // Write consolidated status.json at the arena session root
    //
    // 日本語
    // 統合した status.json を Arena セッションのルートへ書き込みます。
    if (Object.keys(consolidatedAgents).length > 0) {
      await this.writeConsolidatedStatus(consolidatedAgents);
    }
  }

  /**
   * Merge agent status data into the arena session's config.json.
   * Reads the existing config, adds/updates `updatedAt` and `agents`,
   * then writes back atomically (temp file → rename).
   *
   * 日本語
   * エージェントの状態を Arena セッションの config.json へ統合します。既存の設定を読み、updatedAt と agents を追加または更新します。一時ファイルに書いてから名前を変更し、不可分に書き戻します。
   */
  private async writeConsolidatedStatus(
    agents: Record<string, ArenaStatusFile>,
  ): Promise<void> {
    const sessionDir = this.getArenaSessionDir();
    const configPath = path.join(sessionDir, 'config.json');

    try {
      // Read existing config.json written by GitWorktreeService
      //
      // 日本語
      // GitWorktreeService が書き込んだ既存の config.json を読みます。
      let config: ArenaConfigFile;
      try {
        const content = await fs.readFile(configPath, 'utf-8');
        config = JSON.parse(content) as ArenaConfigFile;
      } catch {
        // If config.json doesn't exist yet, create a minimal one
        //
        // 日本語
        // config.json がまだなければ、必要最小限のファイルを作ります。
        const arenaConfig = this.requireConfig();
        config = {
          arenaSessionId: arenaConfig.sessionId,
          sourceRepoPath: arenaConfig.sourceRepoPath,
          worktreeNames: arenaConfig.models.map(
            (m) => m.displayName || m.modelId,
          ),
          createdAt: this.startedAt!,
        };
      }

      // Merge in the agent status data
      //
      // 日本語
      // エージェントの状態を取り込みます。
      config.updatedAt = Date.now();
      config.agents = agents;

      await atomicWriteJSON(configPath, config);
    } catch (error) {
      debugLogger.error(
        'Failed to write consolidated status to config.json:',
        error,
      );
    }
  }

  /**
   * Build an ArenaStatusFile snapshot from in-memory agent state.
   *
   * 日本語
   * メモリ上のエージェントの状態から、ArenaStatusFile のスナップショットを組み立てます。
   */
  private buildStatusFile(agent: ArenaAgentState): ArenaStatusFile {
    return {
      agentId: agent.agentId,
      status: agent.status,
      updatedAt: Date.now(),
      rounds: agent.stats.rounds,
      stats: { ...agent.stats },
      finalSummary: null,
      error: agent.error ?? null,
    };
  }

  /**
   * Write status files for all in-process agents and update the
   * consolidated config.json.
   *
   * In PTY mode these files are written by ArenaAgentClient inside each
   * child process. In in-process mode there is no child process, so the
   * ArenaManager writes them directly so that external consumers
   * (e.g. an orchestrating agent) get a consistent file-based view
   * regardless of backend.
   *
   * 日本語
   * 全てのプロセス内エージェントの状態ファイルを書き、統合した config.json を更新します。
   * PTY モードでは各子プロセスの ArenaAgentClient がファイルを書きます。プロセス内モードに子プロセスはないため、ArenaManager が直接書きます。起動を管理する外部エージェントなどが、バックエンドによらず同じ情報をファイルから取得できます。
   */
  private async flushInProcessStatusFiles(): Promise<void> {
    const sessionDir = this.getArenaSessionDir();
    const agentsDir = path.join(sessionDir, 'agents');
    await fs.mkdir(agentsDir, { recursive: true });

    const consolidatedAgents: Record<string, ArenaStatusFile> = {};

    for (const agent of this.agents.values()) {
      const statusFile = this.buildStatusFile(agent);
      const filePath = path.join(
        agentsDir,
        `${safeAgentId(agent.agentId)}.json`,
      );
      await atomicWriteJSON(filePath, statusFile);
      consolidatedAgents[agent.agentId] = statusFile;
    }

    if (Object.keys(consolidatedAgents).length > 0) {
      await this.writeConsolidatedStatus(consolidatedAgents);
    }
  }

  /**
   * Write a control signal to the arena session's control/ directory.
   * The child agent consumes (reads + deletes) this file.
   *
   * 日本語
   * Arena セッションの control/ に制御シグナルを書き込みます。子エージェントがファイルを読んで削除することで、一度だけ消費します。
   */
  async sendControlSignal(
    agentId: string,
    type: ArenaControlSignal['type'],
    reason: string,
  ): Promise<void> {
    const agent = this.agents.get(agentId);
    if (!agent) {
      debugLogger.error(
        `Cannot send control signal: agent ${agentId} not found`,
      );
      return;
    }

    const controlSignal: ArenaControlSignal = {
      type,
      reason,
      timestamp: Date.now(),
    };

    const sessionDir = this.getArenaSessionDir();
    const controlDir = path.join(sessionDir, 'control');
    const controlPath = path.join(controlDir, `${safeAgentId(agentId)}.json`);

    try {
      await fs.mkdir(controlDir, { recursive: true });
      await fs.writeFile(
        controlPath,
        JSON.stringify(controlSignal, null, 2),
        'utf-8',
      );
      debugLogger.info(
        `Sent ${type} control signal to agent ${agentId}: ${reason}`,
      );
    } catch (error) {
      debugLogger.error(
        `Failed to send control signal to agent ${agentId}:`,
        error,
      );
    }
  }

  private getAgentTranscript(
    agentId: string,
  ): ArenaTranscriptEntry[] | undefined {
    if (this.backend?.type !== DISPLAY_MODE.IN_PROCESS) {
      return undefined;
    }

    const interactive = (this.backend as InProcessBackend).getAgent(agentId);
    const messages = interactive?.getMessages();
    if (!messages || messages.length === 0) {
      return undefined;
    }

    return messages.map((message) => ({
      role: message.role,
      content: message.content,
      thought: message.thought,
      metadata: message.metadata,
      timestamp: message.timestamp,
    }));
  }

  private getFinalTextFromTranscript(
    transcript: ArenaTranscriptEntry[] | undefined,
  ): string | undefined {
    if (!transcript) return undefined;
    // Shared with TeamManager's pre-attach recovery: the most recent
    // non-empty, non-thought assistant message wins.
    //
    // 日本語
    // TeamManager が取り付け前の出力を復旧する処理と同じ規則です。
    // 思考部分ではなく、空でもない最新のアシスタントメッセージを使います。
    return lastVisibleAnswer(transcript);
  }

  private async addApproachSummaries(
    summaryInputs: ArenaSummaryInput[],
  ): Promise<void> {
    await Promise.all(
      summaryInputs.map(async (summaryInput) => {
        summaryInput.result.approachSummary =
          await this.generateAgentApproachSummary(summaryInput);
      }),
    );
  }

  private async generateAgentApproachSummary(
    summaryInput: ArenaSummaryInput,
  ): Promise<string> {
    const { result } = summaryInput;

    try {
      const response = await runSideQuery(this.config, {
        purpose: 'arena-approach-summary',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: this.buildAgentApproachSummaryPrompt(summaryInput),
              },
            ],
          },
        ],
        abortSignal: AbortSignal.timeout(ARENA_SUMMARY_TIMEOUT_MS),
      });

      return (
        parseApproachSummaryResponse(response.text)?.trim() ||
        buildFallbackApproachSummary(result)
      );
    } catch (error) {
      debugLogger.error(
        `Failed to generate Arena approach summary for ${result.agentId}:`,
        error,
      );
      return buildFallbackApproachSummary(result);
    }
  }

  private buildAgentApproachSummaryPrompt({
    result: agent,
    transcript,
  }: ArenaSummaryInput): string {
    const payload = {
      task: this.arenaConfig?.task ?? '',
      instruction:
        'Summarize this Arena agent approach for user comparison. Use git diff as the source of truth for what changed. Use transcript/finalText only to infer intent and architectural decisions. Do not pick a winner. Return only compact JSON: {"summary":"one sentence summary"}.',
      agent: {
        agentId: agent.agentId,
        model: agent.model.modelId,
        status: agent.status,
        metrics: {
          files: agent.diffSummary?.files.length ?? 0,
          additions: agent.diffSummary?.additions ?? 0,
          deletions: agent.diffSummary?.deletions ?? 0,
          tokens: agent.stats.totalTokens,
          durationMs: agent.stats.durationMs,
          toolCalls: agent.stats.toolCalls,
        },
        files: agent.diffSummary?.files ?? [],
        finalText: truncateForPrompt(agent.finalText ?? '', 2_000),
        transcript: truncateForPrompt(formatTranscript(transcript), 6_000),
        diff: truncateForPrompt(agent.diff ?? '', ARENA_SUMMARY_MAX_DIFF_CHARS),
      },
    };

    return JSON.stringify(payload, null, 2);
  }

  private async collectResults(): Promise<ArenaSessionResult> {
    if (!this.arenaConfig) {
      throw new Error('Arena config not initialized');
    }

    const agents: ArenaAgentResult[] = [];
    const summaryInputs: ArenaSummaryInput[] = [];

    for (const agent of this.agents.values()) {
      const result = this.buildAgentResult(agent);
      const transcript = this.getAgentTranscript(agent.agentId);
      result.finalText =
        result.finalText ?? this.getFinalTextFromTranscript(transcript);

      // Get diff for agents that finished their task (IDLE or COMPLETED)
      //
      // 日本語
      // タスクが終了したエージェント（IDLE または COMPLETED）の差分を取得します。
      if (isSuccessStatus(agent.status)) {
        try {
          result.diff = await this.worktreeService.getWorktreeDiff(
            agent.worktree.path,
          );
          result.diffSummary = summarizeUnifiedDiff(result.diff);
          result.modifiedFiles = result.diffSummary.files.map(
            (file) => file.path,
          );
        } catch (error) {
          debugLogger.error(
            `Failed to get diff for agent ${agent.agentId}:`,
            error,
          );
        }
      }
      result.diffSummary ??= summarizeUnifiedDiff(result.diff);
      result.modifiedFiles ??= result.diffSummary.files.map(
        (file) => file.path,
      );

      agents.push(result);
      summaryInputs.push({ result, transcript });
    }

    await this.addApproachSummaries(summaryInputs);

    const endedAt = Date.now();

    return {
      sessionId: this.arenaConfig.sessionId,
      task: this.arenaConfig.task,
      status: this.sessionStatus,
      agents,
      startedAt: this.startedAt!,
      endedAt,
      totalDurationMs: endedAt - this.startedAt!,
      wasRepoInitialized: false,
    };
  }
}

function toApprovalMode(mode: string | undefined): ApprovalMode | undefined {
  if (!mode) {
    return undefined;
  }
  return APPROVAL_MODES.includes(mode as ApprovalMode)
    ? (mode as ApprovalMode)
    : undefined;
}

function truncateForPrompt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...[truncated]`;
}

function formatTranscript(
  transcript: ArenaTranscriptEntry[] | undefined,
): string {
  if (!transcript || transcript.length === 0) {
    return '';
  }

  const lines: string[] = [];
  for (const entry of transcript) {
    if (entry.thought) continue;
    const metadata = entry.metadata ?? {};
    const toolName =
      typeof metadata['toolName'] === 'string'
        ? metadata['toolName']
        : undefined;
    const success =
      typeof metadata['success'] === 'boolean'
        ? metadata['success']
        : undefined;
    const label = toolName ? `${entry.role}:${toolName}` : entry.role;
    const suffix =
      success === undefined ? '' : ` (${success ? 'ok' : 'failed'})`;
    lines.push(`${label}${suffix}: ${entry.content}`);
  }

  return truncateForPrompt(
    lines.join('\n'),
    ARENA_SUMMARY_MAX_TRANSCRIPT_CHARS,
  );
}

function parseApproachSummaryResponse(text: string): string | undefined {
  const jsonText = extractJsonObject(text);
  if (!jsonText) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(jsonText) as unknown;
    if (!isRecord(parsed)) {
      return undefined;
    }
    const summary = parsed['summary'];
    if (typeof summary === 'string') {
      return summary;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function extractJsonObject(text: string): string | null {
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    return null;
  }
  return text.slice(firstBrace, lastBrace + 1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

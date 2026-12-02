/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * TmuxBackend は tmux の分割ペインを使う Backend の実装です。
 * tmux 内では左側約 30% のリーダーペインでメインプロセスが動き、右側にエージェントのペインが並びます。`main-vertical` レイアウトで、図の Agent 1、Agent 2、Agent 3 は上から下の順です。
 * tmux の外では専用の tmux サーバーを作成し、独立したセッションとウィンドウ内に `tiled` レイアウトでペインを配置します。
 * @fileoverview TmuxBackend implements Backend using tmux split-pane.
 *
 * Layout (inside tmux): main process on the left (leader pane ~30%),
 * agent panes on the right, arranged via `main-vertical`.
 *
 * ┌────────────┬──────────────────────────────────┐
 * │            │             Agent 1              │
 * │   Leader   ├──────────────────────────────────┤
 * │   (30%)    │             Agent 2              │
 * │            ├──────────────────────────────────┤
 * │            │             Agent 3              │
 * └────────────┴──────────────────────────────────┘
 *
 * Outside tmux: a dedicated tmux server is created and panes are arranged
 * using `tiled` layout in a separate session/window.
 */

import { createDebugLogger } from '../../utils/debugLogger.js';
import type { AnsiOutput } from '../../utils/terminalSerializer.js';
import { DISPLAY_MODE } from './types.js';
import type { AgentSpawnConfig, AgentExitCallback, Backend } from './types.js';
import {
  verifyTmux,
  tmuxCurrentWindowTarget,
  tmuxCurrentPaneId,
  tmuxHasSession,
  tmuxHasWindow,
  tmuxNewSession,
  tmuxNewWindow,
  tmuxSplitWindow,
  tmuxSendKeys,
  tmuxSelectPane,
  tmuxSelectPaneTitle,
  tmuxSelectPaneStyle,
  tmuxSelectLayout,
  tmuxListPanes,
  tmuxSetOption,
  tmuxRespawnPane,
  tmuxKillPane,
  tmuxKillSession,
  tmuxResizePane,
  tmuxGetFirstPaneId,
  type TmuxPaneInfo,
} from './tmux-commands.js';

const debugLogger = createDebugLogger('TMUX_BACKEND');

/** Polling interval for exit detection (ms) （終了を検出するためのポーリング間隔（ミリ秒）です。） */
const EXIT_POLL_INTERVAL_MS = 500;

/** Default tmux server name prefix (for -L) when running outside tmux.
 *
 * 日本語
 * tmux の外で使うサーバー名の既定の接頭辞（-L 用）です。実際の名前は `${prefix}-${process.pid}` となり、リーダープロセスごとに分離されます。
 *  Actual name is `${prefix}-${process.pid}` so each leader process is isolated. */
const TMUX_SERVER_PREFIX = 'arena-server';
/** Default tmux session name when running outside tmux （tmux の外で使う既定のセッション名です。） */
const DEFAULT_TMUX_SESSION = 'arena-view';
/** Default tmux window name when running outside tmux （tmux の外で使う既定のウィンドウ名です。） */
const DEFAULT_TMUX_WINDOW = 'arena-view';
/** Default leader pane width percent (main pane) （リーダーペイン（メインペイン）の幅の既定の割合です。） */
const DEFAULT_LEADER_WIDTH_PERCENT = 30;
/** Default first split percent (right side) （最初の分割で右側に割り当てる既定の割合です。） */
const DEFAULT_FIRST_SPLIT_PERCENT = 70;
/** Default pane border format （ペインの枠の既定の書式です。） */
const DEFAULT_PANE_BORDER_FORMAT = '#{pane_title}';
/** Layout settle delays （レイアウトが落ち着くまでの待機時間です。） */
const INTERNAL_LAYOUT_SETTLE_MS = 200;
const EXTERNAL_LAYOUT_SETTLE_MS = 120;

interface TmuxAgentPane {
  agentId: string;
  paneId: string;
  status: 'running' | 'exited';
  exitCode: number;
}

interface ResolvedTmuxOptions {
  serverName: string;
  sessionName: string;
  windowName: string;
  paneTitle: string;
  paneBorderStyle?: string;
  paneActiveBorderStyle?: string;
  paneBorderFormat: string;
  paneBorderStatus?: 'top' | 'bottom' | 'off';
  leaderPaneWidthPercent: number;
  firstSplitPercent: number;
}

export class TmuxBackend implements Backend {
  readonly type = DISPLAY_MODE.TMUX;

  /** The pane ID where the main process runs (left side) （メインプロセスを実行する左側のペインの ID です。） */
  private mainPaneId = '';
  /** Window target (session:window) （対象のウィンドウを session:window の形式で表します。） */
  private windowTarget = '';
  /** Whether we are running inside tmux （tmux の中で実行中かどうかを示します。） */
  private insideTmux = false;
  /** External tmux server name (when outside tmux) （tmux の外で実行する場合の外部 tmux サーバー名です。） */
  private serverName: string | null = null;
  /** External tmux session name (when outside tmux) （tmux の外で実行する場合の外部 tmux セッション名です。） */
  private sessionName: string | null = null;
  /** External tmux window name (when outside tmux) （tmux の外で実行する場合の外部 tmux ウィンドウ名です。） */
  private windowName: string | null = null;

  private panes: Map<string, TmuxAgentPane> = new Map();
  private agentOrder: string[] = [];
  private activeAgentId: string | null = null;
  private onExitCallback: AgentExitCallback | null = null;
  private exitPollTimer: NodeJS.Timeout | null = null;
  private initialized = false;
  /** Whether cleanup() has been called （cleanup() が呼ばれたかどうかを示します。） */
  private cleanedUp = false;
  /** Number of agents currently being spawned asynchronously （現在、非同期で起動中のエージェント数です。） */
  private pendingSpawns = 0;
  /** Queue to serialize spawn operations (prevents race conditions) （起動操作を直列化し、競合を防ぐキューです。） */
  private spawnQueue: Promise<void> = Promise.resolve();
  async init(): Promise<void> {
    if (this.initialized) return;

    // Verify tmux is available and version is sufficient
    //
    // 日本語
    // tmux が利用可能で、必要なバージョンを満たすことを確認します。
    await verifyTmux();

    this.insideTmux = Boolean(process.env['TMUX']);

    if (this.insideTmux) {
      // Get the current pane ID (this is where the main process runs)
      //
      // 日本語
      // メインプロセスが実行されている現在のペインの ID を取得します。
      this.mainPaneId = await tmuxCurrentPaneId();
      this.windowTarget = await tmuxCurrentWindowTarget();
      debugLogger.info(
        `Initialized inside tmux: pane ${this.mainPaneId}, window ${this.windowTarget}`,
      );
    } else {
      debugLogger.info(
        'Initialized outside tmux; will use external tmux server',
      );
    }

    this.initialized = true;
  }

  // ─── Agent Lifecycle ────────────────────────────────────────
  //
  // 日本語
  // ─── エージェントのライフサイクル ───

  async spawnAgent(config: AgentSpawnConfig): Promise<void> {
    if (!this.initialized) {
      throw new Error('TmuxBackend not initialized. Call init() first.');
    }
    if (this.panes.has(config.agentId)) {
      throw new Error(`Agent "${config.agentId}" already exists.`);
    }

    // Build the shell command string for the agent
    //
    // 日本語
    // エージェント用のシェルコマンド文字列を組み立てます。
    const cmd = this.buildShellCommand(config);

    // Track pending spawn so waitForAll/allExited don't return
    // prematurely before the pane is registered.
    //
    // 日本語
    // 起動処理が進行中であることを記録し、ペインの登録前に
    // waitForAll や allExited が早まって戻るのを防ぎます。
    this.pendingSpawns++;

    // Chain spawn operations to ensure they run sequentially.
    // This prevents race conditions where multiple agents all see
    // panes.size === 0 and try to split from mainPaneId.
    //
    // 日本語
    // 起動操作を連結し、必ず順番に実行します。
    // 複数のエージェントが同時に panes.size === 0 と判断して
    // mainPaneId から分割しようとする競合を防ぐためです。
    const spawnPromise = this.spawnQueue.then(() =>
      this.spawnAgentAsync(config, cmd),
    );
    this.spawnQueue = spawnPromise;

    // Wait for this specific spawn to complete
    //
    // 日本語
    // 今回の起動操作が完了するのを待ちます。
    await spawnPromise;
  }

  private async spawnAgentAsync(
    config: AgentSpawnConfig,
    cmd: string,
  ): Promise<void> {
    const { agentId } = config;
    const options = this.resolveTmuxOptions(config);

    debugLogger.info(
      `[spawnAgentAsync] Starting spawn for agent "${agentId}", mainPane="${this.mainPaneId}", currentPanesCount=${this.panes.size}`,
    );
    try {
      let paneId = '';
      if (this.insideTmux) {
        paneId = await this.spawnInsideTmux(cmd, options);
      } else {
        paneId = await this.spawnOutsideTmux(config, cmd, options);
      }

      const serverName = this.getServerName();

      // Set remain-on-exit so we can detect when the process exits
      //
      // 日本語
      // プロセスの終了を検出できるよう、remain-on-exit を設定します。
      await tmuxSetOption(paneId, 'remain-on-exit', 'on', serverName);

      // Apply pane title/border styling
      //
      // 日本語
      // ペインのタイトルと枠のスタイルを適用します。
      await this.applyPaneDecorations(paneId, options, serverName);

      if (this.insideTmux) {
        await this.applyInsideLayout(options);
        await this.sleep(INTERNAL_LAYOUT_SETTLE_MS);
        // Keep focus on the main pane
        //
        // 日本語
        // メインペインのフォーカスを維持します。
        await tmuxSelectPane(this.mainPaneId);
        this.triggerMainProcessRedraw();
      } else {
        await this.applyExternalLayout(serverName);
        await this.sleep(EXTERNAL_LAYOUT_SETTLE_MS);
      }

      const agentPane: TmuxAgentPane = {
        agentId,
        paneId,
        status: 'running',
        exitCode: 0,
      };

      this.panes.set(agentId, agentPane);
      this.agentOrder.push(agentId);

      // First agent becomes active
      //
      // 日本語
      // 最初のエージェントをアクティブにします。
      if (this.activeAgentId === null) {
        this.activeAgentId = agentId;
      }

      // Start exit polling if not already running
      //
      // 日本語
      // 終了検出のポーリングがまだ動作していなければ開始します。
      this.startExitPolling();

      debugLogger.info(
        `[spawnAgentAsync] Spawned agent "${agentId}" in pane ${paneId} — SUCCESS`,
      );
    } catch (error) {
      debugLogger.error(
        `[spawnAgentAsync] Failed to spawn agent "${agentId}":`,
        error,
      );
      // Still register the agent as failed so exit callback fires
      //
      // 日本語
      // 起動に失敗したエージェントも失敗状態で登録し、終了コールバックが呼ばれるようにします。
      this.panes.set(agentId, {
        agentId,
        paneId: '',
        status: 'exited',
        exitCode: 1,
      });
      this.agentOrder.push(agentId);
      this.onExitCallback?.(agentId, 1, null);
    } finally {
      this.pendingSpawns--;
    }
  }

  /**
   * Trigger terminal redraw in main process after pane layout changes.
   * Uses multiple methods to ensure Ink picks up the new terminal size.
   *
   * 日本語
   * ペインの配置が変わった後、メインプロセスの端末を再描画します。Ink が新しい端末サイズを認識できるよう、複数の方法を使います。
   */
  private triggerMainProcessRedraw(): void {
    if (!this.insideTmux) return;
    // Small delay to let tmux finish the resize operation
    //
    // 日本語
    // tmux がサイズ変更を終えるまで少し待ちます。
    setTimeout(() => {
      try {
        // Method 1: Emit resize event on stdout (Ink listens to this)
        //
        // 日本語
        // 方法 1。stdout で resize イベントを発行します。Ink はこのイベントを購読しています。
        if (process.stdout.isTTY) {
          process.stdout.emit('resize');
          debugLogger.info(
            '[triggerMainProcessRedraw] Emitted stdout resize event',
          );
        }

        // Method 2: Send SIGWINCH signal
        //
        // 日本語
        // 方法 2。SIGWINCH シグナルを送ります。
        process.kill(process.pid, 'SIGWINCH');
        debugLogger.info('[triggerMainProcessRedraw] Sent SIGWINCH');
      } catch (error) {
        debugLogger.info(`[triggerMainProcessRedraw] Failed: ${error}`);
      }
    }, 100);
  }

  stopAgent(agentId: string): void {
    const pane = this.panes.get(agentId);
    if (!pane || pane.status !== 'running') return;
    // Kill the pane outright — a single Ctrl-C only cancels the current
    // turn in interactive CLI agents and does not reliably exit the process.
    //
    // 日本語
    // ペインを直接終了します。対話型 CLI のエージェントは、Ctrl-C を 1 回押しても現在の
    // ターンがキャンセルされるだけで、プロセスが必ず終了するわけではありません。
    if (pane.paneId) {
      void tmuxKillPane(pane.paneId, this.getServerName());
    }
    pane.status = 'exited';
    debugLogger.info(`Killed pane for agent "${agentId}"`);
  }

  stopAll(): void {
    for (const [agentId, pane] of this.panes.entries()) {
      if (pane.status === 'running') {
        if (pane.paneId) {
          void tmuxKillPane(pane.paneId, this.getServerName());
        }
        pane.status = 'exited';
        debugLogger.info(`Killed pane for agent "${agentId}"`);
      }
    }
  }

  async cleanup(): Promise<void> {
    this.cleanedUp = true;
    this.stopExitPolling();

    // Kill all agent panes (but not the main pane)
    //
    // 日本語
    // メインペインを残し、すべてのエージェントペインを閉じます。
    for (const pane of this.panes.values()) {
      if (pane.paneId) {
        try {
          await tmuxKillPane(pane.paneId, this.getServerName());
          debugLogger.info(`Killed agent pane ${pane.paneId}`);
        } catch (_error) {
          // Pane may already be gone
          //
          // 日本語
          // ペインはすでに閉じている場合があります。
          debugLogger.info(
            `Failed to kill pane ${pane.paneId} (may already be gone)`,
          );
        }
      }
    }

    // Kill the external tmux session/server if we created one
    //
    // 日本語
    // 自分で作成した外部 tmux セッションまたはサーバーがあれば終了します。
    if (!this.insideTmux && this.sessionName && this.serverName) {
      try {
        await tmuxKillSession(this.sessionName, this.serverName);
        debugLogger.info(
          `Killed external tmux session "${this.sessionName}" on server "${this.serverName}"`,
        );
      } catch (_error) {
        debugLogger.info(
          `Failed to kill external tmux session (may already be gone)`,
        );
      }
    }

    this.panes.clear();
    this.agentOrder = [];
    this.activeAgentId = null;
    this.serverName = null;
    this.sessionName = null;
    this.windowName = null;
    this.windowTarget = '';
    this.mainPaneId = '';
  }

  setOnAgentExit(callback: AgentExitCallback): void {
    this.onExitCallback = callback;
  }

  async waitForAll(timeoutMs?: number): Promise<boolean> {
    if (this.allExited() || this.cleanedUp) return this.allExited();

    return new Promise<boolean>((resolve) => {
      let timeoutHandle: NodeJS.Timeout | undefined;

      const checkInterval = setInterval(() => {
        if (this.allExited() || this.cleanedUp) {
          clearInterval(checkInterval);
          if (timeoutHandle) clearTimeout(timeoutHandle);
          resolve(this.allExited());
        }
      }, EXIT_POLL_INTERVAL_MS);

      if (timeoutMs !== undefined) {
        timeoutHandle = setTimeout(() => {
          clearInterval(checkInterval);
          resolve(false);
        }, timeoutMs);
      }
    });
  }

  // ─── Active Agent & Navigation ──────────────────────────────
  //
  // 日本語
  // ─── アクティブなエージェントと切り替え操作 ───

  switchTo(agentId: string): void {
    if (!this.panes.has(agentId)) {
      throw new Error(`Agent "${agentId}" not found.`);
    }
    const pane = this.panes.get(agentId)!;
    this.activeAgentId = agentId;
    void tmuxSelectPane(pane.paneId, this.getServerName());
  }

  switchToNext(): void {
    if (this.agentOrder.length <= 1) return;
    const currentIndex = this.agentOrder.indexOf(this.activeAgentId ?? '');
    const nextIndex = (currentIndex + 1) % this.agentOrder.length;
    this.switchTo(this.agentOrder[nextIndex]!);
  }

  switchToPrevious(): void {
    if (this.agentOrder.length <= 1) return;
    const currentIndex = this.agentOrder.indexOf(this.activeAgentId ?? '');
    const prevIndex =
      (currentIndex - 1 + this.agentOrder.length) % this.agentOrder.length;
    this.switchTo(this.agentOrder[prevIndex]!);
  }

  getActiveAgentId(): string | null {
    return this.activeAgentId;
  }

  // ─── Screen Capture ─────────────────────────────────────────
  //
  // 日本語
  // ─── 画面のキャプチャー ───

  getActiveSnapshot(): AnsiOutput | null {
    if (!this.activeAgentId) return null;
    return this.getAgentSnapshot(this.activeAgentId);
  }

  getAgentSnapshot(
    agentId: string,
    _scrollOffset: number = 0,
  ): AnsiOutput | null {
    // tmux panes are rendered by tmux itself. capture-pane is available
    // but returns raw text. For the progress bar we don't need snapshots;
    // full rendering is handled by tmux directly.
    // Return null — the UI doesn't use snapshots for split-pane backends.
    //
    // 日本語
    // tmux のペインは tmux 自身が描画します。capture-pane も利用できますが、
    // 返るのは生のテキストです。進捗バーにスナップショットは不要で、
    // 画面全体の描画は tmux が直接行います。
    // 分割ペインを使うバックエンドでは UI がスナップショットを使用しないため、null を返します。
    return null;
  }

  getAgentScrollbackLength(_agentId: string): number {
    // Scrollback is managed by tmux, not by us
    //
    // 日本語
    // 過去の出力へのスクロールは tmux が管理します。
    return 0;
  }

  // ─── Input ──────────────────────────────────────────────────
  //
  // 日本語
  // ─── 入力 ───

  forwardInput(data: string): boolean {
    if (!this.activeAgentId) return false;
    return this.writeToAgent(this.activeAgentId, data);
  }

  writeToAgent(agentId: string, data: string): boolean {
    const pane = this.panes.get(agentId);
    if (!pane || pane.status !== 'running') return false;
    void tmuxSendKeys(
      pane.paneId,
      data,
      { literal: true },
      this.getServerName(),
    );
    return true;
  }

  // ─── Resize ─────────────────────────────────────────────────
  //
  // 日本語
  // ─── サイズ変更 ───

  resizeAll(_cols: number, _rows: number): void {
    // tmux manages pane sizes automatically based on the terminal window
    //
    // 日本語
    // tmux は端末ウィンドウの大きさに合わせてペインのサイズを自動調整します。
  }

  // ─── External Session Info ─────────────────────────────────
  //
  // 日本語
  // ─── 外部セッションの情報 ───

  getAttachHint(): string | null {
    if (this.insideTmux) {
      return null;
    }
    // When outside tmux, the server name is determined at init time
    // (per-process unique). Return the attach command even before
    // ensureExternalSession runs, since the server name is deterministic.
    //
    // 日本語
    // tmux の外では、サーバー名を初期化時にプロセスごとに一意に決めます。
    // サーバー名はあらかじめ決定できるので、ensureExternalSession の実行前でも
    // アタッチ用のコマンドを返します。
    const server = this.serverName ?? `${TMUX_SERVER_PREFIX}-${process.pid}`;
    return `tmux -L ${server} a`;
  }

  // ─── Private ────────────────────────────────────────────────
  //
  // 日本語
  // ─── 非公開の実装 ───

  private resolveTmuxOptions(config: AgentSpawnConfig): ResolvedTmuxOptions {
    const opts = config.backend?.tmux ?? {};
    return {
      serverName: opts.serverName ?? `${TMUX_SERVER_PREFIX}-${process.pid}`,
      sessionName: opts.sessionName ?? DEFAULT_TMUX_SESSION,
      windowName: opts.windowName ?? DEFAULT_TMUX_WINDOW,
      paneTitle: opts.paneTitle ?? config.agentId,
      paneBorderStyle: opts.paneBorderStyle,
      paneActiveBorderStyle: opts.paneActiveBorderStyle,
      paneBorderFormat: opts.paneBorderFormat ?? DEFAULT_PANE_BORDER_FORMAT,
      paneBorderStatus:
        opts.paneBorderStatus ?? (this.insideTmux ? undefined : 'top'),
      leaderPaneWidthPercent:
        opts.leaderPaneWidthPercent ?? DEFAULT_LEADER_WIDTH_PERCENT,
      firstSplitPercent: opts.firstSplitPercent ?? DEFAULT_FIRST_SPLIT_PERCENT,
    };
  }

  private getServerName(): string | undefined {
    return this.insideTmux ? undefined : (this.serverName ?? undefined);
  }

  private async ensureExternalSession(
    config: AgentSpawnConfig,
    options: ResolvedTmuxOptions,
  ): Promise<void> {
    if (
      this.windowTarget &&
      this.serverName &&
      this.sessionName &&
      this.windowName
    ) {
      return;
    }

    this.serverName = options.serverName;
    this.sessionName = options.sessionName;
    this.windowName = options.windowName;

    const serverName = this.serverName;
    const sessionExists = await tmuxHasSession(this.sessionName, serverName);

    if (!sessionExists) {
      await tmuxNewSession(
        this.sessionName,
        {
          cols: config.cols,
          rows: config.rows,
          windowName: this.windowName,
        },
        serverName,
      );
    }

    const windowExists = sessionExists
      ? await tmuxHasWindow(this.sessionName, this.windowName, serverName)
      : true;

    if (!windowExists) {
      await tmuxNewWindow(this.sessionName, this.windowName, serverName);
    }

    this.windowTarget = `${this.sessionName}:${this.windowName}`;

    if (!this.mainPaneId) {
      this.mainPaneId = await tmuxGetFirstPaneId(this.windowTarget, serverName);
    }
  }

  private async spawnInsideTmux(
    cmd: string,
    options: ResolvedTmuxOptions,
  ): Promise<string> {
    if (!this.windowTarget) {
      throw new Error('Tmux window target not initialized.');
    }

    const panes = await tmuxListPanes(this.windowTarget);
    const paneCount = panes.length;
    if (paneCount === 1) {
      debugLogger.info(
        `[spawnInsideTmux] First agent — split -h -l ${options.firstSplitPercent}% from ${this.mainPaneId}`,
      );
      return await tmuxSplitWindow(this.mainPaneId, {
        horizontal: true,
        percent: options.firstSplitPercent,
        command: cmd,
      });
    }

    const splitTarget = this.pickMiddlePane(panes).paneId;
    const horizontal = this.shouldSplitHorizontally(paneCount);
    debugLogger.info(
      `[spawnInsideTmux] Split from middle pane ${splitTarget} (${paneCount} panes, ${horizontal ? 'horizontal' : 'vertical'})`,
    );
    return await tmuxSplitWindow(splitTarget, {
      horizontal,
      command: cmd,
    });
  }

  private async spawnOutsideTmux(
    config: AgentSpawnConfig,
    cmd: string,
    options: ResolvedTmuxOptions,
  ): Promise<string> {
    await this.ensureExternalSession(config, options);
    if (!this.windowTarget) {
      throw new Error('External tmux window target not initialized.');
    }

    const serverName = this.getServerName();

    if (this.panes.size === 0) {
      const firstPaneId = await tmuxGetFirstPaneId(
        this.windowTarget,
        serverName,
      );
      this.mainPaneId = firstPaneId;
      debugLogger.info(
        `[spawnOutsideTmux] First agent — respawn in pane ${firstPaneId}`,
      );
      await tmuxRespawnPane(firstPaneId, cmd, serverName);
      return firstPaneId;
    }

    const panes = await tmuxListPanes(this.windowTarget, serverName);
    const splitTarget = this.pickMiddlePane(panes).paneId;
    const horizontal = this.shouldSplitHorizontally(panes.length);
    debugLogger.info(
      `[spawnOutsideTmux] Split from middle pane ${splitTarget} (${panes.length} panes, ${horizontal ? 'horizontal' : 'vertical'})`,
    );
    return await tmuxSplitWindow(
      splitTarget,
      { horizontal, command: cmd },
      serverName,
    );
  }

  private pickMiddlePane(panes: TmuxPaneInfo[]): TmuxPaneInfo {
    if (panes.length === 0) {
      throw new Error('No panes available to split.');
    }
    return panes[Math.floor(panes.length / 2)]!;
  }

  private shouldSplitHorizontally(paneCount: number): boolean {
    return paneCount % 2 === 1;
  }

  private async applyPaneDecorations(
    paneId: string,
    options: ResolvedTmuxOptions,
    serverName?: string,
  ): Promise<void> {
    if (!this.windowTarget) return;

    if (options.paneBorderStatus) {
      await tmuxSetOption(
        this.windowTarget,
        'pane-border-status',
        options.paneBorderStatus,
        serverName,
      );
    }

    if (options.paneBorderFormat) {
      await tmuxSetOption(
        this.windowTarget,
        'pane-border-format',
        options.paneBorderFormat,
        serverName,
      );
    }

    if (options.paneBorderStyle) {
      await tmuxSetOption(
        this.windowTarget,
        'pane-border-style',
        options.paneBorderStyle,
        serverName,
      );
      await tmuxSelectPaneStyle(paneId, options.paneBorderStyle, serverName);
    }

    if (options.paneActiveBorderStyle) {
      await tmuxSetOption(
        this.windowTarget,
        'pane-active-border-style',
        options.paneActiveBorderStyle,
        serverName,
      );
    }

    await tmuxSelectPaneTitle(paneId, options.paneTitle, serverName);
  }

  private async applyInsideLayout(options: ResolvedTmuxOptions): Promise<void> {
    if (!this.windowTarget || !this.mainPaneId) return;
    await tmuxSelectLayout(this.windowTarget, 'main-vertical');
    await tmuxResizePane(this.mainPaneId, {
      width: `${options.leaderPaneWidthPercent}%`,
    });
  }

  private async applyExternalLayout(serverName?: string): Promise<void> {
    if (!this.windowTarget) return;
    await tmuxSelectLayout(this.windowTarget, 'tiled', serverName);
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private buildShellCommand(config: AgentSpawnConfig): string {
    // Build env prefix + command + args
    //
    // 日本語
    // 環境変数を指定する接頭部、コマンド、引数を組み立てます。
    const envParts: string[] = [];
    if (config.env) {
      for (const [key, value] of Object.entries(config.env)) {
        envParts.push(`${key}=${shellQuote(value)}`);
      }
    }

    const cmdParts = [
      shellQuote(config.command),
      ...config.args.map(shellQuote),
    ];

    // cd to the working directory first
    //
    // 日本語
    // 最初に cd で作業ディレクトリに移ります。
    const parts = [`cd ${shellQuote(config.cwd)}`];
    if (envParts.length > 0) {
      parts.push(`env ${envParts.join(' ')} ${cmdParts.join(' ')}`);
    } else {
      parts.push(cmdParts.join(' '));
    }

    const fullCommand = parts.join(' && ');
    debugLogger.info(
      `[buildShellCommand] agentId=${config.agentId}, command=${config.command}, args=${JSON.stringify(config.args)}, cwd=${config.cwd}`,
    );
    debugLogger.info(`[buildShellCommand] full shell command: ${fullCommand}`);
    return fullCommand;
  }

  private allExited(): boolean {
    if (this.pendingSpawns > 0) return false;
    if (this.panes.size === 0) return true;
    for (const pane of this.panes.values()) {
      if (pane.status === 'running') return false;
    }
    return true;
  }

  private startExitPolling(): void {
    if (this.exitPollTimer) return;

    this.exitPollTimer = setInterval(() => {
      void this.pollPaneStatus();
    }, EXIT_POLL_INTERVAL_MS);
  }

  private stopExitPolling(): void {
    if (this.exitPollTimer) {
      clearInterval(this.exitPollTimer);
      this.exitPollTimer = null;
    }
  }

  private async pollPaneStatus(): Promise<void> {
    let paneInfos: TmuxPaneInfo[];
    const serverName = this.getServerName();
    try {
      if (!this.windowTarget) return;
      // List panes in the active window
      //
      // 日本語
      // アクティブなウィンドウ内のペインを列挙します。
      paneInfos = await tmuxListPanes(this.windowTarget, serverName);
    } catch (err) {
      // Window may have been killed externally
      //
      // 日本語
      // ウィンドウが外部からすでに閉じられている場合があります。
      debugLogger.info(
        `[pollPaneStatus] Failed to list panes for window "${this.windowTarget}": ${err}`,
      );
      return;
    }

    // Build a lookup: paneId → TmuxPaneInfo
    //
    // 日本語
    // ペイン ID（paneId）をキーに TmuxPaneInfo を引くための表を作ります。
    const paneMap = new Map<string, TmuxPaneInfo>();
    for (const info of paneInfos) {
      paneMap.set(info.paneId, info);
    }

    // Log all pane statuses for debugging (only when there are agent panes)
    //
    // 日本語
    // デバッグ用に全ペインの状態をログへ記録します。エージェントのペインがある場合だけ出力します。
    if (this.panes.size > 0) {
      debugLogger.info(
        `[pollPaneStatus] paneCount=${paneInfos.length}, agentPanes=${JSON.stringify(
          Array.from(this.panes.values()).map((p) => {
            const info = paneMap.get(p.paneId);
            return {
              agentId: p.agentId,
              paneId: p.paneId,
              status: p.status,
              dead: info?.dead,
              deadStatus: info?.deadStatus,
            };
          }),
        )}`,
      );
    }

    for (const agent of this.panes.values()) {
      if (agent.status !== 'running') continue;

      const info = paneMap.get(agent.paneId);
      if (!info) {
        // Pane was killed externally — treat as exited
        //
        // 日本語
        // 外部から閉じられたペインは終了済みとして扱います。
        agent.status = 'exited';
        agent.exitCode = 1;
        debugLogger.info(
          `[pollPaneStatus] Agent "${agent.agentId}" pane ${agent.paneId} not found in tmux list — marking as exited`,
        );
        this.onExitCallback?.(agent.agentId, 1, null);
        continue;
      }

      if (info.dead) {
        agent.status = 'exited';
        agent.exitCode = info.deadStatus;

        debugLogger.info(
          `[pollPaneStatus] Agent "${agent.agentId}" (pane ${agent.paneId}) detected as DEAD with exit code ${info.deadStatus}`,
        );

        this.onExitCallback?.(agent.agentId, info.deadStatus, null);
      }
    }

    // Stop polling if all agents have exited
    //
    // 日本語
    // すべてのエージェントが終了したらポーリングを止めます。
    if (this.allExited()) {
      this.stopExitPolling();
    }
  }
}

/**
 * Simple shell quoting for building command strings.
 * Wraps value in single quotes, escaping any internal single quotes.
 *
 * 日本語
 * コマンド文字列を組み立てるためのシェルの引用処理です。内部の一重引用符をエスケープし、値全体を一重引用符で囲みます。
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

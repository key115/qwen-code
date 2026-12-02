/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Command-context parity for the OpenTUI renderer (PR1 slice 5).
 *
 * The ink TUI builds its `CommandContext` inside `useSlashCommandProcessor`
 * (the `commandContext` useMemo). This module builds the SAME context shape
 * for the OpenTUI renderer from an `OpenTuiCommandHost` — the surface the
 * OpenTUI backend provides for history, session state, and the dialogs the
 * original commands drive. Command actions therefore run against identical
 * services regardless of renderer.
 *
 * 日本語
 * OpenTUI レンダラー向けの、コマンドコンテキストの同等実装（PR1 スライス 5）。
 *
 * Ink TUI は `useSlashCommandProcessor` の中（`commandContext` の useMemo）で `CommandContext` を組み立てる。
 * このモジュールは、OpenTUI レンダラー用にまったく同じ形のコンテキストを `OpenTuiCommandHost` から作る —
 * OpenTuiCommandHost は、履歴・セッション状態・元のコマンドが操作するダイアログについて、OpenTUI バックエンドが
 * 提供するインターフェースである。そのためコマンドの処理は、レンダラーに関係なく同一のサービスに対して実行される。
 *
 * 【補足】このファイルの役割: スラッシュコマンド（/clear、/resume 等）が受け取る CommandContext
 * （../commands/types.ts）を OpenTUI 用に組み立てる createOpenTuiCommandContext() と、
 * そのために UI 側が実装すべき OpenTuiCommandHost インターフェースを定義する。
 * 呼び出し元: packages/cli/src/ui/opentui/commands-dispatch.ts（コマンド実行のたびにコンテキストを作る）。
 * 実装クラス: packages/cli/src/ui/opentui/opentui-host.ts の OpenTuiAppHost（implements OpenTuiCommandHost）。
 * 各コマンドの実装は Ink 版と共通なので、両レンダラーの差異はこのアダプター層に閉じ込められる。
 */

import type { OpenTuiStreamEvent } from './event-adapter.js';
import { projectHistoryToStreamEvents } from './item-projection.js';
import type { ReactNode } from 'react';
import type {
  Config,
  Logger,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core';
import type { CommandContext } from '../commands/types.js';
import type {
  ConfirmationRequest,
  HistoryItem,
  HistoryItemBtw,
  HistoryItemWithoutId,
} from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type {
  ExtensionUpdateAction,
  ExtensionUpdateStatus,
} from '../state/extensions.js';
import { ExtensionRefreshState } from '../../config/extension-refresh-state.js';

/** Resolution of a shell-command confirmation dialog (ink ShellConfirmation). （シェルコマンド確認ダイアログの結果（Ink の ShellConfirmation に相当）。） */
export interface ShellConfirmationResolution {
  outcome: ToolConfirmationOutcome;
  approvedCommands?: string[];
}

/**
 * The UI capabilities the original `CommandContext` and the slash processor
 * require, provided by the OpenTUI backend. Method names follow the ink
 * history manager / processor actions so the parity mapping is 1:1.
 *
 * 日本語
 * 元の `CommandContext` とスラッシュコマンドプロセッサーが必要とする UI 機能で、OpenTUI バックエンドが提供する。
 * メソッド名は Ink の履歴マネージャー / プロセッサーのアクションに合わせてあり、対応関係は 1:1 になる。
 * 【補足】UseHistoryManagerReturn['addItem'] のようなインデックスアクセス型で、Ink 側のフックの型を
 * そのまま再利用し、シグネチャのずれをコンパイル時に検出できるようにしている。
 */
export interface OpenTuiCommandHost {
  getHistory(): readonly HistoryItem[];
  addItem: UseHistoryManagerReturn['addItem'];
  updateItem: UseHistoryManagerReturn['updateItem'];
  clearItems: UseHistoryManagerReturn['clearItems'];
  loadHistory: CommandContext['ui']['loadHistory'];
  resetTranscript(events: OpenTuiStreamEvent[]): void;
  refreshStatic(): void;
  clearPendingState(): void;
  cancelBtw(): void;
  btwItem: HistoryItemBtw | null;
  setBtwItem(item: HistoryItemBtw | null): void;
  btwAbortControllerRef: { current: AbortController | null };
  pendingItem: HistoryItemWithoutId | null;
  setPendingItem(item: HistoryItemWithoutId | null): void;
  setDebugMessage(message: string): void;
  toggleVimEnabled(): Promise<boolean>;
  setMemoryFileCount(count: number): void;
  reloadCommands(): void | Promise<void>;
  setSessionName(name: string | null): void;
  /** No command dispatch or model turn in flight; sampled before dispatch. （コマンド実行中でもモデルのターン中でもない。コマンド実行前に取得される。） */
  isIdle(): boolean;
  /** A model turn is streaming; ignores slash-command processing. （モデルのターンがストリーミング中か。スラッシュコマンド処理中かどうかは考慮しない。） */
  isStreaming(): boolean;
  extensionsUpdateState: Map<string, ExtensionUpdateStatus>;
  dispatchExtensionStateUpdate(action: ExtensionUpdateAction): void;
  addConfirmUpdateExtensionRequest(value: ConfirmationRequest): void;
  sessionStats: SessionStatsState;
  sessionShellAllowlist: Set<string>;
  /** Parity of the processor's `setSessionShellAllowlist` merge. （プロセッサーの `setSessionShellAllowlist` によるマージと同等。） */
  addSessionShellAllowlist(commands: readonly string[]): void;
  startNewSession?(sessionId: string): void;
  /** Parity of `setIsProcessing` — gates the ESC-to-cancel keypress. （`setIsProcessing` と同等 — Esc によるキャンセルのキー入力を有効にするかを制御する。） */
  setIsProcessing(processing: boolean): void;
  /** Presents the shell-commands confirmation; resolves like ink's dialog. （シェルコマンドの確認を表示する。Ink のダイアログと同様に解決される。） */
  presentShellConfirmation(
    commands: readonly string[],
  ): Promise<ShellConfirmationResolution>;
  /** Presents a yes/no confirmation; resolves like ink's dialog. （はい/いいえの確認を表示する。Ink のダイアログと同様に解決される。） */
  presentActionConfirmation(
    prompt: ReactNode,
    options?: Pick<
      ConfirmationRequest,
      'signal' | 'isCurrent' | 'allowHistoryScroll'
    >,
  ): Promise<boolean>;
  /** Parity of `actions.handleResume` — awaited like the ink processor. （`actions.handleResume` と同等 — Ink のプロセッサーと同様に完了を待つ。） */
  handleResume(sessionId: string): Promise<void>;
  /** Parity of `actions.handleBranch` — awaited like the ink processor. （`actions.handleBranch` と同等 — Ink のプロセッサーと同様に完了を待つ。） */
  handleBranch(name?: string): Promise<void>;
}

// 【補足】コマンドが使うサービス群（設定・ロガー等）。config/logger は初期化前なら null になりうる。
export interface OpenTuiCommandServices {
  config: Config | null;
  settings: LoadedSettings;
  logger: Logger | null;
  onInputProcessed?: () => void;
  extensionRefreshState?: ExtensionRefreshState;
}

/** State the dispatcher samples before it runs the command. （ディスパッチャーがコマンド実行前に取得しておく状態。） */
export interface OpenTuiCommandDispatchState {
  /**
   * `host.isIdle()` read before `setIsProcessing(true)`. Read after it, the
   * command's own dispatch always counts as busy.
   *
   * 日本語
   * `setIsProcessing(true)` の前に読んだ `host.isIdle()` の値。後で読むと、
   * コマンド自身の実行が常に「処理中」と数えられてしまう。
   */
  wasIdleBeforeDispatch: boolean;
}

/**
 * Builds the `CommandContext` exactly like the ink processor's
 * `commandContext` useMemo (slashCommandProcessor.ts):
 *  - `ui.clear()` = cancelBtw → clearPendingState → clearItems →
 *    refreshStatic → setSessionName(null). The ink `clearScreen()` step is
 *    intentionally skipped: the OpenTUI renderer owns the screen, and
 *    `clearItems` already performs the renderer-level clear (writing raw
 *    ANSI here would fight the cell-diff painter — audit 01 G-20).
 *  - a live `history` getter backed by the host
 *  - a live `isIdleRef` from the pre-dispatch idle state plus streaming
 *  - a fallback `ExtensionRefreshState` when the backend has none
 *
 * 日本語
 * Ink のプロセッサーの `commandContext` useMemo（slashCommandProcessor.ts）とまったく同じように
 * `CommandContext` を組み立てる:
 *  - `ui.clear()` = cancelBtw → clearPendingState → clearItems → refreshStatic → setSessionName(null)。
 *    Ink の `clearScreen()` の手順は意図的に省く: 画面は OpenTUI レンダラーが管理しており、
 *    `clearItems` がすでにレンダラーレベルのクリアを行う（ここで生の ANSI を書くと、セル差分で描画する
 *    ペインターと競合する — 監査 01 G-20）。
 *  - host に裏付けられた、常に最新の `history` ゲッター
 *  - 実行前のアイドル状態とストリーミング状態から求める、常に最新の `isIdleRef`
 *  - バックエンドが持っていない場合の代替 `ExtensionRefreshState`
 *
 * 【補足】get history() { ... } はゲッター（getter）で、プロパティを読むたびに関数が実行される。
 * これにより、コンテキスト作成後に履歴が変わってもコマンドは常に最新の内容を読める。
 */
export function createOpenTuiCommandContext(
  host: OpenTuiCommandHost,
  services: OpenTuiCommandServices,
  dispatch: OpenTuiCommandDispatchState,
): CommandContext {
  const extensionRefreshState =
    services.extensionRefreshState ?? new ExtensionRefreshState();
  return {
    executionMode: 'interactive' as const,
    services: {
      config: services.config,
      settings: services.settings,
      logger: services.logger,
      extensionRefreshState,
    },
    ui: {
      get history() {
        return [...host.getHistory()];
      },
      addItem: (item, timestamp) => host.addItem(item, timestamp),
      clear: () => {
        host.cancelBtw();
        host.clearPendingState();
        host.clearItems();
        host.refreshStatic();
        host.setSessionName(null);
      },
      clearPendingState: () => host.clearPendingState(),
      // 【補足】履歴の読み込み（/resume 等）。'expand' 以外のモードでは、OpenTUI 側の表示用トランスクリプトも
      // 履歴から StreamEvent 列を再生成して置き換える。
      loadHistory: (history, mode) => {
        host.loadHistory(history, mode);
        if (mode !== 'expand') {
          host.resetTranscript(
            projectHistoryToStreamEvents(history, { config: services.config }),
          );
        }
      },
      refreshStatic: () => host.refreshStatic(),
      setDebugMessage: (message) => host.setDebugMessage(message),
      pendingItem: host.pendingItem,
      setPendingItem: (item) => host.setPendingItem(item),
      btwItem: host.btwItem,
      setBtwItem: (item) => host.setBtwItem(item),
      cancelBtw: () => host.cancelBtw(),
      btwAbortControllerRef: host.btwAbortControllerRef,
      // host.isIdle() would read the command's own dispatch as busy.
      // Streaming stays live, so a turn that starts mid-command reads busy.
      // host.isIdle() だと、コマンド自身の実行を「処理中」と読んでしまう。
      // ストリーミング状態は常に最新を読むので、コマンド実行中にターンが始まれば「処理中」になる。
      isIdleRef: {
        get current() {
          return dispatch.wasIdleBeforeDispatch && !host.isStreaming();
        },
      },
      toggleVimEnabled: () => host.toggleVimEnabled(),
      setMemoryFileCount: (count) => host.setMemoryFileCount(count),
      reloadCommands: () => host.reloadCommands(),
      setSessionName: (name) => host.setSessionName(name),
      extensionsUpdateState: host.extensionsUpdateState,
      dispatchExtensionStateUpdate: (action) =>
        host.dispatchExtensionStateUpdate(action),
      addConfirmUpdateExtensionRequest: (value) =>
        host.addConfirmUpdateExtensionRequest(value),
    },
    session: {
      stats: host.sessionStats,
      sessionShellAllowlist: host.sessionShellAllowlist,
      // Bound: the host's method reads `this.deps`, and `/clear` calls this
      // before `ui.clear()` — a bare reference threw and left the transcript
      // standing.
      // bind 済みにする: host のメソッドは `this.deps` を読み、`/clear` は `ui.clear()` より前にこれを呼ぶ —
      // bind しない参照だと例外になり、トランスクリプトが消えずに残っていた。
      // 【補足】JavaScript ではメソッドを変数に取り出すと this が失われる（Java と異なる）ため、bind(host) で固定する。
      // ?. により startNewSession が未実装なら undefined のままになる。
      startNewSession: host.startNewSession?.bind(host),
    },
  };
}

/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: /resume（過去セッションの再開）を担う React フック
// useResumeCommand（./useResumeCommand.ts）の単体テスト。
// - ダイアログの開閉、関数参照の安定性といった基本動作に加え、
//   「core（Config / LLM クライアント）→ UI」の順で行うセッション切り替えが
//   途中で失敗したときのロールバックや、テレメトリ切り替えスロット（telemetry swap slot）の
//   後始末（commit / abort）が正しいかを重点的に検証する。
// - フック本体は packages/cli/src/ui/AppContainer.tsx から呼ばれ、
//   セッション選択ダイアログで選ばれた ID が handleResume に渡される。
// - renderHook は React コンポーネントを作らずにフックだけを描画するテスト用 API。
//   act() は state 更新や副作用を確実に反映させてから検証するためのラッパー。
// - Config はすべて「必要なメソッドだけを持つオブジェクト」を `as unknown as Config` で
//   型変換したモック（Java の Mockito で必要なメソッドだけ stub するのに近い）。

import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import {
  BACKGROUND_WORK_SWITCH_BLOCKED_MESSAGE,
  useResumeCommand,
} from './useResumeCommand.js';
import { useHistory } from './useHistoryManager.js';
import { ModSession } from '../../services/mod-session.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';
import {
  makeSwapSlotClient,
  type SwapSlotClient,
} from '../../test-utils/mock-swap-slot-client.js';

import type { Content } from '@google/genai';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】設定のモック。フックが読むのは ui.history.collapseOnResume（再開時に古い履歴を
// 折りたたむか）程度なので、その部分だけを持たせて LoadedSettings に型変換している。
const mockSettings = {
  merged: {
    ui: {
      history: {
        collapseOnResume: false,
      },
    },
  },
} as unknown as LoadedSettings;

/** Minimal Config mock shaped like the other failure tests in this file. （このファイル内の他の失敗系テストと同じ形をした、最小限の Config モック。） */
// 【補足】llmClient には mock-swap-slot-client.ts のフェイク（スワップスロットを 1 つだけ持つ）を渡す。
// 各レジストリ（バックグラウンドタスク / シェル / モニター / ワークフロー）は「実行中のものはない」
// と答えるようにしてあり、handleResume の「バックグラウンド作業中なら拒否」には引っかからない。
function makeSwapSlotConfig(llmClient: SwapSlotClient) {
  return {
    getSessionId: () => 'old-session-id',
    getTargetDir: () => '/tmp',
    getLlmClient: () => llmClient,
    startNewSession: vi.fn(),
    getGoalRuntimeReady: vi.fn().mockResolvedValue({}),
    getBackgroundTaskRegistry: () => ({
      hasRunningTasks: vi.fn().mockReturnValue(false),
      reset: vi.fn(),
    }),
    getBackgroundShellRegistry: () => ({
      getAll: vi.fn().mockReturnValue([]),
      hasRunningEntries: vi.fn().mockReturnValue(false),
      reset: vi.fn(),
    }),
    getMonitorRegistry: () => ({
      getRunning: vi.fn().mockReturnValue([]),
      reset: vi.fn(),
    }),
    getWorkflowRunRegistry: () => ({
      hasRunningEntries: vi.fn().mockReturnValue(false),
      list: vi.fn().mockReturnValue([]),
      listStartingRunIds: vi.fn().mockReturnValue([]),
      reset: vi.fn(),
      abortAll: vi.fn(),
    }),
    loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
    getChatRecordingService: () => ({ rebuildTurnBoundaries: vi.fn() }),
    getDebugLogger: () => ({
      warn: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    }),
  } as unknown as import('@qwen-code/qwen-code-core').Config;
}

// 【補足】vi.hoisted() の中身は vi.mock() より前（ファイル先頭）に巻き上げて実行されるため、
// 下の vi.mock のファクトリ関数から参照できる。ここではテストから外部制御できる
// 「保留中の loadSession の Promise」を管理する小さなヘルパーを作っている。
// - createPendingLoadSession(): 未解決の Promise を作り、モックの SessionService.loadSession が
//   それを返すようにする。テスト側は resolve/reject のタイミングを自由に決められるので、
//   「読み込み中に UI がどうなっているか」「読み込み失敗時に何が起きるか」を検証できる。
// - reset(): 保留中の Promise を捨て、loadSession が即座に既定の会話を返す状態に戻す。
// - makeConversation(): Content 配列（Gemini 形式のメッセージ）から、ディスクに保存される
//   会話レコード（uuid / parentUuid で連結されたチェーン）の形を組み立てる。
const resumeMocks = vi.hoisted(() => {
  let resolveLoadSession:
    | ((value: { conversation: unknown } | undefined) => void)
    | undefined;
  let rejectLoadSession: ((error: Error) => void) | undefined;
  let pendingLoadSession:
    | Promise<{ conversation: unknown } | undefined>
    | undefined;

  return {
    makeConversation(messages: Content[]) {
      return {
        sessionId: 'session-1',
        projectHash: 'project-1',
        startTime: '2026-07-11T00:00:00.000Z',
        lastUpdated: '2026-07-11T00:00:00.000Z',
        messages: messages.map((message, index) => ({
          uuid: `m-${index}`,
          parentUuid: index === 0 ? null : `m-${index - 1}`,
          sessionId: 'session-1',
          timestamp: '2026-07-11T00:00:00.000Z',
          type: message.role === 'model' ? 'assistant' : 'user',
          cwd: '/tmp/project',
          version: 'test',
          message,
        })),
      };
    },
    createPendingLoadSession() {
      pendingLoadSession = new Promise((resolve, reject) => {
        resolveLoadSession = resolve;
        rejectLoadSession = reject;
      });
      return pendingLoadSession;
    },
    resolvePendingLoadSession(value: { conversation: unknown } | undefined) {
      resolveLoadSession?.(value);
    },
    rejectPendingLoadSession(error: Error) {
      rejectLoadSession?.(error);
    },
    getPendingLoadSession() {
      return pendingLoadSession;
    },
    reset() {
      resolveLoadSession = undefined;
      rejectLoadSession = undefined;
      pendingLoadSession = undefined;
    },
  };
});

// 【補足】UI 履歴項目の組み立て（buildResumedHistoryItems）だけを固定値に差し替える。
// 他の関数（プロンプト数の算出など）は本物を使うため ...actual で残している。
vi.mock('../utils/resumeHistoryUtils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/resumeHistoryUtils.js')>();
  return {
    ...actual,
    buildResumedHistoryItems: vi.fn(() => [
      { id: 1, type: 'user', text: 'hi' },
    ]),
  };
});

// 【補足】core の SessionService（ディスク上の JSONL からセッションを読む）を偽物に差し替える。
// loadSession は resumeMocks の保留中 Promise があればそれを返し、無ければ
// 「hello」1 件だけの会話を即座に返す。実ファイルを読まずに再開処理を検証するため。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  class SessionService {
    constructor(_cwd: string) {}
    assertLegacySessionExecution = vi.fn();
    async loadSession(_sessionId: string) {
      return (
        resumeMocks.getPendingLoadSession() ??
        Promise.resolve({
          conversation: resumeMocks.makeConversation([
            { role: 'user', parts: [{ text: 'hello' }] },
          ]),
        })
      );
    }
    getSessionTitle(_sessionId: string) {
      return undefined;
    }
  }

  return {
    ...original,
    SessionService,
  };
});

describe('useResumeCommand', () => {
  // 【補足】ワークフローモードの退避（captureWorkflowModeState）は、スワップスロットを取得した
  // （ラッチ下の）後に行い、その完了を待ってから core を切り替えることを検証する。
  // held という未解決 Promise で退避処理を止めておき、その間に config.startNewSession が
  // 呼ばれていない（swappedBeforeSnapshot === 0）ことを確認する。
  // initialize を失敗させてロールバックを起こし、退避したスナップショットが
  // restoreWorkflowModeState にそのまま渡されること、最後にスロットが解放されることも見る。
  it('waits for the mode snapshot under the swap latch before loading', async () => {
    resumeMocks.reset();
    const client = makeSwapSlotClient();
    client.initialize.mockRejectedValueOnce(new Error('destination failed'));
    const config = makeSwapSlotConfig(client);
    const snapshot = {
      requested: true,
      recorded: true,
      pending: true,
      turns: 0,
    };
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const restore = vi.fn();
    Object.assign(config, {
      captureWorkflowModeState: async () => {
        expect(client.isTelemetrySwapInProgress()).toBe(true);
        await held;
        return snapshot;
      },
      restoreWorkflowModeState: restore,
    });
    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager: {
          addItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
      }),
    );
    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.handleResume('new-session-id');
    });
    const swappedBeforeSnapshot = vi.mocked(config.startNewSession).mock.calls
      .length;
    await act(async () => {
      finish();
      await pending;
    });
    expect(swappedBeforeSnapshot).toBe(0);
    expect(restore).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(client.isTelemetrySwapInProgress()).toBe(false);
  });

  // 【補足】Mod セッション（ModSession）のツール所有権が、失敗した地点ごとに正しく扱われるかを
  // 4 パターンで検証する（it.each で同じテスト本体を引数違いで実行）。
  // ModSession はツール世代を AbortSignal で管理し、invalidateTools() で中断、
  // restoreTools() で新しい世代（新しい signal）を作り直す。
  // - 'rollback-init': core 切り替えは成功したが initialize が失敗 → 旧セッションへロールバックし、
  //   ツールを復元（restore 1 回・signal は新しいものに更新）。
  // - 'forward-old': startNewSession がセッション ID を変える前に失敗 → まだ旧セッションなので
  //   ツールを復元する。
  // - 'forward-target': startNewSession が ID を変えた後で失敗 → 旧セッションに居ないので
  //   復元しない（signal は中断されたまま）。
  // - 'before-invalidate': ツール無効化より前（getTargetDir）で失敗 → 何も無効化していないので
  //   復元も不要（元の signal は中断されない）。
  // どの場合もスワップスロットの後始末（abort か commit）がちょうど 1 回呼ばれることを確認する。
  it.each([
    'rollback-init',
    'forward-old',
    'forward-target',
    'before-invalidate',
  ])('restores eligible Mod ownership after %s', async (mode) => {
    resumeMocks.reset();
    const config = makeSwapSlotConfig(makeSwapSlotClient());
    let sessionId = config.getSessionId();
    const oldSessionId = sessionId;
    Object.assign(config, {
      getSessionId: () => sessionId,
      isInteractive: () => true,
    });
    const owner = new ModSession(config, { emitSystemMessage: vi.fn() });
    const old = owner.captureToolSignal();
    const restore = vi.fn(() => owner.restoreTools());
    const binding = vi
      .spyOn(interactiveMods, 'getInteractiveModSession')
      .mockReturnValue({
        invalidateTools: () => owner.invalidateTools(),
        restoreTools: restore,
        syncSession: vi.fn(),
      } as unknown as interactiveMods.InteractiveModSession);
    // 【補足】settle はスロットの後始末（abort / commit）として呼ばれる。その時点で
    // ツールの復元がすでに済んでいる（= 後始末より先に restoreTools が走る）ことも検証している。
    const settle = vi.fn(() => {
      expect(owner.captureToolSignal().aborted).toBe(mode === 'forward-target');
    });
    const client = {
      beginTelemetrySwap: () => true,
      abortTelemetrySwap: settle,
      commitTelemetrySwap: settle,
      initialize: vi.fn(async () => {
        throw new Error('init failed');
      }),
    };
    vi.spyOn(config, 'startNewSession').mockImplementation((id) => {
      if (!id) throw new Error('missing session ID');
      if (mode === 'forward-old')
        throw new Error('start failed before mutation');
      sessionId = id;
      if (mode === 'forward-target')
        throw new Error('start failed after mutation');
      return sessionId;
    });
    vi.spyOn(config, 'getLlmClient').mockReturnValue(
      client as unknown as ReturnType<typeof config.getLlmClient>,
    );
    if (mode === 'before-invalidate')
      vi.spyOn(config, 'getTargetDir').mockImplementation(() => {
        throw new Error('load failed');
      });
    try {
      const { result } = renderHook(() =>
        useResumeCommand({
          config,
          settings: mockSettings,
          historyManager: {
            addItem: vi.fn(),
            clearItems: vi.fn(),
            loadHistory: vi.fn(),
          },
          startNewSession: vi.fn(),
          seedPromptCount: vi.fn(),
        }),
      );
      await act(async () => {
        await result.current.handleResume('target-session');
      });
      const renew = mode === 'rollback-init' || mode === 'forward-old';
      expect(restore).toHaveBeenCalledTimes(renew ? 1 : 0);
      expect(old.aborted).toBe(mode !== 'before-invalidate');
      expect(owner.captureToolSignal().aborted).toBe(mode === 'forward-target');
      if (renew) expect(owner.captureToolSignal()).not.toBe(old);
      else expect(owner.captureToolSignal()).toBe(old);
      expect(sessionId === oldSessionId).toBe(mode !== 'forward-target');
      expect(settle).toHaveBeenCalledOnce();
    } finally {
      binding.mockRestore();
      await owner.close();
    }
  });

  // 【補足】以下 3 つは再開ダイアログの開閉状態（isResumeDialogOpen）の基本動作。
  // config: null は「まだ Config が用意されていない起動直後」を想定している。
  it('should initialize with dialog closed', () => {
    const { result } = renderHook(() =>
      useResumeCommand({
        settings: mockSettings,
        config: null,
        historyManager: {
          addItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
      }),
    );

    expect(result.current.isResumeDialogOpen).toBe(false);
  });

  it('should open the dialog when openResumeDialog is called', () => {
    const { result } = renderHook(() =>
      useResumeCommand({
        settings: mockSettings,
        config: null,
        historyManager: {
          addItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
      }),
    );

    act(() => {
      result.current.openResumeDialog();
    });

    expect(result.current.isResumeDialogOpen).toBe(true);
  });

  it('should close the dialog when closeResumeDialog is called', () => {
    const { result } = renderHook(() =>
      useResumeCommand({
        settings: mockSettings,
        config: null,
        historyManager: {
          addItem: vi.fn(),
          clearItems: vi.fn(),
          loadHistory: vi.fn(),
        },
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
      }),
    );

    // Open the dialog first
    // まずダイアログを開く
    act(() => {
      result.current.openResumeDialog();
    });

    expect(result.current.isResumeDialogOpen).toBe(true);

    // Close the dialog
    // ダイアログを閉じる
    act(() => {
      result.current.closeResumeDialog();
    });

    expect(result.current.isResumeDialogOpen).toBe(false);
  });

  // 【補足】再描画しても返される関数が同じ参照であること（useCallback でメモ化されていること）を確認する。
  // 参照が毎回変わると、これらを依存配列に持つ useEffect や子コンポーネントが無駄に再実行・再描画される。
  it('should maintain stable function references across renders', () => {
    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const startNewSession = vi.fn();
    // Stable reference: an inline vi.fn() would be a new function on every
    // render and invalidate the useCallback identity this test pins.
    // 参照を固定する: renderHook のコールバック内で vi.fn() を直接書くと描画のたびに新しい関数になり、
    // このテストが固定しようとしている useCallback の同一性が崩れてしまう。
    const seedPromptCount = vi.fn();

    const { result, rerender } = renderHook(() =>
      useResumeCommand({
        settings: mockSettings,
        config: null,
        historyManager,
        startNewSession,
        seedPromptCount,
      }),
    );

    const initialOpenFn = result.current.openResumeDialog;
    const initialCloseFn = result.current.closeResumeDialog;
    const initialHandleResume = result.current.handleResume;

    rerender();

    expect(result.current.openResumeDialog).toBe(initialOpenFn);
    expect(result.current.closeResumeDialog).toBe(initialCloseFn);
    expect(result.current.handleResume).toBe(initialHandleResume);
  });

  // 【補足】Config が未準備（null）のときは何もせずに終わる（セッション切り替えも履歴操作もしない）ことを確認。
  it('handleResume no-ops when config is null', async () => {
    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const startNewSession = vi.fn();

    const { result } = renderHook(() =>
      useResumeCommand({
        config: null,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleResume('session-1');
    });

    expect(startNewSession).not.toHaveBeenCalled();
    expect(historyManager.clearItems).not.toHaveBeenCalled();
    expect(historyManager.loadHistory).not.toHaveBeenCalled();
  });

  // 【補足】正常系の総合テスト。次を検証する:
  // 1. handleResume を呼んだ瞬間（セッション読み込み完了前）にダイアログが閉じる。
  // 2. 読み込み完了後、core（config.startNewSession）→ UI（startNewSession）の順に切り替わる。
  // 3. プロンプト数の初期値（seedPromptCount）が UI 切り替えの後に設定される
  //    （startNewSession がカウンターをリセットするため、順序が逆だと値が消える）。
  // 4. LLM クライアントの再初期化、履歴のクリアと再読み込み、保留状態のクリア
  //    （loadHistory より前）、モニターレジストリのリセット、Goal ランタイムの待機が各 1 回行われる。
  it('handleResume closes the dialog immediately and restores session state', async () => {
    resumeMocks.reset();
    resumeMocks.createPendingLoadSession();

    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const startNewSession = vi.fn();
    const seedPromptCount = vi.fn();
    const clearPendingState = vi.fn();
    const llmClient = {
      initialize: vi.fn().mockResolvedValue(undefined),
    };
    const resetMonitorRegistry = vi.fn();

    const config = {
      getSessionId: () => 'old-session-id',
      getTargetDir: () => '/tmp',
      getLlmClient: () => llmClient,
      startNewSession: vi.fn(),
      getGoalRuntimeReady: vi.fn().mockResolvedValue({}),
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getBackgroundShellRegistry: () => ({
        getAll: vi.fn().mockReturnValue([]),
        hasRunningEntries: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        getRunning: vi.fn().mockReturnValue([]),
        reset: resetMonitorRegistry,
      }),
      getWorkflowRunRegistry: () => ({
        hasRunningEntries: vi.fn().mockReturnValue(false),
        list: vi.fn().mockReturnValue([]),
        listStartingRunIds: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
        abortAll: vi.fn(),
      }),
      loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
      getBackgroundAgentResumeService: () => ({
        buildRecoveredBackgroundAgentsNotice: vi.fn(),
      }),
      getChatRecordingService: () => ({ rebuildTurnBoundaries: vi.fn() }),
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount,
        clearPendingState,
      }),
    );

    // Open first so we can verify the dialog closes immediately.
    // ダイアログがすぐ閉じることを確かめるため、まず開いておく。
    act(() => {
      result.current.openResumeDialog();
    });
    expect(result.current.isResumeDialogOpen).toBe(true);

    let resumePromise: Promise<void> | undefined;
    act(() => {
      // Start resume but do not await it yet — we want to assert the dialog
      // closes immediately before the async session load completes.
      // 再開処理を開始するがまだ await しない — 非同期のセッション読み込みが終わる前に
      // ダイアログが即座に閉じることを確かめたい。
      resumePromise = result.current.handleResume('session-2');
    });
    expect(result.current.isResumeDialogOpen).toBe(false);

    // Now finish the async load and let the handler complete.
    // ここで非同期の読み込みを完了させ、ハンドラーを最後まで実行させる。
    // 【補足】promptId 'session-2########2' は「セッション ID + 区切り + ターン番号 2」を表す。
    // 再開後に新しく発行する promptId がこれと衝突しないよう、採番の初期値は 2 + 1 = 3 になる。
    const baseConversation = resumeMocks.makeConversation([
      { role: 'user', parts: [{ text: 'hello' }] },
    ]);
    const conversation = {
      ...baseConversation,
      sessionId: 'session-2',
      messages: baseConversation.messages.map((message) => ({
        ...message,
        sessionId: 'session-2',
        promptId: 'session-2########2',
      })),
    };
    resumeMocks.resolvePendingLoadSession({
      conversation,
    });
    await act(async () => {
      await resumePromise;
    });

    expect(config.startNewSession).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({
        conversation: expect.anything(),
      }),
    );
    expect(startNewSession).toHaveBeenCalledWith('session-2');
    // Mint seed 3 (highest claimed id + 1); the visible Prompts statistic seeds
    // from the user-turn count (1), not the mint seed (S1).
    // 採番の初期値は 3（使用済み ID の最大値 + 1）。一方、画面に表示する「Prompts」統計は
    // 採番の初期値（S1）ではなく、ユーザーのターン数（1）から初期化される。
    expect(seedPromptCount).toHaveBeenCalledWith(3, 1);
    expect(startNewSession.mock.invocationCallOrder[0]).toBeLessThan(
      seedPromptCount.mock.invocationCallOrder[0]!,
    );
    expect(llmClient.initialize).toHaveBeenCalledTimes(1);
    expect(llmClient.initialize).toHaveBeenCalledWith();
    expect(historyManager.clearItems).toHaveBeenCalledTimes(1);
    expect(historyManager.loadHistory).toHaveBeenCalledTimes(1);
    expect(clearPendingState).toHaveBeenCalledTimes(1);
    expect(clearPendingState.mock.invocationCallOrder[0]).toBeLessThan(
      historyManager.loadHistory.mock.invocationCallOrder[0]!,
    );
    expect(resetMonitorRegistry).toHaveBeenCalledTimes(1);
    expect(config.getGoalRuntimeReady).toHaveBeenCalledTimes(1);
  });

  // 【補足】オプション loadHistory（差し替え用）を渡した場合、再構築した履歴は
  // historyManager.loadHistory ではなくその差し替え関数を通ることを確認する。
  // AppContainer はここで「コンテキストファイル告知のラッチ」を整合させるラッパーを渡しており、
  // 素の loadHistory が呼ばれるとそのラッチがずれてしまう。
  it('handleResume routes history replacement through the loadHistory override', async () => {
    resumeMocks.reset();
    resumeMocks.createPendingLoadSession();

    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const overrideLoadHistory = vi.fn();

    const config = {
      getSessionId: () => 'old-session-id',
      getTargetDir: () => '/tmp',
      getLlmClient: () => ({
        initialize: vi.fn().mockResolvedValue(undefined),
      }),
      startNewSession: vi.fn(),
      getGoalRuntimeReady: vi.fn().mockResolvedValue({}),
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getBackgroundShellRegistry: () => ({
        getAll: vi.fn().mockReturnValue([]),
        hasRunningEntries: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        getRunning: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
      }),
      getWorkflowRunRegistry: () => ({
        hasRunningEntries: vi.fn().mockReturnValue(false),
        list: vi.fn().mockReturnValue([]),
        listStartingRunIds: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
        abortAll: vi.fn(),
      }),
      loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
      getBackgroundAgentResumeService: () => ({
        buildRecoveredBackgroundAgentsNotice: vi.fn(),
      }),
      getChatRecordingService: () => ({ rebuildTurnBoundaries: vi.fn() }),
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        // AppContainer passes its latch-reconciling wrapper here; the
        // rebuilt history must flow through it, not the raw manager.
        // AppContainer はここにラッチを整合させるラッパーを渡す。再構築した履歴は
        // 素の historyManager ではなく、このラッパーを通らなければならない。
        loadHistory: overrideLoadHistory,
        startNewSession: vi.fn(),
        seedPromptCount: vi.fn(),
      }),
    );

    resumeMocks.resolvePendingLoadSession({
      conversation: resumeMocks.makeConversation([
        { role: 'user', parts: [{ text: 'hello' }] },
      ]),
    });
    await act(async () => {
      await result.current.handleResume('session-2');
    });

    expect(overrideLoadHistory).toHaveBeenCalledTimes(1);
    expect(overrideLoadHistory).toHaveBeenCalledWith(
      expect.arrayContaining([expect.anything()]),
      'session-2',
    );
    expect(historyManager.loadHistory).not.toHaveBeenCalled();
    expect(historyManager.clearItems).toHaveBeenCalledTimes(1);
  });

  // 【補足】会話の最後がモデルのツール呼び出し（functionCall）で、その結果（functionResponse）が
  // 無い = ツール実行中にプロセスが止まったセッションを再開した場合、
  // 「stopped during tool execution」を含む INFO 告知が履歴に追加されることを確認する。
  // ユーザーが「前回は途中で止まっていた」と気付けるようにするための告知。
  it('adds a recovery notice when resuming an interrupted tool turn', async () => {
    resumeMocks.reset();
    resumeMocks.createPendingLoadSession();

    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const startNewSession = vi.fn();
    const llmClient = {
      initialize: vi.fn().mockResolvedValue(undefined),
    };

    const config = {
      getSessionId: () => 'old-session-id',
      getTargetDir: () => '/tmp',
      getLlmClient: () => llmClient,
      startNewSession: vi.fn(),
      getGoalRuntimeReady: vi.fn().mockResolvedValue({}),
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getBackgroundShellRegistry: () => ({
        getAll: vi.fn().mockReturnValue([]),
        hasRunningEntries: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        getRunning: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
      }),
      getWorkflowRunRegistry: () => ({
        hasRunningEntries: vi.fn().mockReturnValue(false),
        list: vi.fn().mockReturnValue([]),
        listStartingRunIds: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
        abortAll: vi.fn(),
      }),
      loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
      getBackgroundAgentResumeService: () => ({
        buildRecoveredBackgroundAgentsNotice: vi.fn(),
      }),
      getChatRecordingService: () => ({ rebuildTurnBoundaries: vi.fn() }),
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      }),
    );

    const resumePromise = result.current.handleResume('session-2');
    resumeMocks.resolvePendingLoadSession({
      conversation: resumeMocks.makeConversation([
        { role: 'user', parts: [{ text: 'read file' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'read_file',
                args: { path: 'a.txt' },
              },
            },
          ],
        },
      ]),
    });
    await act(async () => {
      await resumePromise;
    });

    expect(historyManager.loadHistory).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'info',
          text: expect.stringContaining('stopped during tool execution'),
        }),
      ]),
      'session-2',
    );
  });

  // 【補足】設定 ui.history.collapseOnResume が true のとき、再開した古い履歴が折りたたまれる
  // （各項目に suppressOnRestore が付き、代わりに 'collapse-summary' の要約項目が入る）ことを確認する。
  // ここでは本物の useHistory を同じ renderHook 内で使い、実際の履歴 state を検証している。
  it('applies collapseOnResume policy when resuming a session', async () => {
    const startNewSession = vi.fn();
    const llmClient = {
      initialize: vi.fn(),
    };
    const resetMonitorRegistry = vi.fn();

    const config = {
      getSessionId: () => 'old-session-id',
      getTargetDir: () => '/tmp',
      getLlmClient: () => llmClient,
      startNewSession: vi.fn(),
      getGoalRuntimeReady: vi.fn().mockResolvedValue({}),
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getBackgroundShellRegistry: () => ({
        getAll: vi.fn().mockReturnValue([]),
        hasRunningEntries: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        getRunning: vi.fn().mockReturnValue([]),
        reset: resetMonitorRegistry,
      }),
      getWorkflowRunRegistry: () => ({
        hasRunningEntries: vi.fn().mockReturnValue(false),
        list: vi.fn().mockReturnValue([]),
        listStartingRunIds: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
        abortAll: vi.fn(),
      }),
      loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
      getChatRecordingService: () => ({ rebuildTurnBoundaries: vi.fn() }),
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const settingsWithCollapse = {
      merged: {
        ui: {
          history: {
            collapseOnResume: true,
          },
        },
      },
    } as unknown as LoadedSettings;

    const { result } = renderHook(() => {
      const historyManager = useHistory();
      const resumeCommand = useResumeCommand({
        config,
        settings: settingsWithCollapse,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      });
      return { historyManager, resumeCommand };
    });

    let resumePromise: Promise<void> | undefined;
    act(() => {
      resumePromise = result.current.resumeCommand.handleResume('session-3');
    });

    resumeMocks.resolvePendingLoadSession({
      conversation: resumeMocks.makeConversation([
        { role: 'user', parts: [{ text: 'hello' }] },
      ]),
    });
    await act(async () => {
      await resumePromise;
    });

    // Verify that the history state contains the suppressed item and the summary item
    // 履歴 state に「非表示化された項目」と「要約項目」の両方が含まれることを検証する
    const history = result.current.historyManager.history;
    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          display: expect.objectContaining({ suppressOnRestore: true }),
        }),
        expect.objectContaining({
          display: expect.objectContaining({ kind: 'collapse-summary' }),
        }),
      ]),
    );
  });

  // 【補足】再開したセッションに一時停止中のバックグラウンドエージェントが残っていた場合
  // （loadPausedBackgroundAgents が 2 件返す）、件数付きの告知文が INFO として履歴に追加されることを確認する。
  it('adds a recovered-background-agents notice when paused agents are restored', async () => {
    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const startNewSession = vi.fn();
    const llmClient = {
      initialize: vi.fn(),
    };
    const buildRecoveredBackgroundAgentsNotice = vi
      .fn()
      .mockReturnValue('Recovered 2 interrupted background agents.');

    const config = {
      getSessionId: () => 'old-session-id',
      getTargetDir: () => '/tmp',
      getLlmClient: () => llmClient,
      startNewSession: vi.fn(),
      getGoalRuntimeReady: vi.fn().mockResolvedValue({}),
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getBackgroundShellRegistry: () => ({
        getAll: vi.fn().mockReturnValue([]),
        hasRunningEntries: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        getRunning: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
      }),
      getWorkflowRunRegistry: () => ({
        hasRunningEntries: vi.fn().mockReturnValue(false),
        list: vi.fn().mockReturnValue([]),
        listStartingRunIds: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
        abortAll: vi.fn(),
      }),
      loadPausedBackgroundAgents: vi
        .fn()
        .mockResolvedValue([{ agentId: 'a' }, { agentId: 'b' }]),
      getBackgroundAgentResumeService: () => ({
        buildRecoveredBackgroundAgentsNotice,
      }),
      getChatRecordingService: () => ({ rebuildTurnBoundaries: vi.fn() }),
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleResume('session-3');
    });

    expect(config.loadPausedBackgroundAgents).toHaveBeenCalledWith('session-3');
    expect(buildRecoveredBackgroundAgentsNotice).toHaveBeenCalledWith(2);
    expect(historyManager.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: 'Recovered 2 interrupted background agents.',
      }),
      expect.any(Number),
    );
  });

  // 【補足】現在のセッションでバックグラウンドエージェントが実行中なら、再開を拒否することを確認する。
  // 切り替えてしまうと実行中の作業が宙に浮く（結果の届け先セッションが変わる）ため。
  // 拒否時はダイアログを閉じ、セッション切り替え・履歴操作は一切せず、
  // 実行中エージェントの ID（[bg_ab12cd34]）を含むエラーを 1 件だけ履歴に出す。
  it('blocks resume when the current session still has running background work', async () => {
    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const startNewSession = vi.fn();

    const config = {
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: vi.fn().mockReturnValue(true),
        getAll: vi.fn().mockReturnValue([
          {
            agentId: 'bg_ab12cd34',
            isBackgrounded: true,
            status: 'running',
            description: 'long-running research',
            startTime: Date.now(),
          },
        ]),
        reset: vi.fn(),
      }),
      getBackgroundShellRegistry: () => ({
        getAll: vi.fn().mockReturnValue([]),
        hasRunningEntries: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        getRunning: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
      }),
      getWorkflowRunRegistry: () => ({
        hasRunningEntries: vi.fn().mockReturnValue(false),
        list: vi.fn().mockReturnValue([]),
        listStartingRunIds: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
        abortAll: vi.fn(),
      }),
      getTargetDir: () => '/tmp',
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      }),
    );

    act(() => {
      result.current.openResumeDialog();
    });

    await act(async () => {
      await result.current.handleResume('session-blocked');
    });

    expect(result.current.isResumeDialogOpen).toBe(false);
    expect(startNewSession).not.toHaveBeenCalled();
    expect(historyManager.clearItems).not.toHaveBeenCalled();
    expect(historyManager.loadHistory).not.toHaveBeenCalled();
    expect(historyManager.addItem).toHaveBeenCalledTimes(1);
    const blockedItem = historyManager.addItem.mock.calls[0]?.[0] as {
      type: string;
      text: string;
    };
    expect(blockedItem.type).toBe('error');
    expect(blockedItem.text).toContain(BACKGROUND_WORK_SWITCH_BLOCKED_MESSAGE);
    expect(blockedItem.text).toContain('[bg_ab12cd34]');
  });

  // 【補足】上と同じ拒否が、実行中のモニター（ログ監視など、MonitorRegistry の項目）でも働くことを確認する。
  it('blocks resume when the current session still has a running monitor', async () => {
    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const startNewSession = vi.fn();

    const config = {
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: vi.fn().mockReturnValue(false),
        getAll: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
      }),
      getBackgroundShellRegistry: () => ({
        getAll: vi.fn().mockReturnValue([]),
        hasRunningEntries: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        getRunning: vi.fn().mockReturnValue([
          {
            monitorId: 'mon_123',
            status: 'running',
            description: 'tail -f /var/log/app.log',
            startTime: Date.now(),
          },
        ]),
        reset: vi.fn(),
      }),
      getWorkflowRunRegistry: () => ({
        hasRunningEntries: vi.fn().mockReturnValue(false),
        list: vi.fn().mockReturnValue([]),
        listStartingRunIds: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
        abortAll: vi.fn(),
      }),
      getTargetDir: () => '/tmp',
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      }),
    );

    act(() => {
      result.current.openResumeDialog();
    });

    await act(async () => {
      await result.current.handleResume('session-blocked');
    });

    expect(result.current.isResumeDialogOpen).toBe(false);
    expect(startNewSession).not.toHaveBeenCalled();
    expect(historyManager.clearItems).not.toHaveBeenCalled();
    expect(historyManager.loadHistory).not.toHaveBeenCalled();
    expect(historyManager.addItem).toHaveBeenCalledTimes(1);
    const blockedItem = historyManager.addItem.mock.calls[0]?.[0] as {
      type: string;
      text: string;
    };
    expect(blockedItem.type).toBe('error');
    expect(blockedItem.text).toContain(BACKGROUND_WORK_SWITCH_BLOCKED_MESSAGE);
    expect(blockedItem.text).toContain('[mon_123]');
  });

  // 【補足】core 切り替え後、Goal ランタイムの準備（getGoalRuntimeReady）が
  // 「保存された Goal 状態が壊れている」で失敗した場合のロールバックを検証する。
  // 期待される流れ:
  // 1. config.startNewSession('new-session-id') で core が新セッションに切り替わる。
  // 2. Goal ランタイムが例外 → catch 節で config.startNewSession('old-session-id', 旧データ) により戻す。
  // 3. 旧セッションのバックグラウンドエージェントを再読み込みし、LLM クライアントを再初期化する。
  // 4. UI 側は一度も切り替わらず、「Failed to resume session: …」エラーが表示される。
  // 5. スワップスロットは abort でちょうど 1 回閉じられ、commit はされない。
  it('rolls core back when persisted Goal state is malformed', async () => {
    resumeMocks.reset();
    const startNewSession = vi.fn();
    const llmClient = makeSwapSlotClient();
    const goalFailure = new Error('unsupported Goal lifecycle record');

    const config = {
      getSessionId: () => 'old-session-id',
      getTargetDir: () => '/tmp',
      getLlmClient: () => llmClient,
      startNewSession: vi.fn(),
      getGoalRuntimeReady: vi.fn().mockRejectedValue(goalFailure),
      getBackgroundTaskRegistry: () => ({
        hasRunningTasks: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getBackgroundShellRegistry: () => ({
        getAll: vi.fn().mockReturnValue([]),
        hasRunningEntries: vi.fn().mockReturnValue(false),
        reset: vi.fn(),
      }),
      getMonitorRegistry: () => ({
        getRunning: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
      }),
      getWorkflowRunRegistry: () => ({
        hasRunningEntries: vi.fn().mockReturnValue(false),
        list: vi.fn().mockReturnValue([]),
        listStartingRunIds: vi.fn().mockReturnValue([]),
        reset: vi.fn(),
        abortAll: vi.fn(),
      }),
      loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
      getChatRecordingService: () => ({ rebuildTurnBoundaries: vi.fn() }),
      getDebugLogger: () => ({
        warn: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as import('@qwen-code/qwen-code-core').Config;

    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleResume('new-session-id');
    });

    // Core was swapped to the new session, then rolled back to the old one
    // with its persisted state reloaded for the rollback re-initialize.
    // core はいったん新セッションに切り替わり、その後旧セッションへ戻された。その際、
    // ロールバック時の再初期化のために旧セッションの永続化済み状態が読み直されている。
    expect(config.startNewSession).toHaveBeenNthCalledWith(
      1,
      'new-session-id',
      expect.any(Object),
    );
    expect(config.startNewSession).toHaveBeenNthCalledWith(
      2,
      'old-session-id',
      expect.objectContaining({ conversation: expect.anything() }),
    );
    expect(config.loadPausedBackgroundAgents).toHaveBeenCalledWith(
      'old-session-id',
    );
    // UI never swapped.
    // UI は一度も切り替わっていない。
    expect(startNewSession).not.toHaveBeenCalled();
    expect(historyManager.clearItems).not.toHaveBeenCalled();
    expect(historyManager.loadHistory).not.toHaveBeenCalled();
    // User sees the failure.
    // ユーザーには失敗が表示される。
    expect(historyManager.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(
          /Failed to resume session.*unsupported Goal lifecycle record/,
        ),
      }),
      expect.any(Number),
    );
    // The forward initialize never ran (the Goal runtime rejected before
    // it); the single call is the rollback's re-initialize of the old
    // session, which re-hydrates the client against the restored session
    // the same way /branch's rollback does (#9844 review).
    // 順方向の initialize は一度も実行されていない（その前に Goal ランタイムが失敗した）。
    // 唯一の呼び出しはロールバック時の旧セッション再初期化で、/branch のロールバックと同じく
    // 復元したセッションに合わせてクライアントを再水和（re-hydrate）する（#9844 のレビュー）。
    expect(llmClient.initialize).toHaveBeenCalledTimes(1);
    // The rollback aborted the transaction this attempt opened. The return
    // value is deliberately NOT asserted: the failure landed before the
    // forward initialize(), so the real client armed nothing and returns
    // false here ("abort with an open but unarmed transaction is a no-op"
    // in client.telemetrySwap.test.ts) — the slot fake over-approximates
    // that case (see mock-swap-slot-client.ts). The load-bearing hook
    // invariants: abort ran exactly once and commit never did.
    // ロールバックは、この試行が開いたトランザクションを abort した。戻り値はあえて検証しない:
    // 失敗は順方向の initialize() より前に起きたので、本物のクライアントは何も準備（arm）しておらず
    // ここでは false を返す（client.telemetrySwap.test.ts の「開いているが未準備のトランザクションの
    // abort は何もしない」）。スロットのフェイクはこのケースを広めに近似する（mock-swap-slot-client.ts 参照）。
    // フックにとって要となる不変条件は「abort がちょうど 1 回実行され、commit は一度も実行されない」こと。
    expect(llmClient.abortTelemetrySwap).toHaveBeenCalledTimes(1);
    expect(llmClient.commitTelemetrySwap).not.toHaveBeenCalled();
  });

  it('re-initializes the outgoing session when resume fails after initialize', async () => {
    // The swap fails AFTER the forward initialize() replayed the incoming
    // session (here: background-agent recovery rejects). Rolling core back
    // must re-initialize the client against the outgoing session — the same
    // shape as /branch's rollback. Without it the client's chat stays on
    // the abandoned session's replayed history and the abort clears
    // initializedSessionId, so a follow-up same-session /resume of the
    // outgoing session skips initialize()'s early return: its replay wipes
    // the outgoing session's live bucket (skill invocations are never
    // persisted) and re-adds its stored telemetry on top of the aggregate
    // that already contains it — the #9833 double-count reintroduced
    // (#9844 review).
    // 切り替えが、順方向の initialize() で再開先セッションを再生（replay）した *後* に失敗する
    // （ここではバックグラウンドエージェントの復旧が reject する）。core を戻す際は、/branch の
    // ロールバックと同じ形で、クライアントを元のセッションに対して再初期化しなければならない。
    // これが無いと、クライアントのチャットは放棄したセッションの再生済み履歴のまま残り、さらに abort が
    // initializedSessionId を消去する。その結果、元のセッションへ同一セッションの /resume をすると
    // initialize() の早期 return を素通りし、その再生が元のセッションの生きた集計バケットを消し
    // （スキル呼び出しは永続化されない）、既に含まれている集計に保存済みテレメトリを再加算してしまう —
    // #9833 の二重計上の再発（#9844 のレビュー）。
    resumeMocks.reset();

    const llmClient = makeSwapSlotClient();
    const resumeFailure = new Error('background agent recovery failed');
    // 【補足】1 回目（再開先セッション用）の loadPausedBackgroundAgents だけ失敗させ、
    // 2 回目以降（ロールバック後の旧セッション用など）は空配列で成功させる。
    const config = {
      ...makeSwapSlotConfig(llmClient),
      loadPausedBackgroundAgents: vi
        .fn()
        .mockRejectedValueOnce(resumeFailure)
        .mockResolvedValue([]),
    } as unknown as import('@qwen-code/qwen-code-core').Config;
    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const startNewSession = vi.fn();

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleResume('new-session-id');
    });

    // The failure surfaced...
    // 失敗は表示された…
    expect(historyManager.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(
          /Failed to resume session.*background agent recovery failed/,
        ),
      }),
      expect.any(Number),
    );
    // Core was swapped to the new session, then rolled back to the old one
    // with its persisted state reloaded for the re-initialize.
    // core はいったん新セッションに切り替わり、その後、再初期化のために永続化済み状態を
    // 読み直したうえで旧セッションへ戻された。
    expect(config.startNewSession).toHaveBeenNthCalledWith(
      1,
      'new-session-id',
      expect.any(Object),
    );
    expect(config.startNewSession).toHaveBeenNthCalledWith(
      2,
      'old-session-id',
      expect.objectContaining({ conversation: expect.anything() }),
    );
    // The forward initialize ran, and the rollback re-initialized the
    // outgoing session (a reverted fix leaves the call count at 1).
    // 順方向の initialize が実行され、さらにロールバックが元のセッションを再初期化した
    // （修正を取り消すと呼び出し回数は 1 のままになる）。
    expect(llmClient.initialize).toHaveBeenCalledTimes(2);
    // The outgoing session's paused agents were reloaded after rollback.
    // ロールバック後、元のセッションの一時停止中エージェントが再読み込みされた。
    expect(config.loadPausedBackgroundAgents).toHaveBeenCalledWith(
      'old-session-id',
    );
    // UI never swapped.
    // UI は一度も切り替わっていない。
    expect(startNewSession).not.toHaveBeenCalled();
    expect(historyManager.clearItems).not.toHaveBeenCalled();
    expect(historyManager.loadHistory).not.toHaveBeenCalled();
    // The rollback aborted the armed transaction and never committed it.
    // The true return is safe to assert here: the forward initialize ran,
    // so the real client armed its undo and also returns true.
    // ロールバックは準備（arm）済みのトランザクションを abort し、commit はしなかった。
    // ここでは戻り値 true を検証しても安全: 順方向の initialize が実行されたので、
    // 本物のクライアントも undo を準備済みで、同じく true を返す。
    expect(llmClient.abortTelemetrySwap).toHaveBeenCalledTimes(1);
    expect(llmClient.abortTelemetrySwap).toHaveReturnedWith(true);
    expect(llmClient.commitTelemetrySwap).not.toHaveBeenCalled();

    // The released slot admits the follow-up same-session resume of the
    // outgoing session (the double-count trigger): it is NOT rejected with
    // "already in progress" and settles cleanly.
    // 解放されたスロットは、元のセッションへの同一セッション再開（二重計上の引き金）を受け付ける:
    // 「already in progress」で拒否されず、きれいに完了する。
    await act(async () => {
      await result.current.handleResume('old-session-id');
    });
    expect(llmClient.beginTelemetrySwap).toHaveBeenCalledTimes(2);
    expect(historyManager.addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
  });

  it('settles the swap slot when resume fails before the core swap', async () => {
    // The latch opens BEFORE the incoming session loads. If that pre-core-
    // swap work rejects, the catch must still settle the transaction this
    // attempt opened — forgetting the settle leaves the single slot
    // occupied and every later swap rejected with "already in progress"
    // (#9844).
    // ラッチ（スワップスロット）は再開先セッションの読み込み *前* に開かれる。core 切り替え前の
    // その処理が reject しても、catch はこの試行が開いたトランザクションを必ず後始末しなければならない —
    // 後始末を忘れると唯一のスロットが占有されたままになり、以後のすべての切り替えが
    // 「already in progress」で拒否される（#9844）。
    resumeMocks.reset();
    resumeMocks.createPendingLoadSession();

    const llmClient = makeSwapSlotClient();
    const config = makeSwapSlotConfig(llmClient);
    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory: vi.fn(),
    };
    const startNewSession = vi.fn();

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      }),
    );

    let resumePromise: Promise<void> | undefined;
    act(() => {
      resumePromise = result.current.handleResume('session-2');
    });
    await act(async () => {
      resumeMocks.rejectPendingLoadSession(new Error('session load failed'));
      await resumePromise;
    });

    // The failure surfaced, and nothing swapped.
    // 失敗は表示され、何も切り替わっていない。
    expect(config.startNewSession).not.toHaveBeenCalled();
    expect(startNewSession).not.toHaveBeenCalled();
    expect(historyManager.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(
          /Failed to resume session.*session load failed/,
        ),
      }),
      expect.any(Number),
    );
    // The catch settled (committed, never aborted) the transaction this
    // attempt opened.
    // catch は、この試行が開いたトランザクションを後始末した（commit で閉じ、abort はしていない）。
    // 【補足】何も再生していない（未準備の）トランザクションなので、取り消すものが無く commit で閉じれば十分。
    expect(llmClient.commitTelemetrySwap).toHaveBeenCalledTimes(1);
    expect(llmClient.abortTelemetrySwap).not.toHaveBeenCalled();

    // The released slot admits the next swap: it is NOT rejected with
    // "already in progress" and completes the full swap.
    // 解放されたスロットは次の切り替えを受け付ける: 「already in progress」で拒否されず、
    // 切り替えが最後まで完了する。
    resumeMocks.reset();
    await act(async () => {
      await result.current.handleResume('session-2');
    });
    expect(llmClient.beginTelemetrySwap).toHaveBeenCalledTimes(2);
    expect(historyManager.addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
    expect(config.startNewSession).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({ conversation: expect.anything() }),
    );
  });

  it('settles the swap slot when resume fails after the UI commit', async () => {
    // Once the UI swap commits, a later failure (here: loadHistory) must
    // not roll core back or abort the committed replay — the catch settles
    // the transaction on top of the forward commit instead (#9844).
    // UI の切り替えが確定した後の失敗（ここでは loadHistory）では、core をロールバックしたり、
    // 確定済みの再生を abort したりしてはならない — 代わりに catch は、順方向の commit に重ねて
    // トランザクションを後始末する（#9844）。
    // 【補足】UI 確定後に core を戻すと、UI は新セッション・記録係は旧セッションという
    // スプリットブレイン（split-brain）状態になるため。
    resumeMocks.reset();

    const llmClient = makeSwapSlotClient();
    const config = makeSwapSlotConfig(llmClient);
    const loadHistory = vi.fn().mockImplementation(() => {
      throw new Error('history items failed after commit');
    });
    const historyManager = {
      addItem: vi.fn(),
      clearItems: vi.fn(),
      loadHistory,
    };
    const startNewSession = vi.fn();

    const { result } = renderHook(() =>
      useResumeCommand({
        config,
        settings: mockSettings,
        historyManager,
        startNewSession,
        seedPromptCount: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.handleResume('session-2');
    });

    // The failure surfaced...
    // 失敗は表示された…
    expect(historyManager.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(
          /Failed to resume session.*history items failed after commit/,
        ),
      }),
      expect.any(Number),
    );
    // ...but the swap stands: UI swapped, core did NOT roll back (a second
    // startNewSession call with the old id would be the rollback).
    // …しかし切り替え自体は有効なまま: UI は切り替わり、core はロールバックしていない
    // （旧 ID での 2 回目の startNewSession 呼び出しがあれば、それがロールバック）。
    expect(startNewSession).toHaveBeenCalledTimes(1);
    expect(startNewSession).toHaveBeenCalledWith('session-2');
    expect(config.startNewSession).toHaveBeenCalledTimes(1);
    // Never an abort (which would drop the committed session's replay), and
    // the catch's settle ran on top of the forward commit.
    // abort は一度もしない（すれば確定済みセッションの再生が捨てられる）。そして catch の後始末は
    // 順方向の commit に重ねて実行された（commit が計 2 回）。
    expect(llmClient.abortTelemetrySwap).not.toHaveBeenCalled();
    expect(llmClient.commitTelemetrySwap).toHaveBeenCalledTimes(2);

    // The slot is free for the next swap: NOT rejected with "already in
    // progress".
    // スロットは次の切り替えのために空いている: 「already in progress」で拒否されない。
    loadHistory.mockReset();
    await act(async () => {
      await result.current.handleResume('session-2');
    });
    expect(llmClient.beginTelemetrySwap).toHaveBeenCalledTimes(2);
    expect(historyManager.addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
  });
});

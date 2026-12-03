/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useBranchCommand } from './useBranchCommand.js';
import { makeSwapSlotClient } from '../../test-utils/mock-swap-slot-client.js';
import type { LoadedSettings } from '../../config/settings.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';
import { ModSession } from '../../services/mod-session.js';

// 【補足】このファイルの役割: `/branch` コマンドの本体フック useBranchCommand（./useBranchCommand.ts、
// 呼び出し元は AppContainer.tsx）の単体テスト。/branch は現在の会話（JSONL に記録されたセッション）を
// 複製（fork）して新しいセッション ID に切り替え、分岐先で作業を続けられるようにする。
// 処理のおおまかな順序（テストで固定している契約）:
//   0. テレメトリ切り替えスロット（swap latch）を確保。他の /resume や /branch が実行中なら拒否
//   1. 元セッションの記録を確定（finalize）してディスクへ書き出し（flush）
//   2. ロールバック用に親セッションを読み込む → fork → 仮読み込み → タイトル保存（rename）→ 最終読み込み
//   3. core 側のセッションを切り替え（config.startNewSession）→ Goal ランタイムの準備待ち
//      → LLM クライアント初期化
//   4. UI 側を切り替え（履歴クリア・再読み込み・セッション名表示・成功メッセージ）
// 失敗時は「core と UI が別々のセッションを指す不整合（split-brain）」を起こさないよう、
// 段階に応じて fork の削除や core の親セッションへの巻き戻し（rollback）を行う。
// 【補足】ほぼすべての依存（SessionService、ChatRecordingService、各レジストリ、LLM クライアント）を
// vi.fn() のモックで置き換え、呼び出しの有無・順序（mock.invocationCallOrder）で振る舞いを検証する。

// 【補足】履歴の折りたたみ設定（collapseOnResume）を無効にした最小限の設定オブジェクト。
const mockSettings = {
  merged: { ui: { history: { collapseOnResume: false } } },
} as unknown as LoadedSettings;

describe('useBranchCommand', () => {
  let forkSession: ReturnType<typeof vi.fn>;
  let loadSession: ReturnType<typeof vi.fn>;
  let removeSession: ReturnType<typeof vi.fn>;
  let renameSession: ReturnType<typeof vi.fn>;
  let finalize: ReturnType<typeof vi.fn>;
  let flush: ReturnType<typeof vi.fn>;
  let getCurrentCustomTitle: ReturnType<typeof vi.fn>;
  let getSessionDisplayName: ReturnType<typeof vi.fn>;
  let startNewSessionConfig: ReturnType<typeof vi.fn>;
  let getGoalRuntimeReady: ReturnType<typeof vi.fn>;
  let startNewSessionUI: ReturnType<typeof vi.fn>;
  let seedPromptCount: ReturnType<typeof vi.fn>;
  let clearPendingState: ReturnType<typeof vi.fn>;
  let findSessionTitlesByPrefix: ReturnType<typeof vi.fn>;
  let clearItems: ReturnType<typeof vi.fn>;
  let loadHistory: ReturnType<typeof vi.fn>;
  let setSessionName: ReturnType<typeof vi.fn>;
  let remount: ReturnType<typeof vi.fn>;
  let addItem: ReturnType<typeof vi.fn>;
  let backgroundTaskRegistry: {
    hasRunningTasks: ReturnType<typeof vi.fn>;
    getAll: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
  };
  let monitorRegistry: {
    getRunning: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
  };
  let backgroundShellRegistry: {
    hasRunningEntries: ReturnType<typeof vi.fn>;
    getAll: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
  };
  let workflowRunRegistry: {
    hasRunningEntries: ReturnType<typeof vi.fn>;
    list: ReturnType<typeof vi.fn>;
    listStartingRunIds: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
    abortAll: ReturnType<typeof vi.fn>;
  };
  // Mock Config shape covers only what useBranchCommand touches.
  // （モックの Config は useBranchCommand が触る部分だけを持つ。そのため型は any にしている）
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let config: any;

  // 【補足】useBranchCommand に渡すオプション一式を毎回組み立てる。beforeEach で作り直された
  // 最新のモックを参照するため、定数ではなく関数にしている。
  const makeOptions = () => ({
    config,
    settings: mockSettings,
    historyManager: { clearItems, loadHistory, addItem },
    startNewSession: startNewSessionUI,
    seedPromptCount,
    clearPendingState,
    setSessionName,
    remount,
  });

  // Helper to build a ChatRecord-shaped user message for loadSession mocks.
  // Keeps intent explicit at each call site (genuine user msg vs. synthetic
  // subtype vs. non-text) without pulling in the full ChatRecord type here.
  //
  // 日本語
  // loadSession のモック用に、ChatRecord 形式のユーザーメッセージを作るヘルパー。
  // 完全な ChatRecord 型を持ち込まずに、呼び出し箇所ごとの意図（本物のユーザー発言か、
  // subtype 付きの合成メッセージか、テキスト以外か）を明示できるようにする。
  const userRecord = (text: string, subtype?: string) => ({
    uuid: 'u' + text.slice(0, 3),
    parentUuid: null,
    sessionId: 'sid',
    type: 'user' as const,
    ...(subtype ? { subtype } : {}),
    timestamp: 't',
    cwd: '/',
    version: 'v',
    message: { role: 'user', parts: [{ text }] },
  });

  // 【補足】各テストの前に全モックを「正常に成功する」既定の挙動で作り直す。
  // 個々のテストは必要なモックだけ mockRejectedValue などで失敗させて分岐を再現する。
  beforeEach(() => {
    forkSession = vi
      .fn()
      .mockResolvedValue({ filePath: '/tmp/new.jsonl', copiedCount: 2 });
    removeSession = vi.fn().mockResolvedValue(true);
    renameSession = vi.fn().mockResolvedValue(true);
    loadSession = vi.fn().mockResolvedValue({
      conversation: {
        messages: [userRecord('help me fix the login bug')],
      },
      filePath: '/tmp/new.jsonl',
      lastCompletedUuid: 'u2',
    });
    finalize = vi.fn();
    flush = vi.fn().mockResolvedValue(undefined);
    getCurrentCustomTitle = vi.fn().mockReturnValue(undefined);
    getSessionDisplayName = vi.fn().mockResolvedValue(undefined);
    findSessionTitlesByPrefix = vi.fn().mockResolvedValue([]);
    startNewSessionConfig = vi.fn();
    getGoalRuntimeReady = vi.fn().mockResolvedValue({});
    startNewSessionUI = vi.fn();
    seedPromptCount = vi.fn();
    clearPendingState = vi.fn();
    clearItems = vi.fn();
    loadHistory = vi.fn();
    setSessionName = vi.fn();
    remount = vi.fn();
    addItem = vi.fn();
    backgroundTaskRegistry = {
      hasRunningTasks: vi.fn().mockReturnValue(false),
      getAll: vi.fn().mockReturnValue([]),
      reset: vi.fn(),
    };
    monitorRegistry = {
      getRunning: vi.fn().mockReturnValue([]),
      reset: vi.fn(),
    };
    backgroundShellRegistry = {
      hasRunningEntries: vi.fn().mockReturnValue(false),
      getAll: vi.fn().mockReturnValue([]),
      reset: vi.fn(),
    };
    workflowRunRegistry = {
      hasRunningEntries: vi.fn().mockReturnValue(false),
      list: vi.fn().mockReturnValue([]),
      listStartingRunIds: vi.fn().mockReturnValue([]),
      reset: vi.fn(),
      abortAll: vi.fn(),
    };
    config = {
      getSessionId: () => '12345678-aaaa-bbbb-cccc-dddddddddddd',
      getSessionService: () => ({
        forkSession,
        loadSession,
        removeSession,
        renameSession,
        findSessionTitlesByPrefix,
        getSessionDisplayName,
      }),
      getChatRecordingService: () => ({
        finalize,
        flush,
        getCurrentCustomTitle,
      }),
      getLlmClient: () => ({ initialize: vi.fn() }),
      getBackgroundTaskRegistry: () => backgroundTaskRegistry,
      getMonitorRegistry: () => monitorRegistry,
      getBackgroundShellRegistry: () => backgroundShellRegistry,
      getWorkflowRunRegistry: () => workflowRunRegistry,
      startNewSession: startNewSessionConfig,
      getGoalRuntimeReady,
      getDebugLogger: () => ({ warn: vi.fn() }),
    };
  });

  // 【補足】ワークフローモードの状態スナップショット取得（captureWorkflowModeState）は、
  // スワップ用ラッチ（latch: 同時実行を防ぐ排他フラグ）を確保した状態で行い、その完了を待ってから
  // fork すること。held という未解決の Promise でスナップショット取得を止めておき、その間に
  // fork が呼ばれていない（forksBeforeSnapshot === 0）ことを確認する。初期化失敗後は
  // スナップショットから状態が復元（restore）され、ラッチも解放されること。
  it('waits for the mode snapshot under the swap latch before forking', async () => {
    const client = makeSwapSlotClient();
    client.initialize.mockRejectedValueOnce(new Error('destination failed'));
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
      getLlmClient: () => client,
      captureWorkflowModeState: async () => {
        expect(client.isTelemetrySwapInProgress()).toBe(true);
        await held;
        return snapshot;
      },
      restoreWorkflowModeState: restore,
    });
    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.handleBranch();
    });
    const forksBeforeSnapshot = forkSession.mock.calls.length;
    await act(async () => {
      finish();
      await pending;
    });
    expect(forksBeforeSnapshot).toBe(0);
    expect(restore).toHaveBeenCalledExactlyOnceWith(snapshot);
    expect(client.isTelemetrySwapInProgress()).toBe(false);
  });

  // 【補足】Mod（ユーザー拡張）のツール所有権が、失敗の段階ごとに正しく扱われることを検証する。
  //   - rollback-init: 切り替え後の初期化に失敗し core を巻き戻した → 所有権を新たに復元
  //   - forward-old: core の切り替え自体が状態変更前に失敗 → 所有権を新たに復元
  //   - forward-target: core が新セッションに切り替わった後に失敗 → 復元しない（中断のまま）
  //   - before-invalidate: fork が失敗し、ツールの無効化より前に止まった → 何も変えない
  // captureToolSignal() は AbortSignal を返し、aborted でツールが無効化されたかを判定する。
  it.each([
    'rollback-init',
    'forward-old',
    'forward-target',
    'before-invalidate',
  ])('restores eligible Mod ownership after %s', async (mode) => {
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
    startNewSessionConfig.mockImplementation((id) => {
      if (!id) throw new Error('missing session ID');
      if (mode === 'forward-old')
        throw new Error('start failed before mutation');
      sessionId = id;
      if (mode === 'forward-target')
        throw new Error('start failed after mutation');
      return sessionId;
    });
    config.getLlmClient = () => client;
    if (mode === 'before-invalidate')
      forkSession.mockRejectedValue(new Error('fork failed'));
    try {
      const { result } = renderHook(() => useBranchCommand(makeOptions()));
      await act(async () => {
        await result.current.handleBranch('recovery');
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

  // 【補足】バックグラウンドタスクが実行中のときは分岐を拒否し、何も変更せずにエラーを表示すること。
  // 分岐するとセッションが切り替わり、実行中のタスクの結果の行き先が失われるため。
  it('refuses to branch while background work is running', async () => {
    backgroundTaskRegistry.hasRunningTasks.mockReturnValue(true);
    backgroundTaskRegistry.getAll.mockReturnValue([
      {
        agentId: 'bg_ab12cd34',
        isBackgrounded: true,
        status: 'running',
        description: 'long-running research',
        startTime: Date.now(),
      },
    ]);

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('blocked');
    });

    expect(finalize).not.toHaveBeenCalled();
    expect(forkSession).not.toHaveBeenCalled();
    expect(startNewSessionConfig).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledTimes(1);
    const blockedItem = addItem.mock.calls[0]?.[0] as {
      type: string;
      text: string;
    };
    expect(blockedItem.type).toBe('error');
    expect(blockedItem.text).toContain('running background tasks');
    expect(blockedItem.text).toContain('[bg_ab12cd34]');
  });

  it.each([false, true])(
    // 【補足】Mod のセッション同期（syncSession('resume')）は分岐が確定した後にだけ、
    // かつ UI 切り替え（startNewSessionUI）より後に行われること。失敗時は呼ばれないこと。
    'synchronizes Mods only after a committed branch (failed: %s)',
    async (failed) => {
      const syncSession = vi.fn().mockResolvedValue(undefined);
      const binding = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({
          syncSession,
          invalidateTools: vi.fn(),
          restoreTools: vi.fn().mockResolvedValue(undefined),
        } as unknown as interactiveMods.InteractiveModSession);
      if (failed)
        getGoalRuntimeReady.mockRejectedValueOnce(new Error('invalid branch'));
      try {
        const { result } = renderHook(() => useBranchCommand(makeOptions()));
        await act(async () => {
          await result.current.handleBranch('mod-lifecycle');
        });
        if (failed) {
          expect(syncSession).not.toHaveBeenCalled();
          expect(startNewSessionUI).not.toHaveBeenCalled();
        } else {
          expect(binding).toHaveBeenCalledWith(config);
          expect(syncSession).toHaveBeenCalledExactlyOnceWith('resume');
          expect(startNewSessionUI.mock.invocationCallOrder[0]).toBeLessThan(
            syncSession.mock.invocationCallOrder[0],
          );
        }
      } finally {
        binding.mockRestore();
      }
    },
  );

  it('seeds the prompt counter past the forked transcript claims', async () => {
    // The fork's records are remapped to the new session id by forkSession;
    // startNewSession reinstalls promptCount 0, so without a seed the next
    // pre-increment mint re-uses an id the forked transcript still wears.
    // The seed is highestClaim + 1, computed against the NEW session id, and
    // must land AFTER the stats reset.
    //
    // 日本語
    // fork のレコードは forkSession によって新しいセッション ID に付け替えられる。startNewSession は
    // promptCount を 0 に戻すため、初期値（seed）を与えないと、次に前置インクリメントで発行する ID が
    // fork した記録ですでに使われている ID と重複する。seed は「使用済みの最大番号 + 1」で、
    // 新しいセッション ID を基準に計算し、統計のリセットより「後」に設定しなければならない。
    // 【補足】promptId は `<セッションID>########<番号>` 形式。
    loadSession.mockImplementation(async (id: string) => ({
      conversation: {
        messages: [
          ...[0, 1].map((turn) => ({
            ...userRecord(`turn ${turn}`),
            sessionId: id,
            promptId: `${id}########${turn}`,
          })),
          // A background notification claims a higher id but is not a user
          // turn, so the mint seed (6) and the user-turn seed (2) diverge and
          // the assertion can tell them apart (R16).
          //
          // 日本語
          // バックグラウンド通知はより大きな ID を使っているがユーザーのターンではない。そのため
          // 発行用 seed（6）とユーザーターン数の seed（2）が異なる値になり、アサーションで両者を区別できる（R16）。
          {
            ...userRecord('background', 'notification'),
            sessionId: id,
            promptId: `${id}########5`,
          },
        ],
      },
      filePath: '/tmp/new.jsonl',
      lastCompletedUuid: 'u2',
    }));

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('seeded');
    });

    // Mint seed 6 (highest claimed id 5 + 1); the visible Prompts statistic
    // seeds from the user-turn count (2), not the mint seed (S1).
    // （発行用 seed は 6（使用済み最大 ID 5 + 1）。画面に見える Prompts 統計は発行用 seed ではなく、
    // ユーザーターン数（2）から設定される（S1））
    expect(seedPromptCount).toHaveBeenCalledWith(6, 2);
    expect(startNewSessionUI.mock.invocationCallOrder[0]).toBeLessThan(
      seedPromptCount.mock.invocationCallOrder[0]!,
    );
  });

  // 【補足】分岐が初期化された後に、各レジストリに残った終了済みのバックグラウンド状態をリセットすること。
  // 順序も検証: 保留状態のクリアは履歴の再読み込みより前、レジストリのリセットは UI 切り替えより後。
  it('clears terminal background state after the branch initializes', async () => {
    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('ready');
    });

    expect(backgroundTaskRegistry.reset).toHaveBeenCalledOnce();
    expect(monitorRegistry.reset).toHaveBeenCalledOnce();
    expect(backgroundShellRegistry.reset).toHaveBeenCalledOnce();
    expect(workflowRunRegistry.reset).toHaveBeenCalledOnce();
    expect(clearPendingState).toHaveBeenCalledOnce();
    expect(clearPendingState.mock.invocationCallOrder[0]).toBeLessThan(
      loadHistory.mock.invocationCallOrder[0]!,
    );
    expect(startNewSessionUI.mock.invocationCallOrder[0]).toBeLessThan(
      backgroundTaskRegistry.reset.mock.invocationCallOrder[0]!,
    );
  });

  it('persists and reloads the title before switching core or UI', async () => {
    // The parent snapshot must come AFTER finalize(): finalize() appends a
    // trailing custom_title record to the parent JSONL, advancing the
    // recorder's lastCompletedUuid. A snapshot taken before that captures
    // a stale tail; on rollback the restored recorder would chain its next
    // record's parentUuid to a record that's no longer the JSONL tail,
    // orphaning the custom_title record from the parent chain.
    //
    // 日本語
    // 親セッションのスナップショットは finalize() の「後」でなければならない。finalize() は親の JSONL の
    // 末尾に custom_title レコードを追記し、記録係（recorder）の lastCompletedUuid を進める。それより前に
    // 取ったスナップショットは古い末尾を指してしまう。するとロールバック時に、復元された recorder が
    // 次のレコードの parentUuid を「もう JSONL の末尾ではないレコード」につなげ、custom_title レコードが
    // 親チェーンから孤立する。
    // 【補足】各モックが order 配列に名前を積むことで、呼び出し順序全体を 1 つの配列として検証している。
    const order: string[] = [];
    finalize.mockImplementation(() => order.push('finalize'));
    flush.mockImplementation(async () => {
      order.push('flush');
    });
    forkSession.mockImplementation(async () => {
      order.push('fork');
      return { filePath: '/tmp/new.jsonl', copiedCount: 2 };
    });
    loadSession.mockImplementation(async () => {
      order.push('load');
      return {
        conversation: { messages: [] },
        filePath: '/tmp/new.jsonl',
        lastCompletedUuid: 'u',
      };
    });
    renameSession.mockImplementation(async () => {
      order.push('rename');
      return true;
    });
    startNewSessionConfig.mockImplementation(() => order.push('config.start'));
    getGoalRuntimeReady.mockImplementation(async () => {
      order.push('goal.ready');
      return {};
    });

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });

    expect(order).toEqual([
      'finalize',
      'flush',
      'load', // parent snapshot for rollback (after finalize so it captures the custom_title append) （ロールバック用の親スナップショット。custom_title の追記を含めるため finalize の後）
      'fork',
      'load', // provisional fork load （fork の仮読み込み）
      'rename',
      'load', // final load after title persistence （タイトル保存後の最終読み込み）
      'config.start',
      'goal.ready',
    ]);
  });

  // 【補足】core に渡すセッションデータは、タイトル追記後に読み直したもの（titled）であること。
  // 仮読み込み（provisional）を渡すと、記録の末尾がタイトルレコードより前を指してしまう。
  it('starts the forked recorder from the post-title JSONL tail', async () => {
    const parent = {
      conversation: { messages: [userRecord('parent msg')] },
      filePath: '/tmp/parent.jsonl',
      lastCompletedUuid: 'parent-tail',
    };
    const provisional = {
      conversation: { messages: [userRecord('parent msg')] },
      filePath: '/tmp/new.jsonl',
      lastCompletedUuid: 'fork-tail',
    };
    const titled = {
      ...provisional,
      lastCompletedUuid: 'title-tail',
    };
    loadSession
      .mockResolvedValueOnce(parent)
      .mockResolvedValueOnce(provisional)
      .mockResolvedValueOnce(titled);

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });

    expect(startNewSessionConfig).toHaveBeenCalledWith(
      expect.any(String),
      titled,
    );
  });

  it('waits for the forked session Goal runtime exactly once', async () => {
    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });
    expect(getGoalRuntimeReady).toHaveBeenCalledTimes(1);
  });

  // 【補足】fork したセッションの Goal（目標管理）状態が壊れていたら、core を親に戻し
  // （startNewSession が 2 回: 分岐先へ→親へ）、fork を削除し、UI は切り替えずにエラーを表示すること。
  it('rolls core back when the fork contains malformed Goal state', async () => {
    getGoalRuntimeReady.mockRejectedValueOnce(
      new Error('unsupported Goal lifecycle record'),
    );

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });

    expect(startNewSessionConfig).toHaveBeenCalledTimes(2);
    expect(startNewSessionUI).not.toHaveBeenCalled();
    expect(clearItems).not.toHaveBeenCalled();
    expect(loadHistory).not.toHaveBeenCalled();
    expect(removeSession).toHaveBeenCalledTimes(1);
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(/unsupported Goal lifecycle record/),
      }),
      expect.any(Number),
    );
  });

  // 【補足】以下はタイトル決定ロジックのテスト。分岐先のタイトルは「基本名(番号)」形式で、
  // 既存タイトルと重ならない最小の番号が付く。名前を指定した場合は 'manual'、自動生成は 'auto' として保存される。
  it('records the user-provided name with a numeric suffix', async () => {
    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });
    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      'my-branch(1)',
      'manual',
    );
    expect(setSessionName).toHaveBeenCalledWith('my-branch(1)');
  });

  it('increments the suffix when the default name is already taken', async () => {
    // `findSessionTitlesByPrefix` returns every existing title under the
    // `${name}(` prefix in one shot, so the bump logic picks the
    // first free slot in memory — no per-candidate disk probe.
    //
    // 日本語
    // `findSessionTitlesByPrefix` は `${name}(` で始まる既存タイトルを一度にすべて返すので、
    // 番号を進めるロジックはメモリ上で最初の空き番号を選ぶ。候補ごとにディスクを調べることはしない。
    findSessionTitlesByPrefix.mockResolvedValue(['my-branch(1)']);

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });
    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      'my-branch(2)',
      'manual',
    );
    expect(setSessionName).toHaveBeenCalledWith('my-branch(2)');
  });

  it('does ONE prefix scan even when many numeric slots are taken', async () => {
    // Pin the perf invariant: regardless of collision density, the
    // collision lookup must be a single project-wide scan, not N probes.
    // Reviewer's concern was that 99 sequential probes can stall /branch
    // on dense title spaces.
    //
    // 日本語
    // 性能上の不変条件を固定する: 衝突がどれだけ多くても、衝突の確認はプロジェクト全体を 1 回走査する
    // だけで、N 回の個別確認ではないこと。レビュアーの懸念は、タイトルが密集していると 99 回の
    // 逐次確認で /branch が止まってしまうことだった。
    findSessionTitlesByPrefix.mockResolvedValue([
      'my-branch(1)',
      'my-branch(2)',
      'my-branch(3)',
      'my-branch(4)',
    ]);

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });

    expect(findSessionTitlesByPrefix).toHaveBeenCalledTimes(1);
    expect(findSessionTitlesByPrefix).toHaveBeenCalledWith('my-branch(');
    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      'my-branch(5)',
      'manual',
    );
  });

  it('derives the base title from the first user ChatRecord when no name is given', async () => {
    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch();
    });
    // deriveFirstPrompt collapses whitespace and truncates to 100 chars;
    // "help me fix the login bug" fits, then + "(1)"
    // （deriveFirstPrompt は空白をまとめて 100 文字に切り詰める。"help me fix the login bug" は
    // 収まるので、そこに "(1)" が付く）
    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      'help me fix the login bug(1)',
      'auto',
    );
  });

  // 【補足】名前が無い場合、元セッションにユーザーが付けたタイトルがあればそれを優先する。
  it('prefers the source custom title when no name is given', async () => {
    getCurrentCustomTitle.mockReturnValue('My Project');

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch();
    });

    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      'My Project(1)',
      'auto',
    );
  });

  it.each([
    ['My Project(2)', 'My Project(1)'],
    ['My Project (Branch)', 'My Project(1)'],
    ['My Project (Branch 2)', 'My Project(1)'],
    ['My Project (2)', 'My Project (2)(1)'],
    ['(Branch)', 'help me fix the login bug(1)'],
    ['(Branch 2)', 'help me fix the login bug(1)'],
  ])(
    // 【補足】元タイトルに付いている分岐由来の接尾辞（"(2)"、" (Branch)"、" (Branch 2)"）は取り除いて
    // から番号を付ける（分岐を重ねても "X(1)(1)" のように増殖しないため）。空白付きの " (2)" は
    // ユーザーが付けた名前の一部とみなして残す。接尾辞だけのタイトルは最初のプロンプトにフォールバックする。
    'normalizes the derived source title %s',
    async (sourceTitle, expectedTitle) => {
      getCurrentCustomTitle.mockReturnValue(sourceTitle);

      const { result } = renderHook(() => useBranchCommand(makeOptions()));
      await act(async () => {
        await result.current.handleBranch();
      });

      expect(renameSession).toHaveBeenCalledWith(
        expect.any(String),
        expectedTitle,
        'auto',
      );
    },
  );

  // 【補足】タイトルが無いセッションでは、セッション選択画面（picker）と同じ表示名を基本名に使う。
  // 表示名が空・空白だけなら最初のプロンプトにフォールバックする（次のテスト）。
  it('uses the picker display name for an untitled source session', async () => {
    const pickerDisplayName = `Error: first line\n${'x'.repeat(120)}`;
    getSessionDisplayName.mockResolvedValue(pickerDisplayName);

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch();
    });

    expect(getSessionDisplayName).toHaveBeenCalledWith(
      '12345678-aaaa-bbbb-cccc-dddddddddddd',
    );
    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      `${pickerDisplayName}(1)`,
      'auto',
    );
  });

  it.each(['', '   '])(
    'falls back to the first prompt when the picker display name is blank (%j)',
    async (blankDisplayName) => {
      getSessionDisplayName.mockResolvedValue(blankDisplayName);

      const { result } = renderHook(() => useBranchCommand(makeOptions()));
      await act(async () => {
        await result.current.handleBranch();
      });

      expect(renameSession).toHaveBeenCalledWith(
        expect.any(String),
        'help me fix the login bug(1)',
        'auto',
      );
    },
  );

  // 【補足】明示的に指定した名前の中の "(2026)" は接尾辞として除去せず、そのまま残すこと。
  it('preserves a numeric token in an explicit branch name', async () => {
    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('Roadmap (2026)');
    });

    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      'Roadmap (2026)(1)',
      'manual',
    );
  });

  it('falls back to "Branched conversation(1)" when the transcript has no user records', async () => {
    loadSession.mockResolvedValue({
      conversation: { messages: [] },
      filePath: '/tmp/new.jsonl',
      lastCompletedUuid: null,
    });
    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch();
    });
    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      'Branched conversation(1)',
      'auto',
    );
  });

  // 【補足】role が user でも、cron（定期実行）や notification（通知）など subtype 付きの合成メッセージは
  // ユーザーが打ったプロンプトではないので、タイトルの元にしないこと。
  it('skips synthetic user-role records (cron, notification, etc.) and picks the first real prompt', async () => {
    loadSession.mockResolvedValue({
      conversation: {
        messages: [
          userRecord('scheduled task ran', 'cron'),
          userRecord('agent finished X', 'notification'),
          userRecord('what does this codebase do'),
        ],
      },
      filePath: '/tmp/new.jsonl',
      lastCompletedUuid: null,
    });

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch();
    });
    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      'what does this codebase do(1)',
      'auto',
    );
  });

  // 【補足】成功時に 2 つの INFO メッセージ（分岐したこと／元の会話に戻るための /resume コマンド）を出すこと。
  it('emits the Claude-style success pair naming the branch and the resume hint with the old sessionId', async () => {
    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });

    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: 'Branched conversation "my-branch". You are now in the branch.',
      }),
      expect.any(Number),
    );
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: 'To resume the original: /resume 12345678-aaaa-bbbb-cccc-dddddddddddd',
      }),
      expect.any(Number),
    );
  });

  // 【補足】LLM クライアントの初期化時に、セッション開始の理由として 'branch' を渡すこと
  // （SessionStart フックなどが開始理由を区別できるようにするため）。
  it('initializes LlmClient with SessionStartSource.Branch', async () => {
    const initialize = vi.fn().mockResolvedValue(undefined);
    config.getLlmClient = () => ({ initialize });

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });

    expect(initialize).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenCalledWith('branch');
  });

  it('omits the quoted-title fragment when no name is provided', async () => {
    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch();
    });
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        text: 'Branched conversation. You are now in the branch.',
      }),
      expect.any(Number),
    );
  });

  // 【補足】以下は失敗系。fork 前後のどこで失敗しても、セッションを中途半端に切り替えないことを検証する。
  it('surfaces an error item and does not switch sessions when forkSession throws', async () => {
    forkSession.mockRejectedValue(new Error('disk full'));

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    expect(startNewSessionConfig).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(/Failed to branch conversation.*disk full/),
      }),
      expect.any(Number),
    );
  });

  it('does not create a fork when the source recording cannot flush', async () => {
    flush.mockRejectedValue(new Error('recording failed'));

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    expect(forkSession).not.toHaveBeenCalled();
    expect(renameSession).not.toHaveBeenCalled();
    expect(startNewSessionConfig).not.toHaveBeenCalled();
    expect(startNewSessionUI).not.toHaveBeenCalled();
  });

  it('does not create a fork when source finalization throws', async () => {
    finalize.mockImplementation(() => {
      throw new Error('finalize failed');
    });

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    expect(flush).not.toHaveBeenCalled();
    expect(forkSession).not.toHaveBeenCalled();
    expect(startNewSessionConfig).not.toHaveBeenCalled();
    expect(startNewSessionUI).not.toHaveBeenCalled();
  });

  it('rejects the branch when another session switch holds the swap latch', async () => {
    // Another /resume or /branch holds the single telemetry-swap slot, so
    // beginTelemetrySwap returns false. The hook must surface the error,
    // create no fork, and settle NOTHING: the slot belongs to the in-flight
    // swap — committing or aborting it here would discard that swap's armed
    // undo and reintroduce the #9833 double-count (#9844). The latch also
    // runs BEFORE any outgoing-session work, so nothing is finalized or
    // forked on a rejection.
    //
    // 日本語
    // 別の /resume や /branch がテレメトリ切り替え用の唯一のスロットを確保しているため、
    // beginTelemetrySwap は false を返す。フックはエラーを表示し、fork を作らず、何も確定（settle）
    // してはならない。そのスロットは実行中の切り替えのものであり、ここで commit や abort をすると
    // その切り替えが用意した取り消し処理（undo）を捨ててしまい、#9833 の二重計上が再発する（#9844）。
    // ラッチの確保は送り出し側セッションのどの処理よりも「前」に行うので、拒否された場合は
    // finalize も fork も一切行われない。
    const beginTelemetrySwap = vi.fn().mockReturnValue(false);
    const commitTelemetrySwap = vi.fn();
    const abortTelemetrySwap = vi.fn();
    config.getLlmClient = () => ({
      initialize: vi.fn(),
      beginTelemetrySwap,
      commitTelemetrySwap,
      abortTelemetrySwap,
    });

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    expect(beginTelemetrySwap).toHaveBeenCalledTimes(1);
    expect(finalize).not.toHaveBeenCalled();
    expect(forkSession).not.toHaveBeenCalled();
    expect(removeSession).not.toHaveBeenCalled();
    expect(startNewSessionConfig).not.toHaveBeenCalled();
    expect(startNewSessionUI).not.toHaveBeenCalled();
    expect(commitTelemetrySwap).not.toHaveBeenCalled();
    expect(abortTelemetrySwap).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
  });

  it('settles the swap slot when the branch fails before the core swap', async () => {
    // The latch opened in step 0 means this attempt owns the slot even when
    // the pre-core-swap work (flush / fork / title persistence) fails. The
    // catch must settle that transaction so the next swap is not rejected
    // with "already in progress" (#9844). The default client mock
    // ({ initialize: vi.fn() }) has no commitTelemetrySwap, so the settle
    // there is an optional-chained no-op — observe the release through a
    // stateful slot fake instead.
    //
    // 日本語
    // ステップ 0 で開いたラッチにより、core の切り替え前の処理（flush / fork / タイトル保存）が失敗しても、
    // この試行がスロットを所有している。catch 節はそのトランザクションを確定させなければならず、そうしないと
    // 次の切り替えが "already in progress" で拒否される（#9844）。既定のクライアントモック
    // （{ initialize: vi.fn() }）には commitTelemetrySwap が無いので、そこでの確定はオプショナルチェーン
    // （`?.`）による何もしない呼び出しになる。そこで代わりに状態を持つスロットのフェイクで解放を観察する。
    forkSession.mockRejectedValue(new Error('disk full'));
    const llmClient = makeSwapSlotClient();
    config.getLlmClient = () => llmClient;

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    // The failure surfaced before any core/UI swap...
    // （失敗は core/UI の切り替えより前に表面化し…）
    expect(startNewSessionConfig).not.toHaveBeenCalled();
    expect(startNewSessionUI).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(/Failed to branch conversation.*disk full/),
      }),
      expect.any(Number),
    );
    // ...and the catch settled (committed, never aborted) the transaction
    // this attempt opened.
    // （…catch 節はこの試行が開いたトランザクションを確定させた（commit のみ、abort は無し））
    expect(llmClient.commitTelemetrySwap).toHaveBeenCalledTimes(1);
    expect(llmClient.abortTelemetrySwap).not.toHaveBeenCalled();

    // The released slot admits the next attempt: the retry is NOT rejected
    // with "already in progress" and completes the full swap.
    // （解放されたスロットは次の試行を受け入れる: 再試行は "already in progress" で拒否されず、切り替えを最後まで完了する）
    forkSession.mockResolvedValue({
      filePath: '/tmp/new.jsonl',
      copiedCount: 2,
    });
    await act(async () => {
      await result.current.handleBranch('x');
    });
    expect(llmClient.beginTelemetrySwap).toHaveBeenCalledTimes(2);
    expect(addItem).not.toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
    expect(startNewSessionConfig).toHaveBeenCalledTimes(1);
    expect(startNewSessionUI).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['returns false', () => renameSession.mockResolvedValue(false)],
    [
      'throws',
      () => renameSession.mockRejectedValue(new Error('title write failed')),
    ],
  ])(
    // 【補足】タイトル保存が false を返す／例外を投げる場合は、作った fork を削除し、親セッションのまま
    // 何も切り替えないこと。【補足】`_label` の先頭 `_` は「未使用の引数」を示す慣習。
    'removes the fork and leaves the parent active when title persistence %s',
    async (_label, arrange) => {
      arrange();

      const { result } = renderHook(() => useBranchCommand(makeOptions()));
      await act(async () => {
        await result.current.handleBranch('x');
      });

      expect(removeSession).toHaveBeenCalledTimes(1);
      expect(startNewSessionConfig).not.toHaveBeenCalled();
      expect(startNewSessionUI).not.toHaveBeenCalled();
      expect(setSessionName).not.toHaveBeenCalled();
    },
  );

  it('removes the fork when the final post-title reload fails', async () => {
    const loaded = {
      conversation: { messages: [userRecord('parent msg')] },
      filePath: '/tmp/new.jsonl',
      lastCompletedUuid: 'u2',
    };
    loadSession
      .mockResolvedValueOnce(loaded) // parent rollback snapshot （ロールバック用の親スナップショット）
      .mockResolvedValueOnce(loaded) // provisional fork （fork の仮読み込み）
      .mockResolvedValueOnce(undefined); // final titled fork （タイトル付き fork の最終読み込み。ここで失敗させる）

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    expect(renameSession).toHaveBeenCalledTimes(1);
    expect(removeSession).toHaveBeenCalledTimes(1);
    expect(startNewSessionConfig).not.toHaveBeenCalled();
    expect(startNewSessionUI).not.toHaveBeenCalled();
  });

  it('rolls core back to the parent session when getLlmClient().initialize() rejects after swap', async () => {
    // The reviewer's scenario: config.startNewSession succeeds (core is now
    // on the fork), but then getLlmClient().initialize() rejects. Without
    // rollback, core stays on the fork while UI is still on the parent, so
    // the recorder silently writes subsequent user input into an orphan
    // JSONL. This test pins the rollback invariant — after the failure core
    // must be back on the parent sessionId with the parent's ResumedSessionData.
    //
    // 日本語
    // レビュアーが指摘したシナリオ: config.startNewSession は成功する（core は fork 側に移る）が、
    // その後 getLlmClient().initialize() が reject する。ロールバックが無いと、core は fork 側、UI は
    // 親側のままになり、記録係がその後のユーザー入力を孤立した JSONL に黙って書き込んでしまう。
    // このテストはロールバックの不変条件を固定する: 失敗後、core は親の ResumedSessionData とともに
    // 親のセッション ID に戻っていなければならない。
    const oldSessionId = '12345678-aaaa-bbbb-cccc-dddddddddddd';
    const parentResumed = {
      conversation: { messages: [userRecord('parent msg')] },
      filePath: `/tmp/${oldSessionId}.jsonl`,
      lastCompletedUuid: 'uparent',
    };
    const forkResumed = {
      conversation: { messages: [userRecord('parent msg')] },
      filePath: '/tmp/new.jsonl',
      lastCompletedUuid: 'uparent',
    };
    // The parent is loaded once for rollback. The fork is loaded before and
    // after its title append so the live recorder starts at the true tail.
    // （親はロールバック用に 1 回読み込む。fork はタイトル追記の前後で読み込み、稼働中の記録係が本当の末尾から始まるようにする）
    loadSession.mockImplementation(async (sid: string) =>
      sid === oldSessionId ? parentResumed : forkResumed,
    );

    const llmClient = makeSwapSlotClient();
    llmClient.initialize
      .mockRejectedValueOnce(new Error('init boom')) // fork init fails （fork 側での初期化が失敗）
      .mockResolvedValueOnce(undefined); // rollback re-init succeeds （ロールバック後の再初期化は成功）
    config.getLlmClient = () => llmClient;

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    // Core was swapped to the fork, then rolled back to the parent.
    // （core は一度 fork に切り替わり、その後親に戻された）
    expect(startNewSessionConfig).toHaveBeenNthCalledWith(
      1,
      expect.not.stringMatching(oldSessionId),
      forkResumed,
    );
    expect(startNewSessionConfig).toHaveBeenNthCalledWith(
      2,
      oldSessionId,
      parentResumed,
    );
    // Client was re-initialized after rollback so chat history re-hydrates
    // against the parent session.
    // （ロールバック後にクライアントを再初期化し、チャット履歴を親セッションの内容で復元する）
    expect(llmClient.initialize).toHaveBeenCalledTimes(2);
    // The rollback aborted the transaction this attempt opened — never
    // committed it. The true return is safe to assert here: initialize ran
    // during the open transaction, so the real client armed an undo and
    // also returns true — unlike the open-but-unarmed shape, which the
    // slot fake over-approximates (#9844 review; see
    // mock-swap-slot-client.ts).
    //
    // 日本語
    // ロールバックは、この試行が開いたトランザクションを abort した（commit はしていない）。
    // ここで戻り値 true を検証しても安全: 開いているトランザクションの間に initialize が実行されたので、
    // 本物のクライアントも取り消し処理（undo）を用意しており true を返す。開いているが undo 未準備の形は
    // スロットのフェイクが過大に近似している（true を返してしまう）ので、その場合とは異なる
    // （#9844 のレビュー。mock-swap-slot-client.ts を参照）。
    expect(llmClient.abortTelemetrySwap).toHaveBeenCalledTimes(1);
    expect(llmClient.abortTelemetrySwap).toHaveReturnedWith(true);
    expect(llmClient.commitTelemetrySwap).not.toHaveBeenCalled();
    // UI never switched — no cleared history, no UI sessionId swap.
    // （UI は一度も切り替わっていない。履歴のクリアも UI のセッション ID 変更も無い）
    expect(clearItems).not.toHaveBeenCalled();
    expect(loadHistory).not.toHaveBeenCalled();
    expect(startNewSessionUI).not.toHaveBeenCalled();
    expect(setSessionName).not.toHaveBeenCalled();
    expect(removeSession).toHaveBeenCalledTimes(1);
    expect(backgroundTaskRegistry.reset).not.toHaveBeenCalled();
    // User sees the failure.
    // （ユーザーには失敗が表示される）
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(/Failed to branch conversation.*init boom/),
      }),
      expect.any(Number),
    );
  });

  it('still surfaces the error and leaves core on the parent when rollback re-init also throws', async () => {
    // If the rollback initialize() itself rejects, the swap of sessionId +
    // recorder has still happened — that is the load-bearing invariant —
    // so we just log and surface the original failure without crashing.
    //
    // 日本語
    // ロールバック時の initialize() 自体が reject しても、セッション ID と記録係の切り戻しはすでに
    // 済んでいる（これが肝心な不変条件）。なので、クラッシュさせずにログを出し、元の失敗を表示するだけにする。
    const oldSessionId = '12345678-aaaa-bbbb-cccc-dddddddddddd';
    loadSession.mockResolvedValue({
      conversation: { messages: [userRecord('parent msg')] },
      filePath: '/tmp/new.jsonl',
      lastCompletedUuid: 'u2',
    });
    const debugWarn = vi.fn();
    config.getDebugLogger = () => ({ warn: debugWarn });

    const initialize = vi
      .fn()
      .mockRejectedValueOnce(new Error('init boom'))
      .mockRejectedValueOnce(new Error('rollback boom'));
    config.getLlmClient = () => ({ initialize });

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    // Core was still rolled back to the parent sessionId.
    // （それでも core は親のセッション ID に戻されている）
    expect(startNewSessionConfig).toHaveBeenNthCalledWith(
      2,
      oldSessionId,
      expect.any(Object),
    );
    expect(removeSession).toHaveBeenCalledTimes(1);
    expect(debugWarn).toHaveBeenCalledWith(
      expect.stringContaining('Rollback after failed /branch init failed'),
    );
    // Original failure is what the user sees, not the rollback failure.
    // （ユーザーに見えるのは元の失敗であり、ロールバックの失敗ではない）
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(/Failed to branch conversation.*init boom/),
      }),
      expect.any(Number),
    );
  });

  it('does not roll core back to parent when a post-UI-swap step throws', async () => {
    // The reviewer's reverse split-brain: once the UI commits to the branch,
    // any subsequent failure (hook fire, remount,
    // announcement render) must NOT trigger the catch block's core rollback.
    // If it did, the user would see the branch UI but every new prompt
    // would be recorded into the parent's JSONL.
    //
    // Pin the invariant by making remount() — which runs after the UI swap —
    // throw, then assert: only ONE config.startNewSession call (to the
    // branch), no second call resetting it back to the parent.
    //
    // 日本語
    // レビュアーが指摘した逆方向の不整合（split-brain）: UI がいったん分岐先に確定したら、その後の失敗
    // （フックの発火、再マウント、案内メッセージの描画）で catch 節が core をロールバックしてはならない。
    // ロールバックすると、ユーザーには分岐先の UI が見えているのに、新しいプロンプトはすべて親の JSONL に
    // 記録されてしまう。
    //
    // UI 切り替え後に実行される remount() で例外を投げさせ、config.startNewSession の呼び出しが
    // 分岐先への 1 回だけで、親に戻す 2 回目が無いことを検証してこの不変条件を固定する。
    const oldSessionId = '12345678-aaaa-bbbb-cccc-dddddddddddd';
    remount.mockImplementation(() => {
      throw new Error('remount boom');
    });

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    // UI did swap.
    // （UI は切り替わった）
    expect(startNewSessionUI).toHaveBeenCalledTimes(1);
    expect(clearItems).toHaveBeenCalled();
    expect(loadHistory).toHaveBeenCalled();
    // Core did NOT roll back to the parent — only the initial swap to
    // the branch. A second call with `oldSessionId` would mean the catch
    // block reverted core while UI stayed on the branch.
    // （core は親に戻っていない。分岐先への最初の切り替えだけ。`oldSessionId` での 2 回目の呼び出しがあれば、
    // UI は分岐先のまま catch 節が core を戻したことになる）
    expect(startNewSessionConfig).toHaveBeenCalledTimes(1);
    expect(startNewSessionConfig).not.toHaveBeenCalledWith(
      oldSessionId,
      expect.anything(),
    );
    // The user still sees the failure surfaced as an error item.
    // （それでもユーザーには失敗がエラーとして表示される）
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(
          /Failed to branch conversation.*remount boom/,
        ),
      }),
      expect.any(Number),
    );
  });

  it('does not clear or swap the UI when core startNewSession throws post-fork', async () => {
    // Guards the "swap core first" invariant: if core swap fails after the
    // disk fork succeeds, the UI must stay on the parent — no cleared
    // history, no new UI sessionId — so the user is not stranded.
    // （「core を先に切り替える」不変条件を守る: ディスク上の fork が成功した後に core の切り替えが失敗したら、
    // UI は親のまま（履歴クリアなし、UI のセッション ID 変更なし）にし、ユーザーが行き場を失わないようにする）
    startNewSessionConfig.mockImplementation(() => {
      throw new Error('core boom');
    });

    const { result } = renderHook(() => useBranchCommand(makeOptions()));
    await act(async () => {
      await result.current.handleBranch('x');
    });

    expect(forkSession).toHaveBeenCalledTimes(1);
    expect(removeSession).toHaveBeenCalledTimes(1);
    expect(clearItems).not.toHaveBeenCalled();
    expect(loadHistory).not.toHaveBeenCalled();
    expect(startNewSessionUI).not.toHaveBeenCalled();
    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringMatching(/Failed to branch conversation.*core boom/),
      }),
      expect.any(Number),
    );
  });

  it('applies collapse policy when collapseOnResume is true', async () => {
    const settingsWithCollapse = {
      merged: { ui: { history: { collapseOnResume: true } } },
    } as unknown as LoadedSettings;

    const { result } = renderHook(() =>
      useBranchCommand({
        ...makeOptions(),
        settings: settingsWithCollapse,
      }),
    );
    await act(async () => {
      await result.current.handleBranch('my-branch');
    });

    // loadHistory should have been called with items that include
    // suppressOnRestore and a collapse-summary item.
    // （loadHistory には、suppressOnRestore 付きの項目と collapse-summary（折りたたみ要約）項目を
    // 含む一覧が渡されているはず。collapseOnResume 設定が有効なときに古い履歴を折りたたむ機能）
    expect(loadHistory).toHaveBeenCalledTimes(1);
    const loadedItems = loadHistory.mock.calls[0][0];
    expect(loadedItems).toEqual(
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
});

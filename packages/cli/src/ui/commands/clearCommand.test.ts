/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import { clearCommand } from './clearCommand.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { SessionEndReason } from '@qwen-code/qwen-code-core';
// 【補足】このファイルの役割: `/clear`（別名 /reset, /new）スラッシュコマンド（clearCommand.ts）のテスト。
// /clear は画面と会話履歴を消すだけでなく、新しいセッション ID を発行してセッションを切り替える。
// 検証する主な点:
//   - 実行順序: 旧セッションのバックグラウンド作業を中断・リセット → 新セッション開始 → UI クリア → チャット再作成
//   - SessionEnd フックは await せずに発火（fire-and-forget）し、フックの失敗でも処理を続ける
//   - 使用量（トークン等）の記録は「この実行で実際に活動があった場合」だけ保存する
//   - 非対話モードではコンテキストを消した旨のメッセージを返す
//   - 実行中のバックグラウンドタスク / モニター / シェルがあれば拒否する
//   - ACP（複数セッションが同一プロセスに共存）では、自分のセッションのテレメトリだけをリセットする

// 【補足】テレメトリ（UI 用の利用統計サービス）と使用量保存関数のモック。vi.mock のファクトリから
// 参照するため vi.hoisted() で先に作る。各メソッドの呼び出し有無・順序を検証に使う。
const { telemetryMock, persistSessionUsageMock } = vi.hoisted(() => ({
  telemetryMock: {
    reset: vi.fn(),
    resetSession: vi.fn(),
    removeSession: vi.fn(),
    resetLiveMetrics: vi.fn(),
    getMetrics: vi.fn(() => ({ models: {} })),
    getLiveMetrics: vi.fn(() => ({ models: {} })),
    getLiveMetricsForSession: vi.fn(() => undefined),
    getSessionStartTime: vi.fn(() => new Date()),
    getRunStartTime: vi.fn(() => new Date()),
    getRunStartTimeForSession: vi.fn(() => undefined),
  },
  persistSessionUsageMock: vi.fn(),
}));

// 【補足】同じ関数がサブパス（.../telemetry/uiTelemetry.js など）とパッケージのルートの両方から
// import される可能性があるため、両方の経路で同じモックに差し替えている。
vi.mock('@qwen-code/qwen-code-core/telemetry/uiTelemetry.js', () => ({
  uiTelemetryService: telemetryMock,
}));
vi.mock(
  '@qwen-code/qwen-code-core/services/usageHistoryService.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/usageHistoryService.js')
    >()),
    persistSessionUsage: persistSessionUsageMock,
  }),
);
vi.mock('@qwen-code/qwen-code-core', async () => {
  const actual = await vi.importActual('@qwen-code/qwen-code-core');
  return {
    ...actual,
    uiTelemetryService: telemetryMock,
    persistSessionUsage: persistSessionUsageMock,
  };
});

// 【補足】型だけの import（`import type`）はコンパイル後に消えるので、vi.mock より後に書いても問題ない。
import type { LlmClient, SessionMetrics } from '@qwen-code/qwen-code-core';

describe('clearCommand', () => {
  // 【補足】各サービスのメソッドのモック。中断（abort）とリセット（reset）を別々に持つのは、
  // 「中断 → リセット → 新セッション開始」の呼び出し順を invocationCallOrder で検証するため。
  let mockContext: CommandContext;
  let mockResetChat: ReturnType<typeof vi.fn>;
  let mockStartNewSession: ReturnType<typeof vi.fn>;
  let mockFireSessionEndEvent: ReturnType<typeof vi.fn>;
  let mockFireSessionStartEvent: ReturnType<typeof vi.fn>;
  let mockGetHookSystem: ReturnType<typeof vi.fn>;
  let mockAbortBackgroundTasks: ReturnType<typeof vi.fn>;
  let mockAbortMonitors: ReturnType<typeof vi.fn>;
  let mockAbortBackgroundShells: ReturnType<typeof vi.fn>;
  let mockResetBackgroundTasks: ReturnType<typeof vi.fn>;
  let mockResetMonitors: ReturnType<typeof vi.fn>;
  let mockResetBackgroundShells: ReturnType<typeof vi.fn>;

  // 【補足】各テストの前に、バックグラウンドタスク / シェル / モニター / ワークフロー実行のレジストリ
  // （いずれも実行中のものはない状態）、フックシステム、LLM クライアントを持つ Config を組み立てる。
  beforeEach(() => {
    mockResetChat = vi.fn().mockResolvedValue(undefined);
    mockStartNewSession = vi.fn().mockReturnValue('new-session-id');
    mockFireSessionEndEvent = vi.fn().mockResolvedValue(undefined);
    mockFireSessionStartEvent = vi.fn().mockResolvedValue(undefined);
    mockGetHookSystem = vi.fn().mockReturnValue({
      fireSessionEndEvent: mockFireSessionEndEvent,
      fireSessionStartEvent: mockFireSessionStartEvent,
    });
    mockAbortBackgroundTasks = vi.fn();
    mockAbortMonitors = vi.fn();
    mockAbortBackgroundShells = vi.fn();
    mockResetBackgroundTasks = vi.fn();
    mockResetMonitors = vi.fn();
    mockResetBackgroundShells = vi.fn();
    vi.clearAllMocks();

    mockContext = createMockCommandContext({
      services: {
        config: {
          getLlmClient: () =>
            ({
              resetChat: mockResetChat,
            }) as unknown as LlmClient,
          getBackgroundTaskRegistry: vi.fn().mockReturnValue({
            hasRunningTasks: vi.fn().mockReturnValue(false),
            reset: mockResetBackgroundTasks,
            abortAll: mockAbortBackgroundTasks,
          }),
          getBackgroundShellRegistry: vi.fn().mockReturnValue({
            getAll: vi.fn().mockReturnValue([]),
            hasRunningEntries: vi.fn().mockReturnValue(false),
            reset: mockResetBackgroundShells,
            abortAll: mockAbortBackgroundShells,
          }),
          startNewSession: mockStartNewSession,
          getHookSystem: mockGetHookSystem,
          getDebugLogger: () => ({
            warn: vi.fn(),
          }),
          getModel: () => 'test-model',
          getToolRegistry: () => undefined,
          getApprovalMode: () => 'default',
          getSessionId: () => 'test-session-id',
          getProjectRoot: () => '/test/project',
          getMonitorRegistry: () => ({
            getRunning: vi.fn().mockReturnValue([]),
            abortAll: mockAbortMonitors,
            reset: mockResetMonitors,
          }),
          getWorkflowRunRegistry: () => ({
            hasRunningEntries: vi.fn().mockReturnValue(false),
            list: vi.fn().mockReturnValue([]),
            listStartingRunIds: vi.fn().mockReturnValue([]),
            reset: vi.fn(),
            abortAll: vi.fn(),
          }),
        },
      },
      session: {
        startNewSession: vi.fn(),
      },
    });
  });

  // 【補足】基本動作: デバッグメッセージを出し、新セッションを開始し（ID を UI 側のセッション状態にも渡す）、
  // チャットをリセットし、画面をクリアすること。
  it('should set debug message, start a new session, reset chat, and clear UI when config is available', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    await clearCommand.action(mockContext, '');

    expect(mockContext.ui.setDebugMessage).toHaveBeenCalledWith(
      'Starting a new session, resetting chat, and clearing terminal.',
    );
    expect(mockContext.ui.setDebugMessage).toHaveBeenCalledTimes(1);

    expect(mockStartNewSession).toHaveBeenCalledTimes(1);
    expect(mockContext.session.startNewSession).toHaveBeenCalledWith(
      'new-session-id',
    );
    expect(mockResetChat).toHaveBeenCalledTimes(1);
    expect(mockContext.ui.clear).toHaveBeenCalledTimes(1);

    // Check that all expected operations were called
    // 期待するすべての操作が呼ばれたことを確認する。
    expect(mockContext.ui.setDebugMessage).toHaveBeenCalled();
    expect(mockStartNewSession).toHaveBeenCalled();
    expect(mockContext.session.startNewSession).toHaveBeenCalled();
    expect(mockResetChat).toHaveBeenCalled();
    expect(mockContext.ui.clear).toHaveBeenCalled();
  });

  // 【補足】クリア前に SessionEnd フック（理由: Clear）を発火すること。SessionStart は /clear からは発火しない。
  it('should fire SessionEnd event before clearing', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    await clearCommand.action(mockContext, '');

    expect(mockGetHookSystem).toHaveBeenCalled();
    expect(mockFireSessionEndEvent).toHaveBeenCalledWith(
      SessionEndReason.Clear,
    );
    expect(mockFireSessionStartEvent).not.toHaveBeenCalled();
  });

  // 【補足】ACP モードでは、await で制御を手放す前に（同期的に）新セッションを開始して通知していること。
  // action を呼んだ直後（await 前）に検証しているのがポイント。
  it('notifies ACP of the new session before yielding after rotation', async () => {
    mockContext.executionMode = 'acp';
    const action = clearCommand.action!(mockContext, '');
    try {
      expect(mockStartNewSession).toHaveBeenCalledOnce();
      expect(mockContext.session.startNewSession).toHaveBeenCalledWith(
        'new-session-id',
      );
    } finally {
      await action;
    }
  });

  // 【補足】旧セッションのバックグラウンド作業（タスク・モニター・シェル）は、通知なしで中断し、
  // その後リセットし、すべて新セッション開始より前に行うこと。（【推測】中断前に新セッションを始めると、
  // 旧セッションの作業が新セッションに結果を送り込んでしまう恐れがあるため。）
  it('aborts old background work before starting a new session', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    await clearCommand.action(mockContext, '');

    expect(mockAbortBackgroundTasks).toHaveBeenCalledWith({ notify: false });
    expect(mockAbortMonitors).toHaveBeenCalledWith({ notify: false });
    expect(mockAbortBackgroundShells).toHaveBeenCalledTimes(1);
    expect(mockAbortBackgroundTasks.mock.invocationCallOrder[0]).toBeLessThan(
      mockStartNewSession.mock.invocationCallOrder[0],
    );
    expect(mockAbortMonitors.mock.invocationCallOrder[0]).toBeLessThan(
      mockStartNewSession.mock.invocationCallOrder[0],
    );
    expect(mockAbortBackgroundShells.mock.invocationCallOrder[0]).toBeLessThan(
      mockResetBackgroundShells.mock.invocationCallOrder[0],
    );
    expect(mockAbortBackgroundTasks.mock.invocationCallOrder[0]).toBeLessThan(
      mockResetBackgroundTasks.mock.invocationCallOrder[0],
    );
    expect(mockAbortMonitors.mock.invocationCallOrder[0]).toBeLessThan(
      mockResetMonitors.mock.invocationCallOrder[0],
    );
    expect(mockResetBackgroundShells.mock.invocationCallOrder[0]).toBeLessThan(
      mockStartNewSession.mock.invocationCallOrder[0],
    );
    expect(mockResetBackgroundTasks.mock.invocationCallOrder[0]).toBeLessThan(
      mockStartNewSession.mock.invocationCallOrder[0],
    );
    expect(mockResetMonitors.mock.invocationCallOrder[0]).toBeLessThan(
      mockStartNewSession.mock.invocationCallOrder[0],
    );
  });

  // 【補足】この実行でリクエストがあれば、使用量を保存すること。保存する値は表示用の累計（getMetrics）
  // ではなく、この実行分の値（getLiveMetrics）であることも確認している。
  it('should persist usage when session has activity before clearing', async () => {
    const core = await import('@qwen-code/qwen-code-core');
    const liveMetrics = {
      models: { 'test-model': { api: { totalRequests: 5 } } },
    };
    (
      core.uiTelemetryService.getLiveMetrics as ReturnType<typeof vi.fn>
    ).mockReturnValue(liveMetrics);
    (
      core.uiTelemetryService.getMetrics as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      models: { 'test-model': { api: { totalRequests: 400 } } },
    });

    await clearCommand.action!(mockContext, '');

    expect(core.persistSessionUsage).toHaveBeenCalledTimes(1);
    expect(core.persistSessionUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'test-session-id',
        metrics: liveMetrics,
      }),
    );
  });

  // 【補足】途中でセッションが切り替わっていても、保存する開始時刻はセッション開始時刻ではなく
  // 現在の実行の開始時刻（runStart）であること。偽のタイマー（vi.useFakeTimers）で現在時刻を固定し、
  // 経過時間がちょうど 2 分（120_000 ミリ秒、`_` は数値の桁区切り）になることを確認する。
  it('persists the current run clock after a session switch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-01T00:12:00Z'));
    const core = await import('@qwen-code/qwen-code-core');
    const runStart = new Date('2026-07-01T00:10:00Z');
    mockContext.session.stats.sessionStartTime = new Date(
      '2026-07-01T00:00:00Z',
    );
    vi.mocked(core.uiTelemetryService.getLiveMetrics).mockReturnValue({
      models: { 'test-model': { api: { totalRequests: 1 } } },
    } as unknown as SessionMetrics);
    vi.mocked(core.uiTelemetryService.getRunStartTime).mockReturnValue(
      runStart,
    );

    try {
      await clearCommand.action!(mockContext, '');
      const params = vi.mocked(core.persistSessionUsage).mock.calls[0]?.[0];
      expect(params?.startTime).toEqual(runStart);
      expect(
        params
          ? params.endTime.getTime() - params.startTime.getTime()
          : undefined,
      ).toBe(120_000);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】モデル呼び出しが無くてもスキルの使用があれば、活動ありとして保存すること。
  it('should persist a skills-only run before clearing', async () => {
    const core = await import('@qwen-code/qwen-code-core');
    (
      core.uiTelemetryService.getLiveMetrics as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      models: {},
      skills: { totalCalls: 1 },
    });

    await clearCommand.action!(mockContext, '');

    expect(core.persistSessionUsage).toHaveBeenCalledTimes(1);
  });

  // 【補足】活動が無ければ保存しない（空の記録を残さない）。
  it('should not persist usage when session has no activity', async () => {
    const core = await import('@qwen-code/qwen-code-core');
    (
      core.uiTelemetryService.getLiveMetrics as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      models: {},
    });

    await clearCommand.action!(mockContext, '');

    expect(core.persistSessionUsage).not.toHaveBeenCalled();
  });

  it('persists this run only, ignoring history a resume replayed', async () => {
    const core = await import('@qwen-code/qwen-code-core');
    // A resumed conversation shows its whole history in the display aggregate,
    // 再開（resume）した会話では、表示用の集計には過去の履歴すべてが含まれるが、
    // この実行自体はまだ 1 件もリクエストしていない。
    // but this run made no request of its own.
    (
      core.uiTelemetryService.getMetrics as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      models: { 'test-model': { api: { totalRequests: 400 } } },
    });
    (
      core.uiTelemetryService.getLiveMetrics as ReturnType<typeof vi.fn>
    ).mockReturnValue({ models: {} });

    await clearCommand.action!(mockContext, '');

    expect(core.persistSessionUsage).not.toHaveBeenCalled();
  });

  // 【補足】フックが失敗（reject）しても /clear の処理は最後まで完了すること。
  it('should handle hook errors gracefully and continue execution', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    mockFireSessionEndEvent.mockRejectedValue(
      new Error('SessionEnd hook failed'),
    );
    mockFireSessionStartEvent.mockRejectedValue(
      new Error('SessionStart hook failed'),
    );

    await clearCommand.action(mockContext, '');

    // Should still complete the clear operation despite hook errors
    // フックのエラーがあっても、クリア処理は完了しているはず。
    expect(mockStartNewSession).toHaveBeenCalledTimes(1);
    expect(mockResetChat).toHaveBeenCalledTimes(1);
    expect(mockContext.ui.clear).toHaveBeenCalledTimes(1);
  });

  // 【補足】体感速度のため、時間のかかり得る resetChat より先に画面をクリアすること。
  it('should clear UI before resetChat for immediate responsiveness', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    const callOrder: string[] = [];
    (mockContext.ui.clear as ReturnType<typeof vi.fn>).mockImplementation(
      () => {
        callOrder.push('ui.clear');
      },
    );
    mockResetChat.mockImplementation(async () => {
      callOrder.push('resetChat');
    });

    await clearCommand.action(mockContext, '');

    // ui.clear should be called before resetChat for immediate UI feedback
    // 即座に画面へ反映するため、ui.clear は resetChat より前に呼ばれるべき。
    const clearIndex = callOrder.indexOf('ui.clear');
    const resetIndex = callOrder.indexOf('resetChat');
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(resetIndex).toBeGreaterThanOrEqual(0);
    expect(clearIndex).toBeLessThan(resetIndex);
  });

  // 【補足】フックは await しない（fire-and-forget）。5 秒かかるフックを用意しても、/clear は待たずに完了すること。
  it('should not await hook events (fire-and-forget)', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    // Make hooks take a long time - they should not block
    // フックの処理に長い時間をかけさせる。それでも処理をブロックしてはならない。
    let sessionEndResolved = false;
    let sessionStartResolved = false;
    mockFireSessionEndEvent.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            sessionEndResolved = true;
            resolve(undefined);
          }, 5000);
        }),
    );
    mockFireSessionStartEvent.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            sessionStartResolved = true;
            resolve(undefined);
          }, 5000);
        }),
    );

    await clearCommand.action(mockContext, '');

    // The action should complete immediately without waiting for hooks
    // アクションはフックを待たずにすぐ完了するはず。
    expect(mockContext.ui.clear).toHaveBeenCalledTimes(1);
    expect(mockResetChat).toHaveBeenCalledTimes(1);
    // SessionEnd hook should have been called but not necessarily resolved
    // SessionEnd フックは呼ばれているはずだが、完了している必要はない。
    expect(mockFireSessionEndEvent).toHaveBeenCalled();
    expect(mockFireSessionStartEvent).not.toHaveBeenCalled();
    // SessionEnd hook should NOT have resolved yet since it has a 5s timeout
    // SessionEnd フックには 5 秒のタイマーがあるので、まだ完了していないはず。
    expect(sessionEndResolved).toBe(false);
    expect(sessionStartResolved).toBe(false);
  });

  // 【補足】Config が無い場合はチャットのリセットはせず、画面のクリアだけ行う。
  it('should not attempt to reset chat if config service is not available', async () => {
    if (!clearCommand.action) {
      throw new Error('clearCommand must have an action.');
    }

    const nullConfigContext = createMockCommandContext({
      services: {
        config: null,
      },
      session: {
        startNewSession: vi.fn(),
      },
    });

    await clearCommand.action(nullConfigContext, '');

    expect(nullConfigContext.ui.setDebugMessage).toHaveBeenCalledWith(
      'Starting a new session and clearing.',
    );
    expect(mockResetChat).not.toHaveBeenCalled();
    expect(nullConfigContext.ui.clear).toHaveBeenCalledTimes(1);
  });

  // 【補足】非対話モード（-p 実行など）の検証。画面をクリアする代わりに、コンテキストを消した旨の
  // メッセージを返す。チャットのリセットと SessionEnd フックは対話モードと同様に行う。
  describe('non-interactive mode', () => {
    let nonInteractiveContext: ReturnType<typeof createMockCommandContext>;

    beforeEach(() => {
      nonInteractiveContext = createMockCommandContext({
        executionMode: 'non_interactive',
        services: {
          config: {
            getHookSystem: mockGetHookSystem,
            getBackgroundTaskRegistry: vi.fn().mockReturnValue({
              hasRunningTasks: vi.fn().mockReturnValue(false),
              reset: mockResetBackgroundTasks,
              abortAll: mockAbortBackgroundTasks,
            }),
            getBackgroundShellRegistry: vi.fn().mockReturnValue({
              getAll: vi.fn().mockReturnValue([]),
              hasRunningEntries: vi.fn().mockReturnValue(false),
              reset: mockResetBackgroundShells,
              abortAll: mockAbortBackgroundShells,
            }),
            startNewSession: mockStartNewSession,
            getSessionId: () => 'test-session-id',
            getProjectRoot: () => '/test/project',
            getLlmClient: vi.fn().mockReturnValue({
              resetChat: mockResetChat,
            } as unknown as LlmClient),
            getModel: vi.fn().mockReturnValue('test-model'),
            getApprovalMode: vi.fn().mockReturnValue('default'),
            getToolRegistry: vi.fn().mockReturnValue({
              getAllTools: vi.fn().mockReturnValue([]),
            }),
            getMonitorRegistry: () => ({
              getRunning: vi.fn().mockReturnValue([]),
              abortAll: mockAbortMonitors,
              reset: mockResetMonitors,
            }),
            getWorkflowRunRegistry: () => ({
              hasRunningEntries: vi.fn().mockReturnValue(false),
              list: vi.fn().mockReturnValue([]),
              listStartingRunIds: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
              abortAll: vi.fn(),
            }),
          },
        },
        session: {
          startNewSession: vi.fn(),
        },
      });
    });

    it('should return context boundary message in non-interactive mode', async () => {
      if (!clearCommand.action)
        throw new Error('clearCommand must have an action.');

      const result = await clearCommand.action(nonInteractiveContext, '');

      expect(result).toEqual({
        type: 'message',
        messageType: 'info',
        content: 'Context cleared. Previous messages are no longer in context.',
      });
    });

    it('should still call resetChat in non-interactive mode', async () => {
      if (!clearCommand.action)
        throw new Error('clearCommand must have an action.');

      await clearCommand.action(nonInteractiveContext, '');

      expect(mockResetChat).toHaveBeenCalledTimes(1);
    });

    it('should still fire SessionEnd in non-interactive mode', async () => {
      if (!clearCommand.action)
        throw new Error('clearCommand must have an action.');

      await clearCommand.action(nonInteractiveContext, '');

      expect(mockFireSessionEndEvent).toHaveBeenCalledWith(
        SessionEndReason.Clear,
      );
      expect(mockFireSessionStartEvent).not.toHaveBeenCalled();
    });

    // 【補足】実行中のバックグラウンドエージェントがある場合は、新セッションを開始せずにエラーを返す。
    // エラーには対象の ID・説明と、/tasks で確認するよう促す文言が含まれること。
    it('blocks session clearing while background work is still running', async () => {
      if (!clearCommand.action)
        throw new Error('clearCommand must have an action.');

      const blockedContext = createMockCommandContext({
        executionMode: 'non_interactive',
        services: {
          config: {
            getBackgroundTaskRegistry: vi.fn().mockReturnValue({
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
            getBackgroundShellRegistry: vi.fn().mockReturnValue({
              getAll: vi.fn().mockReturnValue([]),
              hasRunningEntries: vi.fn().mockReturnValue(false),
              reset: vi.fn(),
            }),
            getMonitorRegistry: vi.fn().mockReturnValue({
              getRunning: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
            }),
            getWorkflowRunRegistry: vi.fn().mockReturnValue({
              hasRunningEntries: vi.fn().mockReturnValue(false),
              list: vi.fn().mockReturnValue([]),
              listStartingRunIds: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
              abortAll: vi.fn(),
            }),
            getHookSystem: mockGetHookSystem,
            startNewSession: mockStartNewSession,
            getLlmClient: vi.fn().mockReturnValue({
              resetChat: mockResetChat,
            } as unknown as LlmClient),
            getModel: vi.fn().mockReturnValue('test-model'),
            getApprovalMode: vi.fn().mockReturnValue('default'),
            getToolRegistry: vi.fn().mockReturnValue({
              getAllTools: vi.fn().mockReturnValue([]),
            }),
            getDebugLogger: vi.fn().mockReturnValue({ warn: vi.fn() }),
          },
        },
        session: {
          startNewSession: vi.fn(),
        },
      });

      const result = await clearCommand.action(blockedContext, '');

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
      });
      const content = (result as { content: string }).content;
      expect(content).toContain(
        "Stop the current session's running background tasks before starting a new session.",
      );
      expect(content).toContain('[bg_ab12cd34]');
      expect(content).toContain('long-running research');
      expect(content).toContain('Use /tasks to inspect them, then retry.');
      expect(mockStartNewSession).not.toHaveBeenCalled();
      expect(mockResetChat).not.toHaveBeenCalled();
    });

    // 【補足】対話モードでも同様にエラーメッセージを返すこと（#5949 の修正の回帰テスト）。
    it('returns a visible error when blocked in interactive mode (#5949)', async () => {
      // Interactive mode used to bail with only a transient debug line,
      // so a blocked /new looked like the command silently did nothing.
      // 以前の対話モードでは一時的なデバッグ行を出すだけで終了していたため、
      // 拒否された /new はコマンドが黙って何もしなかったように見えていた。
      if (!clearCommand.action)
        throw new Error('clearCommand must have an action.');

      const blockedContext = createMockCommandContext({
        executionMode: 'interactive',
        services: {
          config: {
            getBackgroundTaskRegistry: vi.fn().mockReturnValue({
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
            getBackgroundShellRegistry: vi.fn().mockReturnValue({
              getAll: vi.fn().mockReturnValue([]),
              hasRunningEntries: vi.fn().mockReturnValue(false),
              reset: vi.fn(),
            }),
            getMonitorRegistry: vi.fn().mockReturnValue({
              getRunning: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
            }),
            getWorkflowRunRegistry: vi.fn().mockReturnValue({
              hasRunningEntries: vi.fn().mockReturnValue(false),
              list: vi.fn().mockReturnValue([]),
              listStartingRunIds: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
              abortAll: vi.fn(),
            }),
            getHookSystem: mockGetHookSystem,
            startNewSession: mockStartNewSession,
            getLlmClient: vi.fn().mockReturnValue({
              resetChat: mockResetChat,
            } as unknown as LlmClient),
            getModel: vi.fn().mockReturnValue('test-model'),
            getApprovalMode: vi.fn().mockReturnValue('default'),
            getToolRegistry: vi.fn().mockReturnValue({
              getAllTools: vi.fn().mockReturnValue([]),
            }),
            getDebugLogger: vi.fn().mockReturnValue({ warn: vi.fn() }),
          },
        },
        session: {
          startNewSession: vi.fn(),
        },
      });

      const result = await clearCommand.action(blockedContext, '');

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
      });
      const content = (result as { content: string }).content;
      expect(content).toContain(
        "Stop the current session's running background tasks before starting a new session.",
      );
      expect(content).toContain('[bg_ab12cd34]');
      expect(content).toContain('Use /tasks to inspect them, then retry.');
      expect(mockStartNewSession).not.toHaveBeenCalled();
      expect(mockResetChat).not.toHaveBeenCalled();
    });

    // 【補足】実行中のモニター（ログ監視など）がある場合も同様に拒否する。
    it('blocks session clearing while a monitor is still running', async () => {
      if (!clearCommand.action)
        throw new Error('clearCommand must have an action.');

      const blockedContext = createMockCommandContext({
        executionMode: 'non_interactive',
        services: {
          config: {
            getBackgroundTaskRegistry: vi.fn().mockReturnValue({
              hasRunningTasks: vi.fn().mockReturnValue(false),
              getAll: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
            }),
            getBackgroundShellRegistry: vi.fn().mockReturnValue({
              getAll: vi.fn().mockReturnValue([]),
              hasRunningEntries: vi.fn().mockReturnValue(false),
              reset: vi.fn(),
            }),
            getMonitorRegistry: vi.fn().mockReturnValue({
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
            getWorkflowRunRegistry: vi.fn().mockReturnValue({
              hasRunningEntries: vi.fn().mockReturnValue(false),
              list: vi.fn().mockReturnValue([]),
              listStartingRunIds: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
              abortAll: vi.fn(),
            }),
            getHookSystem: mockGetHookSystem,
            startNewSession: mockStartNewSession,
            getLlmClient: vi.fn().mockReturnValue({
              resetChat: mockResetChat,
            } as unknown as LlmClient),
            getModel: vi.fn().mockReturnValue('test-model'),
            getApprovalMode: vi.fn().mockReturnValue('default'),
            getToolRegistry: vi.fn().mockReturnValue({
              getAllTools: vi.fn().mockReturnValue([]),
            }),
            getDebugLogger: vi.fn().mockReturnValue({ warn: vi.fn() }),
          },
        },
        session: {
          startNewSession: vi.fn(),
        },
      });

      const result = await clearCommand.action(blockedContext, '');

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
      });
      const content = (result as { content: string }).content;
      expect(content).toContain(
        "Stop the current session's running background tasks before starting a new session.",
      );
      expect(content).toContain('[mon_123]');
      expect(content).toContain('tail -f /var/log/app.log');
      expect(content).toContain('Use /tasks to inspect them, then retry.');
      expect(mockStartNewSession).not.toHaveBeenCalled();
      expect(mockResetChat).not.toHaveBeenCalled();
    });

    // 【補足】実行中のバックグラウンドシェル（npm run dev など）がある場合も同様に拒否する。
    it('blocks session clearing while a background shell is still running', async () => {
      if (!clearCommand.action)
        throw new Error('clearCommand must have an action.');

      const blockedContext = createMockCommandContext({
        executionMode: 'non_interactive',
        services: {
          config: {
            getBackgroundTaskRegistry: vi.fn().mockReturnValue({
              hasRunningTasks: vi.fn().mockReturnValue(false),
              getAll: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
            }),
            getBackgroundShellRegistry: vi.fn().mockReturnValue({
              getAll: vi.fn().mockReturnValue([
                {
                  shellId: 'shell_123',
                  status: 'running',
                  command: 'npm run dev',
                  startTime: Date.now(),
                },
              ]),
              hasRunningEntries: vi.fn().mockReturnValue(true),
              reset: vi.fn(),
            }),
            getMonitorRegistry: vi.fn().mockReturnValue({
              getRunning: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
            }),
            getWorkflowRunRegistry: vi.fn().mockReturnValue({
              hasRunningEntries: vi.fn().mockReturnValue(false),
              list: vi.fn().mockReturnValue([]),
              listStartingRunIds: vi.fn().mockReturnValue([]),
              reset: vi.fn(),
              abortAll: vi.fn(),
            }),
            getHookSystem: mockGetHookSystem,
            startNewSession: mockStartNewSession,
            getLlmClient: vi.fn().mockReturnValue({
              resetChat: mockResetChat,
            } as unknown as LlmClient),
            getModel: vi.fn().mockReturnValue('test-model'),
            getApprovalMode: vi.fn().mockReturnValue('default'),
            getToolRegistry: vi.fn().mockReturnValue({
              getAllTools: vi.fn().mockReturnValue([]),
            }),
            getDebugLogger: vi.fn().mockReturnValue({ warn: vi.fn() }),
          },
        },
        session: {
          startNewSession: vi.fn(),
        },
      });

      const result = await clearCommand.action(blockedContext, '');

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
      });
      const content = (result as { content: string }).content;
      expect(content).toContain(
        "Stop the current session's running background tasks before starting a new session.",
      );
      expect(content).toContain('[shell_123]');
      expect(content).toContain('npm run dev');
      expect(content).toContain('Use /tasks to inspect them, then retry.');
      expect(mockStartNewSession).not.toHaveBeenCalled();
      expect(mockResetChat).not.toHaveBeenCalled();
    });
  });

  // 【補足】ACP モードでは 1 つのプロセスに複数のセッションが共存し得る。そのため /clear は
  // プロセス全体のテレメトリをリセット（reset / resetLiveMetrics）してはならず、
  // 1. クリアするセッション（acp-session-a）の使用量を保存し
  // 2. そのセッションのテレメトリをリセットしてから削除し
  // 3. 新セッションのテレメトリを初期化する
  // という、自分のセッションだけに閉じた処理になることを呼び出し順も含めて確認する。
  describe('acp multi-session isolation', () => {
    it('persists and resets only the clearing session without calling process-wide reset', async () => {
      const acpLiveMetrics = {
        models: {
          'qwen-max': {
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 20 },
            tokens: {
              prompt: 40,
              candidates: 10,
              total: 50,
              cached: 0,
              thoughts: 0,
            },
          },
        },
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
          totalDecisions: { accept: 0, reject: 0, modify: 0, auto_accept: 0 },
          byName: {},
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      } as unknown as SessionMetrics;
      const runStart = new Date('2026-11-26T10:00:00.000Z');
      telemetryMock.getLiveMetricsForSession.mockReturnValue(acpLiveMetrics);
      telemetryMock.getRunStartTimeForSession.mockReturnValue(runStart);

      const acpContext = createMockCommandContext({
        executionMode: 'acp',
        services: {
          config: {
            getLlmClient: () =>
              ({
                resetChat: mockResetChat,
              }) as unknown as LlmClient,
            getBackgroundTaskRegistry: vi.fn().mockReturnValue({
              hasRunningTasks: vi.fn().mockReturnValue(false),
              reset: mockResetBackgroundTasks,
              abortAll: mockAbortBackgroundTasks,
            }),
            getBackgroundShellRegistry: vi.fn().mockReturnValue({
              getAll: vi.fn().mockReturnValue([]),
              hasRunningEntries: vi.fn().mockReturnValue(false),
              reset: mockResetBackgroundShells,
              abortAll: mockAbortBackgroundShells,
            }),
            getMonitorRegistry: vi.fn().mockReturnValue({
              getRunning: vi.fn().mockReturnValue([]),
              hasRunningMonitors: vi.fn().mockReturnValue(false),
              reset: mockResetMonitors,
              abortAll: mockAbortMonitors,
            }),
            getWorkflowRunRegistry: vi.fn().mockReturnValue({
              hasRunningEntries: vi.fn().mockReturnValue(false),
              abortAll: vi.fn(),
              reset: vi.fn(),
            }),
            getHookSystem: mockGetHookSystem,
            startNewSession: mockStartNewSession,
            getSessionId: vi.fn().mockReturnValue('acp-session-a'),
            getProjectRoot: vi.fn().mockReturnValue('/proj/acp-a'),
            getToolRegistry: vi.fn().mockReturnValue({
              getAllTools: vi.fn().mockReturnValue([]),
            }),
            getDebugLogger: vi.fn().mockReturnValue({ warn: vi.fn() }),
          },
        },
        session: {
          startNewSession: vi.fn(),
        },
      });

      await clearCommand.action!(acpContext, '');

      expect(telemetryMock.getLiveMetricsForSession).toHaveBeenCalledWith(
        'acp-session-a',
      );
      expect(persistSessionUsageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'acp-session-a',
          project: '/proj/acp-a',
          metrics: acpLiveMetrics,
        }),
      );
      expect(telemetryMock.resetSession).toHaveBeenCalledWith('acp-session-a');
      expect(telemetryMock.removeSession).toHaveBeenCalledWith('acp-session-a');
      expect(telemetryMock.resetSession).toHaveBeenCalledWith('new-session-id');
      expect(persistSessionUsageMock.mock.invocationCallOrder[0]!).toBeLessThan(
        telemetryMock.resetSession.mock.invocationCallOrder[0]!,
      );
      expect(
        telemetryMock.resetSession.mock.invocationCallOrder[0]!,
      ).toBeLessThan(telemetryMock.removeSession.mock.invocationCallOrder[0]!);
      expect(telemetryMock.reset).not.toHaveBeenCalled();
      expect(telemetryMock.resetLiveMetrics).not.toHaveBeenCalled();
    });
  });
});

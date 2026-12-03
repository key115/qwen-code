/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session switch parity tests (useResumeCommand/useBranchCommand): the
 * core-before-UI swap order, the rollback on failure, and the transcript
 * replay seam. SessionService disk access is mocked at the prototype level;
 * no real session files are touched.
 *
 * 日本語
 * セッション切り替えのパリティテスト（ink の useResumeCommand / useBranchCommand と同等か）。対象は
 * 「core を先、UI を後」に切り替える順序、失敗時のロールバック、トランスクリプト再生の継ぎ目。
 * SessionService のディスクアクセスはプロトタイプ単位でモックしており、実際のセッションファイルには一切触れない。
 */

// 【補足】このファイルの役割: session-switch.ts の handleResumeSession（/resume）と
// handleBranchSession（/branch）を検証する。これらは opentui-host.ts から呼ばれ、
// 別の保存済みセッションへ会話を切り替える（resume）／今の会話を複製して別セッションにする（branch）。
// 切り替えは二相で行う:
//  (1) core 側: Config.startNewSession → ターン境界の再構築 → LLM クライアントの initialize
//  (2) UI 側: セッション名・履歴・トランスクリプトの差し替え ← ここがコミットポイント
// (1) と (2) の間で失敗したら core を元のセッションに戻す（ロールバック）。
// さらに使用量テレメトリの「スワップトランザクション」（beginTelemetrySwap → commit/abort）で、
// 同時に 2 つの切り替えが走らないようにし、失敗時は使用量集計を元に戻す。
// テストは偽の Config（createFakeConfig）と偽のホスト（createFakeHost）で呼び出し回数・順序を記録して検証する。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 【補足】切り替え前のセッションの使用量（トークン数等）をディスクに保存する persistSessionUsage を
// モックに差し替える（部分モック: 他のエクスポートは本物のまま）。何回・どのセッションで呼ばれたかを検証する。
const persistUsageMock = vi.hoisted(() => vi.fn());
vi.mock(
  '@qwen-code/qwen-code-core/services/usageHistoryService.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/usageHistoryService.js')
    >()),
    persistSessionUsage: persistUsageMock,
  }),
);

import {
  EVENT_API_RESPONSE,
  SessionService,
  uiTelemetryService,
} from '@qwen-code/qwen-code-core';
import type {
  Config,
  ResumedSessionData,
  UiEvent,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { ModSession } from '../../services/mod-session.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';
import {
  handleBranchSession,
  handleResumeSession,
  type SessionSwitchHost,
} from './session-switch.js';

// 【補足】メッセージが 0 件の再開用セッションデータ（loadSession の戻り値の代役）。
function emptySession(): ResumedSessionData {
  return {
    conversation: {
      sessionId: 'target',
      projectHash: 'hash',
      startTime: new Date().toISOString(),
      lastUpdated: new Date().toISOString(),
      messages: [],
    },
    historyGaps: [],
  } as unknown as ResumedSessionData;
}

// 【補足】「切り替え前のセッションで API 応答を 1 回受け取った」ことを表すテレメトリイベント。
// uiTelemetryService に追加しておき、切り替え時にこの使用量が旧セッション分として保存され、
// ライブの集計がリセットされるかを確認するのに使う。
function liveApiResponse(inputTokens: number): UiEvent {
  return {
    'event.name': EVENT_API_RESPONSE,
    'event.timestamp': new Date().toISOString(),
    response_id: `outgoing-${inputTokens}`,
    model: 'test-model',
    duration_ms: 1,
    input_token_count: inputTokens,
    output_token_count: 0,
    cached_content_token_count: 0,
    thoughts_token_count: 0,
    total_token_count: inputTokens,
    prompt_id: 'outgoing-prompt',
  } as UiEvent;
}

// 【補足】偽 Config 上の各メソッドが呼ばれた回数・引数の記録。
// swapBegin/swapCommit/swapAbort はテレメトリのスワップトランザクションの開始・確定・取り消し。
interface FakeConfigCalls {
  startNewSession: Array<[string, unknown]>;
  rebuildTurnBoundaries: number;
  clientInitialize: number;
  swapBegin: number;
  swapCommit: number;
  swapAbort: number;
}

// 【補足】session-switch.ts が触る Config のメソッドだけを持つ偽物を作る。
// options.failClientInitialize=true で LLM クライアントの初期化を失敗させ（ロールバック経路の検証用）、
// options.beginTelemetrySwapReturns=false で「別の切り替えがすでに進行中」を再現する。
function createFakeConfig(options?: {
  failClientInitialize?: boolean;
  beginTelemetrySwapReturns?: boolean;
}): {
  config: Config;
  calls: FakeConfigCalls;
} {
  const calls: FakeConfigCalls = {
    startNewSession: [],
    rebuildTurnBoundaries: 0,
    clientInitialize: 0,
    swapBegin: 0,
    swapCommit: 0,
    swapAbort: 0,
  };
  // Stable registry objects so tests can flip their behavior live.
  // 毎回同じレジストリオブジェクトを返すようにして、テストからその振る舞いを後から書き換えられるようにする。
  // 【補足】バックグラウンドタスク・モニター・バックグラウンドシェル・ワークフロー実行のレジストリ。
  // 実行中の作業があると切り替えは拒否されるため、既定は「何も実行していない」にしてある。
  const backgroundTaskRegistry = {
    hasRunningTasks: () => false,
    getAll: () => [],
    reset: () => {},
  };
  const registries = {
    getBackgroundTaskRegistry: () => backgroundTaskRegistry,
    getMonitorRegistry: () => ({ getRunning: () => [], reset: () => {} }),
    getBackgroundShellRegistry: () => ({
      hasRunningEntries: () => false,
      getAll: () => [],
      reset: () => {},
    }),
    getWorkflowRunRegistry: () => ({
      hasRunningEntries: () => false,
      list: () => [],
      listStartingRunIds: () => [],
      abortAll: () => {},
      reset: () => {},
    }),
  };
  const config = {
    ...registries,
    getSessionId: () => 'old-session',
    getProjectRoot: () => '/tmp/fake-target',
    getTargetDir: () => '/tmp/fake-target',
    getGoalRuntimeReady: async () => {},
    getChatRecordingService: () => ({
      rebuildTurnBoundaries: () => {
        calls.rebuildTurnBoundaries += 1;
      },
      finalize: () => {},
      flush: async () => {},
    }),
    getGeminiClient: () => ({
      initialize: async () => {
        calls.clientInitialize += 1;
        if (options?.failClientInitialize) {
          throw new Error('client init failed');
        }
      },
    }),
    getLlmClient: () => ({
      beginTelemetrySwap: () => {
        calls.swapBegin += 1;
        return options?.beginTelemetrySwapReturns ?? true;
      },
      commitTelemetrySwap: () => {
        calls.swapCommit += 1;
      },
      abortTelemetrySwap: () => {
        calls.swapAbort += 1;
        return true;
      },
    }),
    loadPausedBackgroundAgents: async () => [],
    getBackgroundAgentResumeService: () => ({
      buildRecoveredBackgroundAgentsNotice: () => '',
    }),
    startNewSession: (sessionId: string, sessionData?: unknown) => {
      calls.startNewSession.push([sessionId, sessionData]);
    },
    getDebugLogger: () => ({ warn: () => {} }),
    getSessionService: () => ({
      loadSession: async () => emptySession(),
      forkSession: async () => {},
      findSessionTitlesByPrefix: async () => [],
      renameSession: async () => true,
      removeSession: async () => true,
    }),
  } as unknown as Config;
  return { config, calls };
}

// 【補足】SessionSwitchHost（UI 側の窓口）の偽物。各メソッドは vi.fn() で、呼ばれたか・引数を検証する。
// addItem はエラー/通知メッセージの表示、resetTranscript は画面のトランスクリプトを再生イベント列で置き換える処理。
function createFakeHost(config: Config): SessionSwitchHost & {
  events: string[];
  transcriptResets: number;
  uiStarts: string[];
} {
  const host = {
    config,
    settings: { merged: {} } as unknown as LoadedSettings,
    addItem: vi.fn(() => 0),
    clearItems: vi.fn(),
    loadHistory: vi.fn(),
    startNewSession: vi.fn(),
    setSessionName: vi.fn(),
    clearPendingState: vi.fn(),
    resetTranscript: vi.fn(),
  };
  return Object.assign(host, {
    events: [],
    transcriptResets: 0,
    uiStarts: [],
  });
}

// 【補足】/resume（保存済みセッションの再開）のテスト群。
describe('handleResumeSession', () => {
  // 【補足】SessionService のメソッドをプロトタイプ単位で差し替え、ディスクを読まないようにする。
  // assertLegacySessionExecution: 再開可能なセッションか（Managed 用でないか）の検査、既定は「問題なし」。
  // uiTelemetryService はシングルトンなので、テストごとに reset して前の集計を消す。
  beforeEach(() => {
    vi.spyOn(
      SessionService.prototype,
      'assertLegacySessionExecution',
    ).mockImplementation(() => {});
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      emptySession() as never,
    );
    vi.spyOn(SessionService.prototype, 'getSessionTitle').mockReturnValue(
      'Custom Title',
    );
    persistUsageMock.mockClear();
    uiTelemetryService.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】正常系。次をすべて確認する:
  //  1. 旧セッションの使用量（5 トークン）が旧セッション ID・プロジェクトで 1 回保存され、ライブ集計は空になる
  //  2. core 切り替え: startNewSession(target, data)、ターン境界の再構築、クライアント初期化が各 1 回
  //  3. UI 切り替え: セッション ID・タイトル設定、保留状態クリア、履歴クリアと読み込み、トランスクリプト再生
  //  4. 再生イベント列の最後は必ず 'done'（描画側がストリーム完了と認識するため）
  it('swaps core before UI and replays the transcript', async () => {
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    uiTelemetryService.addEvent(liveApiResponse(5), 'old-session');
    const resetLive = vi.spyOn(uiTelemetryService, 'resetLiveMetrics');
    await handleResumeSession(host, 'target-session');

    expect(resetLive).toHaveBeenCalledOnce();
    expect(persistUsageMock).toHaveBeenCalledTimes(1);
    const outgoing = persistUsageMock.mock.calls[0]?.[0];
    expect(outgoing?.sessionId).toBe('old-session');
    expect(outgoing?.project).toBe('/tmp/fake-target');
    expect(outgoing?.metrics.models['test-model']?.api.totalRequests).toBe(1);
    expect(outgoing?.metrics.models['test-model']?.tokens.prompt).toBe(5);
    expect(uiTelemetryService.getLiveMetrics().models).toEqual({});

    // Core swap: startNewSession(target, data) + turn boundaries + client.
    // core の切り替え: startNewSession(対象, データ) ＋ ターン境界の再構築 ＋ クライアント初期化。
    expect(calls.startNewSession[0]).toEqual([
      'target-session',
      expect.objectContaining({ conversation: expect.anything() }),
    ]);
    expect(calls.rebuildTurnBoundaries).toBe(1);
    expect(calls.clientInitialize).toBe(1);
    // UI swap order: session reset → clear → ink history → transcript.
    // UI の切り替え順: セッションのリセット → クリア → ink 形式の履歴 → トランスクリプト。
    expect(host.startNewSession).toHaveBeenCalledWith('target-session');
    expect(host.setSessionName).toHaveBeenCalledWith('Custom Title');
    expect(host.clearPendingState).toHaveBeenCalled();
    expect(host.clearItems).toHaveBeenCalled();
    expect(host.loadHistory).toHaveBeenCalled();
    expect(host.resetTranscript).toHaveBeenCalledTimes(1);
    const replay = (host.resetTranscript as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[0] as Array<{ type: string }>;
    // The replay always ends with the done event.
    // 再生イベント列は必ず done イベントで終わる。
    expect(replay.at(-1)?.type).toBe('done');
  });

  // 【補足】使用量の保存（ディスク書き込み）が EACCES 等で失敗しても、それは付随処理なので
  // 切り替え自体は完了させる（例外を外に投げない）ことを確認する。
  it('still completes the swap when usage persistence fails', async () => {
    persistUsageMock.mockImplementationOnce(() => {
      throw new Error('EACCES');
    });
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    uiTelemetryService.addEvent(liveApiResponse(5), 'old-session');
    const resetLive = vi.spyOn(uiTelemetryService, 'resetLiveMetrics');

    await expect(
      handleResumeSession(host, 'target-session'),
    ).resolves.toBeUndefined();

    expect(calls.startNewSession[0]).toEqual([
      'target-session',
      expect.objectContaining({ conversation: expect.anything() }),
    ]);
    expect(host.startNewSession).toHaveBeenCalledWith('target-session');
    expect(host.setSessionName).toHaveBeenCalledWith('Custom Title');
    expect(resetLive).toHaveBeenCalledOnce();
    expect(uiTelemetryService.getLiveMetrics().models).toEqual({});
  });

  // 【補足】Managed 実行エンジンで記録されたセッション（トランスクリプトが managed 形式のもの）は、
  // 従来（legacy）エンジンの対話 CLI からは再開できない。
  // 読み込みや切り替えを始める前に拒否し、エラーを表示する。何も切り替えていないので、
  // テレメトリのトランザクションは abort ではなく commit で閉じる（スロットを解放するため）。
  it('rejects a Managed target before loading or switching sessions', async () => {
    vi.mocked(
      SessionService.prototype.assertLegacySessionExecution,
    ).mockImplementationOnce(() => {
      throw new Error('belongs to managed');
    });
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);

    await handleResumeSession(host, 'target-session');

    expect(
      SessionService.prototype.assertLegacySessionExecution,
    ).toHaveBeenCalledWith('target-session');
    expect(SessionService.prototype.loadSession).not.toHaveBeenCalled();
    expect(calls.startNewSession).toHaveLength(0);
    expect(host.startNewSession).not.toHaveBeenCalled();
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('belongs to managed'),
      }),
      expect.any(Number),
    );
    expect(calls.swapCommit).toBe(1);
  });

  // 【補足】ロールバックの検証。クライアント初期化（core 切り替えの最後の段階）を失敗させると:
  //  - startNewSession が target → old-session の順に 2 回呼ばれる（切り替え後に元へ戻す）
  //  - ワークフローモードの状態も切り替え前のスナップショットに戻される
  //  - UI は一切切り替わらない（loadHistory / resetTranscript が呼ばれない）
  //  - エラーが表示され、旧セッションの使用量は保存もリセットもされない（7 トークンのまま残る）
  it('rolls the core back to the old session when the swap fails', async () => {
    const { config, calls } = createFakeConfig({
      failClientInitialize: true,
    });
    const host = createFakeHost(config);
    uiTelemetryService.addEvent(liveApiResponse(7), 'old-session');
    const resetLive = vi.spyOn(uiTelemetryService, 'resetLiveMetrics');
    const snapshot = {
      requested: true,
      recorded: true,
      pending: false,
      turns: 4,
      announced: true,
      available: true,
    };
    const restoreMode = vi.fn();
    Object.assign(config, {
      captureWorkflowModeState: () => snapshot,
      restoreWorkflowModeState: restoreMode,
    });
    await handleResumeSession(host, 'target-session');
    expect(restoreMode).toHaveBeenCalledExactlyOnceWith(snapshot);

    // Forward swap happened, then the rollback restored the old session.
    // 前進方向の切り替えが起き、その後ロールバックで旧セッションに戻された。
    expect(calls.startNewSession.map(([id]) => id)).toEqual([
      'target-session',
      'old-session',
    ]);
    // UI never swapped.
    // UI は一度も切り替わっていない。
    expect(host.loadHistory).not.toHaveBeenCalled();
    expect(host.resetTranscript).not.toHaveBeenCalled();
    // The failure is reported.
    // 失敗は利用者に報告される。
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('Failed to resume session'),
      }),
      expect.any(Number),
    );
    expect(persistUsageMock).not.toHaveBeenCalled();
    expect(resetLive).not.toHaveBeenCalled();
    expect(
      uiTelemetryService.getLiveMetrics().models['test-model']?.tokens.prompt,
    ).toBe(7);
  });

  // 【補足】ワークフローモードのスナップショット取得（captureWorkflowModeState、非同期）が終わるまで
  // セッション切り替えを始めないこと、そして失敗時にそのスナップショットで復元することを
  // resume / branch の両方で確認する。手順:
  //  1. スナップショット取得を held（finish() まで解決しない Promise）で止める
  //  2. 1 tick 待ってもまだ startNewSession が 0 回であること（＝待っている）を記録
  //  3. finish() で取得を完了 → 切り替え → クライアント初期化失敗 → ロールバックでスナップショット復元
  // 取得開始時点で swapBegin=1（トランザクション開始後に取得している）ことも確認する。
  it.each(['resume', 'branch'] as const)(
    'waits for the mode snapshot before %s and restores it on failure',
    async (operation) => {
      const { config, calls } = createFakeConfig({
        failClientInitialize: true,
      });
      const host = createFakeHost(config);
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
          expect(calls.swapBegin).toBe(1);
          await held;
          return snapshot;
        },
        restoreWorkflowModeState: restore,
      });
      const pending =
        operation === 'resume'
          ? handleResumeSession(host, 'target-session')
          : handleBranchSession(host);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const swapsBeforeSnapshot = calls.startNewSession.length;
      finish();
      await pending;
      expect(swapsBeforeSnapshot).toBe(0);
      expect(restore).toHaveBeenCalledExactlyOnceWith(snapshot);
      expect(calls.swapAbort).toBe(1);
    },
  );

  // 【補足】Mod（拡張機能が提供するツール群）のツール権限の扱いを確認する。
  //  - クライアント初期化の時点では、旧セッションのツール用シグナルが中断済み（invalidateTools 済み）
  //    であること（旧セッション向けのツールが新セッションで動かないようにするため）
  //  - 初期化失敗でロールバックした後は、新しい（中断されていない）シグナルで restoreTools され、
  //    次のツール呼び出しが正常に動くこと
  //  - 切り替えに失敗したので syncSession（Mod へのセッション変更通知）は呼ばれないこと
  // 1 回目の initialize（前進）は失敗、2 回目（ロールバック時の再初期化）は成功させている。
  it('revokes tools before init and restores a fresh owner after failed resume rolls back', async () => {
    const { config, calls } = createFakeConfig();
    Object.assign(config, { isInteractive: () => true });
    const owner = new ModSession(config, { emitSystemMessage: vi.fn() });
    const old = owner.captureToolSignal();
    const syncSession = vi.fn();
    vi.spyOn(interactiveMods, 'getInteractiveModSession').mockReturnValue({
      invalidateTools: () => owner.invalidateTools(),
      restoreTools: () => owner.restoreTools(),
      syncSession,
    } as unknown as interactiveMods.InteractiveModSession);
    let initializes = 0;
    const client = {
      initialize: async () => {
        initializes++;
        expect(owner.captureToolSignal().aborted).toBe(true);
        if (initializes === 1) throw new Error('forward init failed');
      },
    };
    vi.spyOn(config, 'getGeminiClient').mockReturnValue(
      client as ReturnType<Config['getGeminiClient']>,
    );
    try {
      await handleResumeSession(createFakeHost(config), 'target-session');
      expect(calls.startNewSession.map(([id]) => id)).toEqual([
        'target-session',
        'old-session',
      ]);
      expect(old.aborted).toBe(true);
      expect(owner.captureToolSignal()).not.toBe(old);
      expect(owner.captureToolSignal().aborted).toBe(false);
      expect(syncSession).not.toHaveBeenCalled();
      const nextTool = vi.fn((active: AbortSignal) => active.throwIfAborted());
      nextTool(owner.captureToolSignal());
      expect(nextTool).toHaveBeenCalledOnce();
    } finally {
      await owner.close();
    }
  });

  // 【補足】resetTranscript で例外を投げ、「core は切り替わったが UI はまだ」の段階での失敗を作る。
  // クライアント初期化が 2 回（前進＋ロールバック）呼ばれ、テレメトリは abort されることを確認する。
  it('re-initializes the client when rolling back after the core swap', async () => {
    // The forward initialize succeeds; the failure lands at the transcript
    // reset (after the core swap, before the UI commit). The rollback's
    // startNewSession clears the reviewed-schema evidence, so the client
    // must be re-initialized against the restored session — otherwise the
    // next hidden deferred call is refused even though its tool_search
    // block is still in context. Removing the rollback's initialize() reds
    // this: the count stays at the forward call alone.
    //
    // 日本語
    // 前進方向の initialize は成功し、失敗はトランスクリプトのリセット（core 切り替えの後、UI コミットの前）で
    // 起きるケース。ロールバックの startNewSession は「スキーマ確認済み」の証跡を消すので、クライアントは
    // 復元したセッションに対して再初期化されなければならない。さもないと、tool_search ブロックが
    // まだコンテキストにあるのに、次の隠れた遅延（deferred）呼び出しが拒否されてしまう。
    // ロールバック側の initialize() を削除するとこのテストは失敗する（呼び出し回数が前進方向の 1 回のままになる）。
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    vi.mocked(host.resetTranscript).mockImplementation(() => {
      throw new Error('transcript boom');
    });

    await handleResumeSession(host, 'target-session');

    expect(calls.startNewSession.map(([id]) => id)).toEqual([
      'target-session',
      'old-session',
    ]);
    expect(calls.clientInitialize).toBe(2);
    expect(calls.swapAbort).toBe(1);
  });

  // 【補足】バックグラウンドタスクが実行中なら切り替えを拒否する（実行中の作業が別セッションの
  // 文脈に紛れ込んだり、結果の行き先を失ったりしないようにするため）。
  it('blocks the switch while background work is running', async () => {
    const { config, calls } = createFakeConfig();
    const registry = config.getBackgroundTaskRegistry() as unknown as {
      hasRunningTasks: () => boolean;
    };
    registry.hasRunningTasks = () => true;
    const host = createFakeHost(config);
    await handleResumeSession(host, 'target-session');
    expect(calls.startNewSession).toHaveLength(0);
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' }),
      expect.any(Number),
    );
  });

  // 【補足】以下 3 つはテレメトリのスワップトランザクションの検証（R2-6 はレビュー指摘番号）。
  // 成功時: begin 1 回 → commit 1 回（abort なし）。
  it('commits the telemetry swap transaction at the UI commit point (R2-6)', async () => {
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    await handleResumeSession(host, 'target-session');
    expect(calls.swapBegin).toBe(1);
    expect(calls.swapCommit).toBe(1);
    expect(calls.swapAbort).toBe(0);
  });

  // 【補足】失敗時: begin 1 回 → abort ちょうど 1 回（commit なし）。二重 abort は集計を壊すため「ちょうど」を確認。
  it('aborts the telemetry swap exactly once when the swap fails (R2-6)', async () => {
    const { config, calls } = createFakeConfig({
      failClientInitialize: true,
    });
    const host = createFakeHost(config);
    await handleResumeSession(host, 'target-session');
    expect(calls.swapBegin).toBe(1);
    expect(calls.swapAbort).toBe(1);
    expect(calls.swapCommit).toBe(0);
  });

  // 【補足】beginTelemetrySwap が false＝別の切り替えがトランザクション枠（スロット）を保持中。
  // この場合は何も切り替えず、自分は枠を持っていないので commit も abort もせず、
  // "already in progress" のエラーを表示する。
  it('rejects a concurrent switch when the swap slot is held (R2-6)', async () => {
    const { config, calls } = createFakeConfig({
      beginTelemetrySwapReturns: false,
    });
    const host = createFakeHost(config);
    await handleResumeSession(host, 'target-session');
    expect(calls.swapBegin).toBe(1);
    expect(calls.startNewSession).toHaveLength(0);
    expect(calls.swapCommit).toBe(0);
    expect(calls.swapAbort).toBe(0);
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('already in progress'),
      }),
      expect.any(Number),
    );
  });

  // 【補足】指定したセッションが見つからない（loadSession が null）場合の後始末の確認。
  // 「unarmed」は、まだ何も再生しておらず取り消す中身が無いトランザクションの状態を指す。
  it('settles the unarmed swap transaction when the session is not found (R4-4)', async () => {
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      null as never,
    );
    const { config, calls } = createFakeConfig();
    const host = createFakeHost(config);
    await handleResumeSession(host, 'missing-session');
    // The transaction opened but nothing was replayed: it must be closed
    // with a commit (not an abort), or the single swap slot stays latched
    // and every later /resume or /branch is rejected until restart.
    // トランザクションは開いたが何も再生していない。これは abort ではなく commit で閉じなければならない。
    // さもないと 1 つしかないスワップ枠が掛かったままになり、再起動するまで以後の /resume や /branch が
    // すべて拒否されてしまう。
    expect(calls.swapBegin).toBe(1);
    expect(calls.swapCommit).toBe(1);
    expect(calls.swapAbort).toBe(0);
    expect(calls.startNewSession).toHaveLength(0);
  });
});

// 【補足】/branch（今の会話を複製して新しいセッションとして続ける）のテスト群。
describe('handleBranchSession', () => {
  beforeEach(() => {
    persistUsageMock.mockClear();
    uiTelemetryService.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】正常系。流れ:
  //  1. 旧セッションの使用量を保存し、ライブ集計をリセット
  //  2. forkSession(旧 ID, 新 ID) でセッションファイルを複製し、'my-branch' を含むタイトルを 'manual' として保存
  //  3. core → UI の順で新セッションへ切り替え
  //  4. Mod に syncSession('resume') を通知（テレメトリ commit の後であることを syncSession 内で確認）
  //  5. 「ブランチに移った」「/resume old-session で戻れる」の 2 行の案内を表示
  it('forks, persists a title, swaps core then UI, and announces', async () => {
    const { config, calls } = createFakeConfig();
    const syncSession = vi.fn(async () => {
      expect(calls.swapCommit).toBe(1);
    });
    vi.spyOn(interactiveMods, 'getInteractiveModSession').mockReturnValue({
      syncSession,
      invalidateTools: vi.fn(),
      restoreTools: vi.fn().mockResolvedValue(undefined),
    } as unknown as interactiveMods.InteractiveModSession);
    const forkSession = vi.fn(async () => {});
    const renameSession = vi.fn(async () => true);
    const sessionService = {
      loadSession: async () => emptySession(),
      forkSession,
      renameSession,
      removeSession: vi.fn(async () => true),
      findSessionTitlesByPrefix: async () => [],
    };
    (
      config as unknown as { getSessionService: () => unknown }
    ).getSessionService = () => sessionService;
    const host = createFakeHost(config);
    uiTelemetryService.addEvent(liveApiResponse(6), 'old-session');
    const resetLive = vi.spyOn(uiTelemetryService, 'resetLiveMetrics');

    await handleBranchSession(host, 'my-branch');

    expect(resetLive).toHaveBeenCalledOnce();
    expect(persistUsageMock).toHaveBeenCalledTimes(1);
    expect(persistUsageMock.mock.calls[0]?.[0]?.sessionId).toBe('old-session');
    expect(
      persistUsageMock.mock.calls[0]?.[0]?.metrics.models['test-model']?.tokens
        .prompt,
    ).toBe(6);
    expect(uiTelemetryService.getLiveMetrics().models).toEqual({});
    expect(forkSession).toHaveBeenCalledWith('old-session', expect.any(String));
    expect(renameSession).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('my-branch'),
      'manual',
    );
    // Core swap before UI swap; client initialized with the Branch source.
    // UI より先に core を切り替える。クライアントは Branch（分岐）を起点として初期化される。
    expect(calls.clientInitialize).toBe(1);
    expect(calls.startNewSession.length).toBe(1);
    expect(host.loadHistory).toHaveBeenCalled();
    expect(host.resetTranscript).toHaveBeenCalledTimes(1);
    expect(host.setSessionName).toHaveBeenCalled();
    expect(syncSession).toHaveBeenCalledExactlyOnceWith('resume');
    // The two-line announcement (branch + resume hint).
    // 2 行の案内（ブランチに移ったこと ＋ 元に戻る /resume のヒント）。
    const infos = (host.addItem as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => call[0])
      .filter((item) => item.type === 'info');
    expect(infos.length).toBe(2);
    expect(infos[0].text).toContain('You are now in the branch');
    expect(infos[1].text).toContain('/resume old-session');
  });

  // 【補足】複製後のタイトル保存（renameSession）が false を返して失敗したら、作りかけの複製セッションを
  // removeSession で削除し、切り替えはせず、エラーを表示する（中途半端なセッションを残さない）。
  it('removes the fork and reports the failure when the title write fails', async () => {
    const { config, calls } = createFakeConfig();
    const syncSession = vi.fn();
    vi.spyOn(interactiveMods, 'getInteractiveModSession').mockReturnValue({
      syncSession,
      invalidateTools: vi.fn(),
      restoreTools: vi.fn().mockResolvedValue(undefined),
    } as unknown as interactiveMods.InteractiveModSession);
    const removeSession = vi.fn(async () => true);
    const sessionService = {
      loadSession: async () => emptySession(),
      forkSession: vi.fn(async () => {}),
      renameSession: vi.fn(async () => false),
      removeSession,
      findSessionTitlesByPrefix: async () => [],
    };
    (
      config as unknown as { getSessionService: () => unknown }
    ).getSessionService = () => sessionService;
    const host = createFakeHost(config);

    await handleBranchSession(host);

    expect(removeSession).toHaveBeenCalled();
    expect(calls.startNewSession).toHaveLength(0);
    expect(syncSession).not.toHaveBeenCalled();
    expect(host.addItem).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('Failed to branch conversation'),
      }),
      expect.any(Number),
    );
  });
});

// 【補足】切り替え失敗時に、Mod のツール所有権（ツール用 AbortSignal）が正しく回復されるかを
// resume / branch × 4 つの失敗地点 = 8 通りで網羅的に検証する（it.each に組み合わせ配列を渡す）。
// 失敗地点（mode）:
//  - 'rollback-init'     : startNewSession は成功、クライアント初期化で失敗 → 旧セッションへロールバック
//  - 'forward-old'       : 前進方向の startNewSession が、セッション ID を変える前に失敗
//  - 'forward-target'    : 前進方向の startNewSession が、セッション ID を変えた後に失敗
//  - 'before-invalidate' : ツール無効化より前（セッション読み込み／複製）で失敗
// 期待値:
//  - restoreTools は 'rollback-init' と 'forward-old'（＝旧セッションに留まった）のときだけ 1 回呼ばれ、新しいシグナルになる
//  - 'forward-target' では ID が変わったまま戻せないため、ツールは無効化されたまま（aborted=true）
//  - 'before-invalidate' では元のシグナルがそのまま生きている（何も無効化していない）
//  - テレメトリの commit/abort（settle）はどの場合もちょうど 1 回。settle 時点のツール状態も確認する
describe('failed switch Mod ownership recovery', () => {
  beforeEach(() => {
    vi.spyOn(
      SessionService.prototype,
      'assertLegacySessionExecution',
    ).mockImplementation(() => {});
    vi.spyOn(SessionService.prototype, 'loadSession').mockResolvedValue(
      emptySession(),
    );
    vi.spyOn(SessionService.prototype, 'getSessionTitle').mockReturnValue(
      'Target',
    );
  });
  afterEach(() => vi.restoreAllMocks());
  it.each(
    ['resume', 'branch'].flatMap((direction) =>
      [
        'rollback-init',
        'forward-old',
        'forward-target',
        'before-invalidate',
      ].map((mode) => ({ direction, mode })),
    ),
  )(
    '$direction restores eligible Mod ownership after $mode',
    async ({ direction, mode }) => {
      const { config } = createFakeConfig();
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
        expect(owner.captureToolSignal().aborted).toBe(
          mode === 'forward-target',
        );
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
      vi.spyOn(config, 'getGeminiClient').mockReturnValue(
        client as unknown as ReturnType<typeof config.getGeminiClient>,
      );
      const service = config.getSessionService();
      Object.assign(service, { findSessionTitlesByPrefix: async () => [] });
      vi.spyOn(config, 'getSessionService').mockReturnValue(service);
      if (mode === 'before-invalidate') {
        if (direction === 'resume')
          vi.mocked(SessionService.prototype.loadSession).mockRejectedValue(
            new Error('load failed'),
          );
        else
          vi.spyOn(service, 'forkSession').mockRejectedValue(
            new Error('fork failed'),
          );
      }
      try {
        const host = createFakeHost(config);
        if (direction === 'resume')
          await handleResumeSession(host, 'target-session');
        else await handleBranchSession(host, 'recovery');
        expect(host.startNewSession).not.toHaveBeenCalled();
        const renew = mode === 'rollback-init' || mode === 'forward-old';
        expect(restore).toHaveBeenCalledTimes(renew ? 1 : 0);
        expect(old.aborted).toBe(mode !== 'before-invalidate');
        expect(owner.captureToolSignal().aborted).toBe(
          mode === 'forward-target',
        );
        if (renew) expect(owner.captureToolSignal()).not.toBe(old);
        else expect(owner.captureToolSignal()).toBe(old);
        expect(sessionId === oldSessionId).toBe(mode !== 'forward-target');
        expect(settle).toHaveBeenCalledOnce();
      } finally {
        binding.mockRestore();
        await owner.close();
      }
    },
  );
});

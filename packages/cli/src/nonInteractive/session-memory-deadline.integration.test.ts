/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session.ts の runNonInteractiveStreamJson()（SDK 向け stream-json セッション）の結合テスト。
// stdin の EOF（入力終了）後、終わらないメモリタスクがあってもセッションが
// EOF_MEMORY_WAIT_TIMEOUT_MS（5,000ms、session.ts の drainAndShutdown() で使用）で必ず終了することを検証する。
// この期限が無いと、記憶抽出などのバックグラウンド処理が詰まったときに SDK 側のプロセスが永遠に終了しない。
// 実際のセッションループ・ワークフローレジストリ（WorkflowRunRegistry）は本物を使い、
// LLM クライアント・設定（Config）・stdin 読み取りなどの外部依存だけをモックに置き換えている。
import { afterEach, expect, it, vi } from 'vitest';
import { WorkflowRunRegistry } from '@qwen-code/qwen-code-core/agents/workflow-run-registry.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { runNonInteractiveStreamJson } from './session.js';
import { StreamJsonInputReader } from './io/StreamJsonInputReader.js';
import type { CLIMessage } from './types.js';

// 【補足】vi.mock() はファイル先頭に巻き上げ（hoist）られ、import より先に適用されるモジュール差し替え。
// - StreamJsonInputReader: stdin の代わりにテストが用意したメッセージを流すため（自動モック、実装は下で設定）。
// - review-worktree-lease / CommandService / atCommandProcessor: ファイルシステムやコマンド探索など、
//   このテストの関心外の副作用を避けるため最小限の偽実装に置き換える。
vi.mock('./io/StreamJsonInputReader.js');
vi.mock('../services/review-worktree-lease.js', () => ({
  cleanupReviewWorktreeLeases: vi.fn(),
}));
vi.mock('../services/CommandService.js', () => ({
  CommandService: {
    create: async () => ({
      getCommands: () => [],
      getCommandsForMode: () => [],
    }),
  },
}));
vi.mock('../ui/hooks/atCommandProcessor.js', () => ({
  handleAtCommand: async ({ query }: { query: string }) => ({
    processedQuery: [{ text: query }],
    shouldProceed: true,
  }),
}));

// 【補足】各テスト後に偽タイマー（fake timers）と spyOn を元に戻し、他テストへの影響を防ぐ。
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】外から resolve できる Promise（Deferred）を作る。ジェネリクス <T> で resolve する値の型を指定する。
// テスト内で「いつ何が完了するか」を手動で制御するために使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

// 【補足】検証シナリオ:
// 1. ユーザーメッセージを 1 件送り、LLM は 'Answer' を返して完了 → result フレームが 1 件出力される。
// 2. ターン終了後、メモリタスク（memory、永遠に完了しない）の待機に入る（draining で検知）。
// 3. 入力がまだ閉じていない間は、2 秒経ってもセッションは終わらない（EOF 前は期限なし）。
// 4. 入力を閉じる（EOF）と、そこから 4,999ms では終わらず、5,000ms ちょうどで終了する。
// 5. 未完了のメモリタスクは追跡リストに残り、result は重複せず 1 件のみ、stderr への出力（エラー）も無い。
it('finishes within the EOF memory budget when a real runner is already draining after its result', async () => {
  // 【補足】偽タイマーにすることで、setTimeout を実時間を待たずに advanceTimersByTimeAsync() で進められる。
  vi.useFakeTimers();
  const memory = deferred<number>();
  const draining = deferred<void>();
  const closeInput = deferred<void>();
  const inputClosed = deferred<void>();
  let pending = [memory.promise];
  // 【補足】stdout に書かれる JSON 行（stream-json の各フレーム）を横取りして frames に貯め、後で検証する。
  const frames: CLIMessage[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((frame) => {
    frames.push(JSON.parse(String(frame)) as CLIMessage);
    return true;
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  // 【補足】LlmClient の偽物。sendMessageStream は async generator（`async function*`）で、
  // ストリーミング応答のイベント（本文 Content → 完了 Finished）を順に yield する。
  // getPendingMemoryTaskPromises が呼ばれた＝メモリ待機に入った合図として draining を resolve する。
  const client = {
    sendMessageStream: vi.fn(async function* () {
      yield { type: LlmEventType.Content, value: 'Answer' };
      yield {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
      };
    }),
    getPendingMemoryTaskPromises: vi.fn(() => {
      draining.resolve();
      return [...pending];
    }),
    removePendingMemoryTaskPromises: vi.fn(
      (settled: ReadonlyArray<Promise<number>>) => {
        pending = pending.filter((promise) => !settled.includes(promise));
      },
    ),
    getHistoryToolCallFingerprints: () => new Map(),
    stripOrphanedUserEntriesFromHistory: vi.fn(),
    getChat: () => ({}),
  };
  // 【補足】バックグラウンドタスク・モニターのレジストリは「実行中のものが無い」状態の最小スタブ。
  const backgroundTasks = {
    setNotificationCallback: vi.fn(),
    setRegisterCallback: vi.fn(),
    getAll: () => [],
    hasUnfinalizedTasks: () => false,
    abortAll: vi.fn(),
  };
  const monitors = {
    setNotificationCallback: vi.fn(),
    setRegisterCallback: vi.fn(),
    getRunning: () => [],
    abortAll: vi.fn(),
  };
  const workflows = new WorkflowRunRegistry();
  // 【補足】Config の偽物。セッションが起動時・ターン処理中に参照するゲッターだけを用意する。
  // `as unknown as Config` は型を強制変換する二段キャスト（Java の無検査キャストに近い）。テスト用に部分的なオブジェクトを渡すため。
  const config = {
    initialize: async () => {},
    waitForMcpReady: async () => {},
    getWarnings: () => [],
    getSessionId: () => 'memory-deadline-session',
    getModel: () => 'test-model',
    getApprovalMode: () => 'default',
    getOutputFormat: () => 'stream-json',
    getIncludePartialMessages: () => false,
    getDebugMode: () => false,
    getLlmClient: () => client,
    getToolRegistry: () => ({
      getAllToolNames: () => [],
      getFunctionDeclarations: () => [],
    }),
    getMaxSessionTurns: () => 10,
    getMaxWallTimeSeconds: () => -1,
    getMaxToolCalls: () => -1,
    getProjectRoot: () => '/test/project',
    getTargetDir: () => '/test/project',
    getMcpServers: () => undefined,
    getCliVersion: () => 'test-version',
    getIdeMode: () => false,
    getFullContext: () => false,
    getContentGeneratorConfig: () => ({}),
    getJsonSchema: () => undefined,
    getFolderTrustFeature: () => false,
    getFolderTrust: () => false,
    isTrustedFolder: () => true,
    getExperimentalZedIntegration: () => false,
    isInteractive: () => false,
    getHookSystem: () => undefined,
    isCronEnabled: () => false,
    getCronScheduler: () => null,
    getTeamManager: () => null,
    onTeamManagerChange: vi.fn(),
    setModelInvocableCommandsProvider: vi.fn(),
    setModelInvocableCommandsExecutor: vi.fn(),
    getAutoSkillEnabled: () => false,
    getDisabledSlashCommands: () => [],
    getGoalRuntimeReady: async () => ({
      subscribe: () => () => {},
      getSnapshot: () => ({ goal: null }),
    }),
    getBackgroundTaskRegistry: () => backgroundTasks,
    getWorkflowRunRegistry: () => workflows,
    getMonitorRegistry: () => monitors,
    getBackgroundShellRegistry: () => ({ abortAll: vi.fn() }),
    getResumedSessionData: () => undefined,
    consumePendingStartupWorktreeNotice: () => null,
    consumePendingRecoveredAgentsNotice: () => null,
  } as unknown as Config;
  // 【補足】stdin 読み取りの偽実装。ユーザーメッセージを 1 件 yield した後、closeInput が resolve されるまで
  // 読み取りを続けている（＝ EOF していない）状態を保ち、resolve されたらジェネレーターを抜けて EOF にする。
  vi.mocked(StreamJsonInputReader).mockImplementation(
    () =>
      ({
        async *read() {
          yield {
            type: 'user',
            session_id: 'memory-deadline-session',
            message: { role: 'user', content: 'Answer now' },
            parent_tool_use_id: null,
          };
          await closeInput.promise;
          inputClosed.resolve();
        },
      }) as StreamJsonInputReader,
  );
  // 【補足】ここからが本体。セッションを起動し、終了したら finished を true にする。
  let finished = false;
  const run = runNonInteractiveStreamJson(config, '').then(() => {
    finished = true;
  });
  try {
    await draining.promise;
    expect(client.sendMessageStream).toHaveBeenCalledOnce();
    expect(frames.filter((frame) => frame.type === 'result')).toEqual([
      expect.objectContaining({ is_error: false }),
    ]);
    // 【補足】EOF 前は期限が始まっていないので、時間が経ってもセッションは終わらないはず。
    await vi.advanceTimersByTimeAsync(2_000);
    expect(finished).toBe(false);
    // 【補足】ここで EOF を起こし、5,000ms の期限の境界（4,999ms では未終了、5,000ms で終了）を確認する。
    closeInput.resolve();
    await inputClosed.promise;
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(
      finished,
      'Session must finish 5,000 ms after EOF without memory settlement',
    ).toBe(true);
    expect(pending).toEqual([memory.promise]);
    expect(frames.filter((frame) => frame.type === 'result')).toHaveLength(1);
    expect(stderr).not.toHaveBeenCalled();
  } finally {
    closeInput.resolve();
    memory.resolve(0);
    await run;
  }
});

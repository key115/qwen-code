/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/nonInteractiveCli.ts のユニットテスト。
// 【補足】runNonInteractive() は `qwen -p "..."` のような非対話（headless）実行の本体で、
// 【補足】packages/cli/src/llm.tsx から呼ばれ、プロンプト送信 → LLM ストリーム受信 → ツール実行 →
// 【補足】結果出力（TEXT / JSON / STREAM_JSON）→ 終了処理（テレメトリ停止・記録の flush）までを 1 回の実行で行う。
// 【補足】このテストでは LlmClient・Config・ツール実行（executeToolCall）などをモックに差し替え、
// 【補足】(1) 出力形式ごとの結果、(2) 中断（SIGINT / 予算超過）時の後始末、(3) Goal（/goal）機能の
// 【補足】継続ターン制御、(4) メモリ抽出の待機、(5) 並列ツール実行、(6) --json-schema 構造化出力、
// 【補足】(7) --resume 時の worktree 復元 などを検証する。formatGoalState / skipHeadlessLoopSentinel も対象。
// 【補足】`import type` は型情報だけを読み込む構文で、Java の import と違い実行時には消える。
import type {
  ChatRecord,
  Config,
  CronJob,
  GoalJournal,
  GoalRuntime,
  GoalSnapshotV2,
  GoalStateRecordPayloadV2,
  GoalTurnPermit,
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  ToolRegistry,
  ServerLlmStreamEvent,
  SessionMetrics,
  WorkflowApprovalRequestCallback,
  WorkflowRunCompletionCallback,
} from '@qwen-code/qwen-code-core';
import type { CLIMessage, CLIUserMessage } from './nonInteractive/types.js';
import {
  executeToolCall,
  isTelemetrySdkInitialized,
  ToolErrorType,
  shutdownTelemetry,
  LlmEventType,
  Kind,
  OutputFormat,
  uiTelemetryService,
  FatalInputError,
  ApprovalMode,
  SendMessageType,
  SYSTEM_REMINDER_OPEN,
  LoopReason,
  LoopType,
  getToolCallFingerprint,
  CronScheduler,
  Storage,
  readCronTasks,
  updateCronTasks,
  withTaskGate,
  AUTONOMOUS_SENTINEL_CRON,
  AUTONOMOUS_SENTINEL_DYNAMIC,
  LOOP_SENTINEL_CRON,
  LOOP_SENTINEL_DYNAMIC,
  TeamEventType,
  ToolConfirmationOutcome,
  ToolNames,
  PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
  createGoalRuntime,
  GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  goalPauseReasonForHeadlessFailure,
  goalPauseReasonForRunBudget,
  GoalPersistenceUnavailableError,
  LlmClient,
} from '@qwen-code/qwen-code-core';
import { getAutoMemorySnapshot } from '@qwen-code/qwen-code-core/memory/request-context.js';
import type { Content, Part } from '@google/genai';
import { LlmChat } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { LoopEventBus } from '@qwen-code/qwen-code-core/event-bus/bus.js';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { EventEmitter, getEventListeners } from 'node:events';
import {
  runNonInteractive,
  formatGoalState,
  skipHeadlessLoopSentinel,
  TurnInterruptedError,
} from './nonInteractiveCli.js';
import { vi, type Mock, type MockInstance } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LoadedSettings } from './config/settings.js';
import { StreamJsonOutputAdapter } from './nonInteractive/io/StreamJsonOutputAdapter.js';
import { ModSession } from './services/mod-session.js';
import type { ControlService } from './nonInteractive/control/ControlService.js';
import {
  CommandKind,
  type ExecutionMode,
  type SlashCommand,
} from './ui/commands/types.js';
import { goalCommand } from './ui/commands/goalCommand.js';
import { filterCommandsForMode } from './services/commandUtils.js';
import { BuiltinCommandLoader } from './services/BuiltinCommandLoader.js';
import { BundledSkillLoader } from './services/BundledSkillLoader.js';
import { FileCommandLoader } from './services/FileCommandLoader.js';
import { McpPromptLoader } from './services/McpPromptLoader.js';
import { SavedWorkflowLoader } from './services/saved-workflow-loader.js';
import { SkillCommandLoader } from './services/SkillCommandLoader.js';
import type { ICommandLoader } from './services/types.js';
import { frameModPrompt } from './services/mod-prompt-frame.js';
import type { ModQueuedPrompt } from '@qwen-code/qwen-code-core/mods/types.js';
import {
  _resetCleanupFunctionsForTest,
  runExitCleanup,
} from './utils/cleanup.js';
import { cleanupReviewWorktreeLeases } from './services/review-worktree-lease.js';
import {
  AlreadyReportedError,
  _resetExitLatchForTest,
} from './utils/errors.js';
import { expectWithinLatencyBudget } from './test-utils/latency-budget.js';

// Mock core modules
// コアモジュールをモック化する
// 【補足】vi.hoisted() はモジュール読み込み前（vi.mock のファクトリ実行前）に値を用意するための仕組み。
// 【補足】vi.mock() はファイル先頭に巻き上げ（hoist）されるため、通常の const をファクトリ内で参照できない。
const runVisionBridgeSpy = vi.hoisted(() => vi.fn());
const endInteractionSpanSpy = vi.hoisted(() => vi.fn());
const getActiveInteractionSpanSpy = vi.hoisted(() => vi.fn());
const addAgentOutputMessageAttributesSpy = vi.hoisted(() => vi.fn());
const interactionSpan = vi.hoisted(() => ({}));
vi.mock('./ui/hooks/atCommandProcessor.js');
vi.mock('./services/review-worktree-lease.js', () => ({
  cleanupReviewWorktreeLeases: vi.fn(),
}));
// 【補足】@qwen-code/qwen-code-core を「本物 + 一部差し替え」でモックする。importOriginal で本物を読み込み、
// 【補足】ツール実行・テレメトリ・ChatRecordingService など副作用のある部分だけ vi.fn() に置き換える。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();

  class MockChatRecordingService {
    initialize = vi.fn();
    recordMessage = vi.fn();
    recordMessageTokens = vi.fn();
    recordToolCalls = vi.fn();
  }

  return {
    ...original,
    executeToolCall: vi.fn(),
    runVisionBridge: runVisionBridgeSpy,
    addAgentOutputMessageAttributes: addAgentOutputMessageAttributesSpy,
    endInteractionSpan: endInteractionSpanSpy,
    getActiveInteractionSpan: getActiveInteractionSpanSpy,
    shutdownTelemetry: vi.fn(),
    isTelemetrySdkInitialized: vi.fn().mockReturnValue(true),
    ChatRecordingService: MockChatRecordingService,
    uiTelemetryService: {
      getMetrics: vi.fn(),
      getMetricsForSession: vi.fn(),
    },
  };
});

// 【補足】CommandService（スラッシュコマンドの一覧を提供するサービス）を差し替え、テストごとに
// 【補足】mockGetCommands で返すコマンド一覧を自由に設定できるようにする。
const mockGetCommands = vi.hoisted(() => vi.fn());
const mockGetCommandsForMode = vi.hoisted(() => vi.fn());
const mockCommandServiceCreate = vi.hoisted(() => vi.fn());
vi.mock('./services/CommandService.js', () => ({
  CommandService: {
    create: mockCommandServiceCreate,
  },
}));

// 【補足】Goal 状態を記録するジャーナル（GoalJournal）のテスト用実装。本来はセッション記録ファイルに
// 【補足】書き込むが、ここでは受け取った payload をそのまま ChatRecord 形式で返すだけのスタブ。
function createGoalJournal(): GoalJournal {
  return {
    getTranscriptCursor: () => ({ recordId: null }),
    async recordGoalState(
      recordUuid: string,
      payload: GoalStateRecordPayloadV2,
    ): Promise<ChatRecord> {
      return {
        uuid: recordUuid,
        parentUuid: null,
        sessionId: 'test-session-id',
        timestamp: new Date(0).toISOString(),
        type: 'system',
        subtype: 'goal_state',
        provenance: 'goal_control',
        cwd: '/test/project',
        version: 'test',
        systemPayload: structuredClone(payload),
      };
    },
  };
}

// 【補足】skipHeadlessLoopSentinel(): headless 実行で loop.md 用の「番兵（sentinel）」cron ジョブが発火したとき、
// 【補足】それを実行せずスキップ（必要ならスケジューラから削除）する関数。削除しないと sessionSize が 0 にならず、
// 【補足】headless 実行が「スケジュール待ち」のまま終わらなくなる。
describe('skipHeadlessLoopSentinel', () => {
  it('deletes a recurring session loop.md sentinel job so sessionSize reaches 0', () => {
    // A recurring SESSION (non-durable) loop.md job left in the scheduler keeps
    // sessionSize > 0, so the headless hold-open never resolves and the run
    // hangs. Skipping the sentinel must delete the job, not just no-op the tick.
    //
    // 日本語
    // スケジューラに残った繰り返し（recurring）のセッション用（非永続 / non-durable）loop.md ジョブは
    // sessionSize > 0 を保ち続けるため、headless の待機が解除されず実行がハングする。
    // 番兵をスキップする際は、その回の実行を何もしないだけでなくジョブ自体を削除しなければならない。
    const scheduler = new CronScheduler();
    const job = scheduler.create('*/5 * * * *', LOOP_SENTINEL_CRON, true);
    expect(scheduler.sessionSize).toBe(1);

    expect(skipHeadlessLoopSentinel(scheduler, job)).toBe(true);

    expect(scheduler.sessionSize).toBe(0);
    expect(scheduler.list()).toHaveLength(0);
  });

  it('also cleans up a recurring session job for the dynamic sentinel', () => {
    // Mirror of the cron case for `<<loop.md-dynamic>>`. skipHeadlessLoopSentinel
    // must route through detectLoopSentinel (which matches BOTH sentinels), not a
    // `=== LOOP_SENTINEL_CRON` comparison — otherwise a dynamic loop.md job would
    // pin sessionSize > 0 and hang the headless run.
    //
    // 日本語
    // cron 版と対になるケースで、`<<loop.md-dynamic>>` 番兵を対象にする。skipHeadlessLoopSentinel は
    // 両方の番兵にマッチする detectLoopSentinel を経由する必要があり、`=== LOOP_SENTINEL_CRON` の
    // 比較だけでは不十分。そうしないと dynamic 版の loop.md ジョブが sessionSize > 0 を固定し、headless 実行がハングする。
    const scheduler = new CronScheduler();
    const job = scheduler.create('*/5 * * * *', LOOP_SENTINEL_DYNAMIC, true);
    expect(scheduler.sessionSize).toBe(1);

    expect(skipHeadlessLoopSentinel(scheduler, job)).toBe(true);

    expect(scheduler.sessionSize).toBe(0);
    expect(scheduler.list()).toHaveLength(0);
  });

  // 【補足】autonomous（自律実行）用の cron / dynamic 番兵ジョブも同様に削除されることを確認する。
  it('also cleans up recurring autonomous sentinel jobs', () => {
    const scheduler = new CronScheduler();
    const cron = scheduler.create(
      '*/5 * * * *',
      AUTONOMOUS_SENTINEL_CRON,
      true,
    );
    const dynamic = scheduler.create(
      '*/5 * * * *',
      AUTONOMOUS_SENTINEL_DYNAMIC,
      true,
    );
    expect(scheduler.sessionSize).toBe(2);

    expect(skipHeadlessLoopSentinel(scheduler, cron)).toBe(true);
    expect(skipHeadlessLoopSentinel(scheduler, dynamic)).toBe(true);

    expect(scheduler.sessionSize).toBe(0);
    expect(scheduler.list()).toHaveLength(0);
  });

  // 【補足】番兵ではない通常ジョブは false を返し、削除しない（通常の cron タスクを誤って消さないため）。
  it('returns false and keeps a non-sentinel job', () => {
    const scheduler = new CronScheduler();
    scheduler.create('*/5 * * * *', 'do real work', true);
    const job = scheduler.list()[0] as CronJob;

    expect(skipHeadlessLoopSentinel(scheduler, job)).toBe(false);

    expect(scheduler.sessionSize).toBe(1);
  });

  it('does not delete a durable sentinel job (it persists for a future session)', () => {
    // Durable jobs live under ~/.qwen and never count toward sessionSize, so
    // they don't pin the run; deleting one would wrongly remove it from disk.
    // 日本語: 永続（durable）ジョブは ~/.qwen 配下に保存され sessionSize には数えられないので実行を引き止めない。
    // 削除するとディスクからも誤って消してしまう。
    const scheduler = new CronScheduler();
    const job = scheduler.create('*/5 * * * *', LOOP_SENTINEL_CRON, true);
    job.durable = true;
    const deleteSpy = vi.spyOn(scheduler, 'delete');

    expect(skipHeadlessLoopSentinel(scheduler, job)).toBe(true);

    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('does not delete a non-recurring sentinel job (one-shot stays in the scheduler)', () => {
    // The deletion branch requires BOTH `recurring && !durable`. A one-shot
    // sentinel job is already removed by the scheduler before it fires, so this
    // guard must NOT delete it — a `!durable`-only guard would wrongly evict it.
    //
    // 日本語
    // 削除する分岐は `recurring && !durable` の両方を満たす場合だけ。一回限り（one-shot）の番兵ジョブは
    // 発火前にスケジューラ側で既に取り除かれているので、このガードで削除してはいけない。
    // `!durable` だけを条件にすると誤って追い出してしまう。
    const scheduler = new CronScheduler();
    const job = scheduler.create('*/5 * * * *', LOOP_SENTINEL_CRON, false);
    const deleteSpy = vi.spyOn(scheduler, 'delete');

    expect(skipHeadlessLoopSentinel(scheduler, job)).toBe(true);

    expect(deleteSpy).not.toHaveBeenCalled();
  });
});

// 【補足】runNonInteractive() 本体のテスト群。beforeEach で Config / LlmClient / 各種レジストリの
// 【補足】モックを毎回作り直し、各テストは必要な部分だけ mockImplementation / mockReturnValue で上書きする。
describe('runNonInteractive', () => {
  let mockConfig: Config;
  let mockSettings: LoadedSettings;
  let mockToolRegistry: ToolRegistry;
  let mockBackgroundTaskRegistry: {
    setNotificationCallback: ReturnType<typeof vi.fn>;
    setRegisterCallback: ReturnType<typeof vi.fn>;
    getAll: ReturnType<typeof vi.fn>;
    hasUnfinalizedTasks: ReturnType<typeof vi.fn>;
    abortAll: ReturnType<typeof vi.fn>;
  };
  let mockWorkflowRunRegistry: {
    setCompletionCallback: ReturnType<typeof vi.fn>;
    setApprovalRequestCallback: ReturnType<typeof vi.fn>;
    hasRunningEntries: ReturnType<typeof vi.fn>;
    list: ReturnType<typeof vi.fn>;
    getHandle: ReturnType<typeof vi.fn>;
    abortAll: ReturnType<typeof vi.fn>;
  };
  let mockMonitorRegistry: {
    setNotificationCallback: ReturnType<typeof vi.fn>;
    setRegisterCallback: ReturnType<typeof vi.fn>;
    getRunning: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    abortAll: ReturnType<typeof vi.fn>;
  };
  let mockCoreExecuteToolCall: Mock;
  let mockShutdownTelemetry: Mock;
  let processStdoutSpy: MockInstance;
  let processStderrSpy: MockInstance;
  let mockLlmClient: {
    sendMessageStream: Mock;
    admitUserPrompt: Mock;
    getChatRecordingService: Mock;
    getChat: Mock;
    stripOrphanedUserEntriesFromHistory: Mock;
    getHistoryToolCallFingerprints: Mock;
    consumePendingMemoryTaskPromises: Mock;
    getPendingMemoryTaskPromises: Mock;
    removePendingMemoryTaskPromises: Mock;
    recordCompletedToolCall: Mock;
    addHistory: Mock;
  };
  let mockGetDebugResponses: Mock;
  let goalRuntime: GoalRuntime;

  beforeEach(async () => {
    // Reset module-level state from any prior test in this file. Without
    // these resets the once-set exit latch parks subsequent JSON-mode
    // handleError tests in the never-resolving promise (5s vitest timeout).
    //
    // 日本語
    // このファイル内の前のテストが残したモジュールレベルの状態をリセットする。これをしないと、
    // 一度だけセットされる終了ラッチ（exit latch）のせいで、後続の JSON モードの handleError テストが
    // 解決しない Promise で止まってしまう（vitest の 5 秒タイムアウトになる）。
    _resetCleanupFunctionsForTest();
    _resetExitLatchForTest();

    mockCoreExecuteToolCall = vi.mocked(executeToolCall);
    runVisionBridgeSpy.mockReset();
    endInteractionSpanSpy.mockReset();
    addAgentOutputMessageAttributesSpy.mockReset();
    getActiveInteractionSpanSpy.mockReset();
    getActiveInteractionSpanSpy.mockReturnValue(interactionSpan);
    mockShutdownTelemetry = vi.mocked(shutdownTelemetry);
    vi.mocked(isTelemetrySdkInitialized).mockReturnValue(true);
    mockGetDebugResponses = vi.fn().mockReturnValue([]);
    goalRuntime = createGoalRuntime({ journal: createGoalJournal() });
    mockGetCommandsForMode.mockImplementation((mode: ExecutionMode) =>
      filterCommandsForMode(mockGetCommands(), mode),
    );
    mockCommandServiceCreate.mockResolvedValue({
      getCommands: mockGetCommands,
      getCommandsForMode: mockGetCommandsForMode,
    });

    // 【補足】stdout / stderr への書き込みを横取りし、出力内容をアサーションで検査できるようにする。
    // 【補足】process.exit は例外を投げるようにして、テスト中に誤ってプロセスが終了するのを防ぐ
    // 【補足】（呼ばれたらテストが失敗するので「exit を使わない経路」も検証できる）。
    processStdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    processStderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code}) called`);
    });

    mockToolRegistry = {
      getTool: vi.fn(),
      getFunctionDeclarations: vi.fn().mockReturnValue([]),
      getAllToolNames: vi.fn().mockReturnValue([]),
      isDeferredAndHidden: vi.fn().mockReturnValue(false),
    } as unknown as ToolRegistry;

    mockBackgroundTaskRegistry = {
      setNotificationCallback: vi.fn(),
      setRegisterCallback: vi.fn(),
      getAll: vi.fn().mockReturnValue([]),
      hasUnfinalizedTasks: vi.fn().mockReturnValue(false),
      abortAll: vi.fn(),
    };

    mockWorkflowRunRegistry = {
      setCompletionCallback: vi.fn(),
      setApprovalRequestCallback: vi.fn(),
      hasRunningEntries: vi.fn().mockReturnValue(false),
      list: vi.fn().mockReturnValue([]),
      getHandle: vi.fn(),
      abortAll: vi.fn(),
    };

    mockMonitorRegistry = {
      setNotificationCallback: vi.fn(),
      setRegisterCallback: vi.fn(),
      getRunning: vi.fn().mockReturnValue([]),
      get: vi.fn().mockReturnValue({ status: 'running' }),
      abortAll: vi.fn(),
    };

    // 【補足】LlmClient（LLM との通信を担うクライアント）のモック。sendMessageStream は各テストで
    // 【補足】async generator（非同期にイベントを順に yield する関数）を差し込み、LLM の応答ストリームを再現する。
    mockLlmClient = {
      sendMessageStream: vi.fn(),
      admitUserPrompt: vi.fn(),
      consumePendingMemoryTaskPromises: vi.fn().mockReturnValue([]),
      getPendingMemoryTaskPromises: vi.fn().mockReturnValue([]),
      removePendingMemoryTaskPromises: vi.fn(),
      recordCompletedToolCall: vi.fn(),
      addHistory: vi.fn(),
      stripOrphanedUserEntriesFromHistory: vi.fn(),
      getChatRecordingService: vi.fn(() => ({
        initialize: vi.fn(),
        recordMessage: vi.fn(),
        recordMessageTokens: vi.fn(),
        recordToolCalls: vi.fn(),
      })),
      getChat: vi.fn(() => ({})),
      getHistoryToolCallFingerprints: vi.fn(() => new Map<string, string>()),
    };

    let currentModel = 'test-model';

    // 【補足】Config のモック。必要なメソッドだけを持つオブジェクトを `as unknown as Config` で型変換している
    // 【補足】（TypeScript の構造的型付けを一時的に回避する書き方。Java のダウンキャストに近い）。
    mockConfig = {
      initialize: vi.fn().mockResolvedValue(undefined),
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getLlmClient: vi.fn().mockReturnValue(mockLlmClient),
      getChatRecordingService: vi.fn().mockReturnValue({
        readActiveTranscriptChain: vi.fn().mockResolvedValue([]),
        flush: vi.fn().mockResolvedValue(undefined),
        finalize: vi.fn().mockResolvedValue(undefined),
      }),
      getToolRegistry: vi.fn().mockReturnValue(mockToolRegistry),
      getMaxSessionTurns: vi.fn().mockReturnValue(10),
      getMaxWallTimeSeconds: vi.fn().mockReturnValue(-1),
      getMaxToolCalls: vi.fn().mockReturnValue(-1),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getTargetDir: vi.fn().mockReturnValue('/test/project'),
      getMcpServers: vi.fn().mockReturnValue(undefined),
      getCliVersion: vi.fn().mockReturnValue('test-version'),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/test/project/.gemini/tmp'),
      },
      getIdeMode: vi.fn().mockReturnValue(false),
      getFullContext: vi.fn().mockReturnValue(false),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getDebugMode: vi.fn().mockReturnValue(false),
      getOutputFormat: vi.fn().mockReturnValue('text'),
      getJsonSchema: vi.fn().mockReturnValue(undefined),
      getFolderTrustFeature: vi.fn().mockReturnValue(false),
      getFolderTrust: vi.fn().mockReturnValue(false),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getIncludePartialMessages: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getModel: vi.fn(() => currentModel),
      setModel: vi.fn(async (model: string) => {
        currentModel = model;
      }),
      getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(false),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      isCronEnabled: vi.fn().mockReturnValue(false),
      getCronScheduler: vi.fn().mockReturnValue(null),
      getTeamManager: vi.fn().mockReturnValue(null),
      onTeamManagerChange: vi.fn(),
      setModelInvocableCommandsProvider: vi.fn(),
      setModelInvocableCommandsExecutor: vi.fn(),
      getAutoSkillEnabled: vi.fn().mockReturnValue(false),
      getDisabledSlashCommands: vi.fn().mockReturnValue([]),
      getGoalRuntime: vi.fn(() => goalRuntime),
      getGoalRuntimeReady: vi.fn(async () => goalRuntime),
      bindGoalTurnHost: vi.fn((host) => goalRuntime.bindHost(host)),
      getBackgroundTaskRegistry: vi
        .fn()
        .mockReturnValue(mockBackgroundTaskRegistry),
      getMonitorRegistry: vi.fn().mockReturnValue(mockMonitorRegistry),
      getWorkflowRunRegistry: vi.fn().mockReturnValue(mockWorkflowRunRegistry),
      // Phase C: headless --resume reads the resumed session + sidecar to
      // restore worktree context. These tests don't exercise resume, so
      // return undefined to short-circuit the helper.
      // 日本語: Phase C: headless の --resume は再開対象セッションとサイドカー（付随ファイル）を読み、
      // worktree のコンテキストを復元する。ここでのテストは resume を扱わないので undefined を返して処理を省略させる。
      getResumedSessionData: vi.fn().mockReturnValue(undefined),
      // Phase D-1: nonInteractiveCli calls this on every prompt to pick
      // up the one-shot startup-worktree notice (set by llm.tsx
      // when --worktree was passed). These tests don't exercise the
      // --worktree flag, so return null to short-circuit injection
      // and let the resume-restore branch run.
      // 日本語: Phase D-1: nonInteractiveCli はプロンプトごとにこれを呼び、起動時 worktree の一回限りの通知
      // （--worktree 指定時に llm.tsx がセット）を取り出す。これらのテストは --worktree を扱わないので
      // null を返して通知の注入を省き、resume 復元の分岐が動くようにする。
      consumePendingStartupWorktreeNotice: vi.fn().mockReturnValue(null),
      loadPausedBackgroundAgents: vi.fn().mockResolvedValue([]),
      consumePendingRecoveredAgentsNotice: vi.fn().mockReturnValue(null),
    } as unknown as Config;

    mockSettings = {
      system: { path: '', settings: {} },
      systemDefaults: { path: '', settings: {} },
      user: { path: '', settings: {} },
      workspace: { path: '', settings: {} },
      errors: [],
      setValue: vi.fn(),
      merged: {
        security: {
          auth: {
            enforcedType: undefined,
          },
        },
      },
      isTrusted: true,
      migratedInMemoryScopes: new Set(),
      forScope: vi.fn(),
      computeMergedSettings: vi.fn(),
    } as unknown as LoadedSettings;

    // 【補足】@ファイル参照（"@path" 構文）の処理をモックし、入力文字列をそのまま 1 つの text パートとして返す。
    const { handleAtCommand } = await import(
      './ui/hooks/atCommandProcessor.js'
    );
    vi.mocked(handleAtCommand).mockImplementation(async ({ query }) => ({
      processedQuery: [{ text: query }],
      shouldProceed: true,
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】bothLoops: 同じテストを「従来ループ」と「Mod ツールフック付き共有ループ（unified agent loop）」の
  // 【補足】2 通りで走らせるためのパラメータ。it.each(bothLoops) で使い、どちらの実装でも同じ挙動になることを保証する。
  const bothLoops = [
    { loop: 'current loop', shared: false },
    { loop: 'shared loop with Mod tool hooks', shared: true },
  ] as const;

  // With Mod tool hooks the shared loop runs each call through
  // `executeToolCall`, which these tests mock.
  // 日本語: Mod ツールフックがある場合、共有ループは各ツール呼び出しを `executeToolCall` 経由で実行する。
  // このテストではその executeToolCall をモックしている。
  function useSharedLoopWithModToolHooks(): void {
    Object.assign(mockConfig, { isUnifiedAgentLoopEnabled: () => true });
    vi.spyOn(ModSession, 'create').mockReturnValue({
      initialize: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      flushOutput: vi.fn().mockResolvedValue(undefined),
      flushLogs: vi.fn(),
      syncSession: vi.fn().mockResolvedValue(undefined),
      hasToolHooks: true,
      toolCall: () => undefined,
      submitPrompt: vi.fn(async (text: string) => ({ text })),
      takeSubmittedPrompt: () => undefined,
      discardSubmittedPrompts: () => {},
      notePersonPrompt: vi.fn(),
    } as unknown as ModSession);
  }

  /**
   * Creates a default mock SessionMetrics object.
   * Can be overridden in individual tests if needed.
   *
   * 日本語
   * デフォルトのモック SessionMetrics オブジェクトを作る。
   * 必要に応じて個々のテストで上書きできる。
   */
  function createMockMetrics(
    overrides?: Partial<SessionMetrics>,
  ): SessionMetrics {
    return {
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: {
          accept: 0,
          reject: 0,
          modify: 0,
          auto_accept: 0,
        },
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
      skills: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        byName: {},
      },
      ...overrides,
    };
  }

  /**
   * Sets up the default mock for uiTelemetryService.getMetrics().
   * Should be called in beforeEach or at the start of tests that need metrics.
   *
   * 日本語
   * uiTelemetryService.getMetrics() のデフォルトモックを設定する。
   * メトリクスが必要なテストでは beforeEach かテストの冒頭で呼ぶこと。
   */
  function setupMetricsMock(overrides?: Partial<SessionMetrics>): void {
    const mockMetrics = createMockMetrics(overrides);
    vi.mocked(uiTelemetryService.getMetrics).mockReturnValue(mockMetrics);
    vi.mocked(uiTelemetryService.getMetricsForSession).mockReturnValue(
      mockMetrics,
    );
  }

  // 【補足】イベント配列を順に yield する async generator を作るヘルパー。LLM のストリーミング応答の代わりに使う。
  async function* createStreamFromEvents(
    events: ServerLlmStreamEvent[],
  ): AsyncGenerator<ServerLlmStreamEvent> {
    for (const event of events) {
      yield event;
    }
  }

  // 【補足】ストリーミング中に SIGINT（Ctrl+C）または予算切れ（budget）で中断されても、
  // 【補足】部分応答・バックグラウンド通知などの終端出力が失われず、stderr 書き込みが失敗しても二重出力や
  // 【補足】終了ラッチの再入が起きないこと、シグナル/abort リスナーが後片付けされることを検証する。
  it.each([
    { reason: 'SIGINT', stderr: 'once' },
    { reason: 'budget', stderr: 'once' },
    { reason: 'SIGINT', stderr: 'always' },
    { reason: 'budget', stderr: 'always' },
    { reason: 'SIGINT', stderr: 'healthy' },
    { reason: 'budget', stderr: 'healthy' },
  ] as const)(
    'preserves terminal output after $reason with stderr=$stderr',
    async ({ reason, stderr }) => {
      setupMetricsMock();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      vi.mocked(mockConfig.getIncludePartialMessages).mockReturnValue(true);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      if (reason === 'budget') {
        vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(1);
      }
      const controller = new AbortController();
      const beforeSigint = process.listeners('SIGINT');
      const beforeSigterm = process.listeners('SIGTERM');
      const beforeStdout = process.stdout.listeners('error');
      const beforeAbort = getEventListeners(controller.signal, 'abort');
      const stderrError = new Error('stderr write failed');
      const exitSentinel = new Error('committed process.exit');
      vi.mocked(process.exit).mockImplementation(() => {
        throw exitSentinel;
      });
      let failedWrites = 0;
      processStderrSpy.mockImplementation(() => {
        if (
          controller.signal.aborted &&
          (stderr === 'always' || (stderr === 'once' && failedWrites === 0))
        ) {
          failedWrites++;
          throw stderrError;
        }
        return true;
      });
      let notifyBackground: Parameters<
        ReturnType<
          Config['getBackgroundTaskRegistry']
        >['setNotificationCallback']
      >[0];
      let notifyMonitor: Parameters<
        ReturnType<Config['getMonitorRegistry']>['setNotificationCallback']
      >[0];
      mockBackgroundTaskRegistry.setNotificationCallback.mockImplementation(
        (callback) => {
          notifyBackground = callback;
        },
      );
      mockMonitorRegistry.setNotificationCallback.mockImplementation(
        (callback) => {
          notifyMonitor = callback;
        },
      );
      mockMonitorRegistry.abortAll.mockImplementation(
        (options?: { notify?: boolean }) => {
          if (options?.notify !== false) {
            notifyMonitor?.('Monitor cancelled', 'Monitor cancelled', {
              monitorId: 'abort-monitor',
              toolUseId: 'monitor-tool',
              status: 'cancelled',
              eventCount: 1,
            });
          }
        },
      );
      mockLlmClient.sendMessageStream.mockImplementation(async function* () {
        yield { type: LlmEventType.Content, value: 'Partial answer' };
        notifyBackground?.('Task completed', 'Task completed', {
          agentId: 'abort-task',
          toolUseId: 'task-tool',
          status: 'completed',
        });
        notifyMonitor?.('Monitor running', 'Monitor running', {
          monitorId: 'abort-monitor',
          toolUseId: 'monitor-tool',
          status: 'running',
          eventCount: 1,
        });
        if (reason === 'SIGINT') {
          process.emit('SIGINT');
        } else {
          await new Promise<void>((resolve) =>
            controller.signal.addEventListener('abort', () => resolve(), {
              once: true,
            }),
          );
        }
        // Resume the actual loop's abort guard after a real partial message.
        // 日本語: 実際の部分メッセージを出した後で、本物のループ側の中断ガード（abort guard）を再開させる。
        yield {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        };
      });
      let settled = false;
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'Abort during streaming',
        'abort-stderr',
        { abortController: controller },
      )
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      try {
        await vi.waitFor(() =>
          expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce(),
        );
        if (reason === 'budget') await vi.advanceTimersByTimeAsync(1_000);
        // A re-entered exit latch must fail this assertion, not Vitest's timeout.
        // 日本語: 終了ラッチが再入した場合は、Vitest のタイムアウトではなくこのアサーションで失敗させる。
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
        const frames = processStdoutSpy.mock.calls.flatMap(
          ([chunk]) => JSON.parse(String(chunk)) as CLIMessage | CLIMessage[],
        );
        expect(frames.filter((frame) => frame.type === 'result')).toEqual([
          expect.objectContaining({ is_error: true }),
        ]);
        expect(
          frames.filter(
            (frame) =>
              frame.type === 'system' && frame.subtype === 'task_notification',
          ),
        ).toEqual([
          expect.objectContaining({
            data: expect.objectContaining({
              task_id: 'abort-task',
              status: 'completed',
            }),
          }),
          expect.objectContaining({
            data: expect.objectContaining({
              task_id: 'abort-monitor',
              status: 'running',
            }),
          }),
          expect.objectContaining({
            data: expect.objectContaining({
              task_id: 'abort-monitor',
              status: 'cancelled',
            }),
          }),
        ]);
        expect(
          frames.filter(
            (frame) =>
              frame.type === 'stream_event' &&
              frame.event.type === 'message_start',
          ),
        ).toHaveLength(1);
        expect(
          frames.filter(
            (frame) =>
              frame.type === 'stream_event' &&
              frame.event.type === 'message_stop',
          ),
        ).toHaveLength(1);
        expect(mockMonitorRegistry.abortAll).toHaveBeenCalledExactlyOnceWith();
        expect(notifyBackground).toBeUndefined();
        expect(notifyMonitor).toBeUndefined();
        if (stderr === 'always') {
          await expect(run).resolves.toBe(stderrError);
          expect(failedWrites).toBe(2);
          expect(process.exit).not.toHaveBeenCalled();
        } else {
          const code = reason === 'budget' ? 55 : 130;
          await expect(run).resolves.toBe(exitSentinel);
          expect(process.exit).toHaveBeenCalledExactlyOnceWith(code);
          expect(failedWrites).toBe(stderr === 'once' ? 1 : 0);
        }
        expect(process.listeners('SIGINT')).toEqual(beforeSigint);
        expect(process.listeners('SIGTERM')).toEqual(beforeSigterm);
        expect(process.stdout.listeners('error')).toEqual(beforeStdout);
        expect(getEventListeners(controller.signal, 'abort')).toEqual(
          beforeAbort,
        );
      } finally {
        vi.useRealTimers();
        // Keep a failed no-reentry assertion from leaking this run's listeners.
        // 日本語: 再入なしのアサーションが失敗しても、この実行で登録したリスナーが他のテストに漏れないようにする。
        for (const listener of process.listeners('SIGINT')) {
          if (!beforeSigint.includes(listener)) process.off('SIGINT', listener);
        }
        for (const listener of process.listeners('SIGTERM')) {
          if (!beforeSigterm.includes(listener))
            process.off('SIGTERM', listener);
        }
        for (const listener of process.stdout.listeners('error')) {
          if (!beforeStdout.includes(listener))
            process.stdout.off('error', listener);
        }
      }
    },
  );

  // 【補足】レビュー用 worktree のリース（一時的な使用権）の後始末が、サンドボックス有無に応じて
  // 【補足】通常のランタイムの範囲に限定されることを確認する。
  it.each([false, true])(
    'scopes review lease cleanup to the ordinary runtime (sandbox=%s)',
    async (sandbox) => {
      setupMetricsMock();
      mockConfig.getShellExecutionSandbox = vi.fn().mockReturnValue(
        sandbox
          ? {
              workspace: '/test/project',
              installation: '/test/installation',
              state: '/test/state',
              filesystem: 'workspace-write',
              network: 'closed',
            }
          : undefined,
      );
      vi.mocked(cleanupReviewWorktreeLeases).mockClear();
      mockLlmClient.sendMessageStream.mockImplementation(async function* () {
        await runExitCleanup();
        yield { type: LlmEventType.Content, value: 'Done' };
      });

      await runNonInteractive(mockConfig, mockSettings, 'Hello', 'test-prompt');

      if (sandbox) {
        expect(cleanupReviewWorktreeLeases).not.toHaveBeenCalled();
      } else {
        expect(cleanupReviewWorktreeLeases).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          promptId: 'test-prompt',
          repositoryRoot: '/test/project',
          gitTimeout: 1_000,
        });
        expect(cleanupReviewWorktreeLeases).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          promptId: 'test-prompt',
          repositoryRoot: '/test/project',
          gitTimeout: undefined,
        });
      }
    },
  );

  // 【補足】`/goal` コマンドの各操作（create/edit/pause/resume/clear 等）について、事前状態と期待結果を表で定義する。
  type GoalControlCase = {
    name: string;
    input: string;
    prepare: 'none' | 'active' | 'paused';
    expectedStatus: 'active' | 'paused' | null;
    expectedObjective?: string;
    expectedWorkers: number;
    expectedText: string;
  };

  const goalControlCases: GoalControlCase[] = [
    {
      name: 'status',
      input: '/goal',
      prepare: 'active',
      expectedStatus: 'active',
      expectedObjective: 'existing goal',
      expectedWorkers: 0,
      expectedText: 'Goal active: existing goal',
    },
    {
      name: 'create',
      input: '/goal ship it',
      prepare: 'none',
      expectedStatus: 'active',
      expectedObjective: 'ship it',
      expectedWorkers: 1,
      expectedText: 'Goal active: ship it',
    },
    {
      name: 'replace',
      input: '/goal set replacement',
      prepare: 'active',
      expectedStatus: 'active',
      expectedObjective: 'replacement',
      expectedWorkers: 1,
      expectedText: 'Goal active: replacement',
    },
    {
      name: 'edit',
      input: '/goal edit revised goal',
      prepare: 'active',
      expectedStatus: 'active',
      expectedObjective: 'revised goal',
      expectedWorkers: 1,
      expectedText: 'Goal active: revised goal',
    },
    {
      name: 'pause',
      input: '/goal pause',
      prepare: 'active',
      expectedStatus: 'paused',
      expectedObjective: 'existing goal',
      expectedWorkers: 0,
      // TEXT prints the reason for every non-active status, so a headless
      // `/goal pause` says why it stopped rather than only that it did.
      // 日本語: TEXT 形式では active 以外のすべての状態で理由を表示する。headless の `/goal pause` で
      // 「止まった」だけでなく「なぜ止まったか」も伝えるため。
      expectedText:
        'Goal paused: existing goal\nReason: Paused with /goal pause.',
    },
    {
      name: 'resume',
      input: '/goal resume',
      prepare: 'paused',
      expectedStatus: 'active',
      expectedObjective: 'existing goal',
      expectedWorkers: 1,
      expectedText: 'Goal active: existing goal',
    },
    {
      name: 'clear',
      input: '/goal clear',
      prepare: 'active',
      expectedStatus: null,
      expectedWorkers: 0,
      expectedText: 'Goal cleared.',
    },
  ];

  // 【補足】テストケースの prepare に応じて、Goal を事前に作成（必要なら一時停止）しておくヘルパー。
  async function prepareGoalState(
    preparation: GoalControlCase['prepare'],
  ): Promise<void> {
    if (preparation === 'none') return;
    const created = await goalRuntime.dispatch({
      action: 'create',
      objective: 'existing goal',
    });
    if (preparation === 'paused') {
      await goalRuntime.dispatch({
        action: 'pause',
        expectedGoalId: created.snapshot.goal!.goalId,
        expectedRevision: created.snapshot.goal!.revision,
      });
    }
  }

  // 【補足】Retry（再試行）で破棄された試行中のツール呼び出しを修復し、採用された試行のツールだけを実行することを、
  // 【補足】JSON / STREAM_JSON と drain（保留の取り出し）有無の組み合わせで確認する。二重実行防止が目的。
  it.each([
    [OutputFormat.JSON, false],
    [OutputFormat.JSON, true],
    [OutputFormat.STREAM_JSON, false],
    [OutputFormat.STREAM_JSON, true],
  ] as const)(
    'repairs discarded Retry tools and executes only the accepted attempt in %s (drain=%s)',
    async (format, drain) => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      setupMetricsMock();
      const finished: ServerLlmStreamEvent = {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
      };
      if (drain) {
        mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
          if (cb)
            cb(
              'Monitor ready',
              '<task-notification>ready</task-notification>',
              {
                monitorId: 'mon_retry',
                toolUseId: 'tool_monitor',
                status: 'running',
                eventCount: 1,
              },
            );
        });
        mockLlmClient.sendMessageStream.mockReturnValueOnce(
          createStreamFromEvents([finished]),
        );
      }
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'abandoned attempt' },
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'discarded-tool',
                name: 'test-tool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'retry-tools',
              },
            },
            {
              type: LlmEventType.Retry,
              retryInfo: {
                attempt: 1,
                maxRetries: 10,
                delayMs: 60_000,
                skipDelay: vi.fn(),
                ...(drain ? { message: 'Too many requests' } : {}),
              },
            },
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'kept-tool',
                name: 'test-tool',
                args: { accepted: true },
                isClientInitiated: false,
                prompt_id: 'retry-tools',
              },
            },
            { type: LlmEventType.Content, value: 'accepted attempt' },
            finished,
          ]),
        )
        .mockImplementation(() => createStreamFromEvents([finished]));
      mockCoreExecuteToolCall.mockResolvedValue({
        callId: 'kept-tool',
        responseParts: [{ text: 'accepted tool execution' }],
        resultDisplay: 'accepted',
        error: undefined,
        errorType: undefined,
        executionStatus: 'success',
      });
      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'test',
        'retry-tools',
      );
      expect(exitCode).toBe(0);
      expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
      expect(mockCoreExecuteToolCall.mock.calls[0][1]).toMatchObject({
        callId: 'kept-tool',
        args: { accepted: true },
      });
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(
        drain ? 3 : 2,
      );
      expect(processStderrSpy).toHaveBeenCalledWith(
        `Retrying in 60s (attempt 1/10)${drain ? ': Too many requests' : ''}\n`,
      );

      const stdout = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      const messages =
        format === OutputFormat.JSON
          ? JSON.parse(stdout)
          : stdout
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
      const blocks = messages.flatMap(
        (message: { message?: { content?: unknown[] } }) =>
          message.message?.content ?? [],
      ) as Array<{ type?: string; id?: string; tool_use_id?: string }>;
      const discardedUses = blocks.filter(
        (block) => block.type === 'tool_use' && block.id === 'discarded-tool',
      );
      const discardedResults = blocks.filter(
        (block) =>
          block.type === 'tool_result' &&
          block.tool_use_id === 'discarded-tool',
      );
      if (format === OutputFormat.JSON) {
        expect(discardedUses).toEqual([]);
        expect(discardedResults).toEqual([]);
        expect(stdout).not.toContain('abandoned attempt');
      } else {
        expect(discardedUses).toHaveLength(1);
        expect(discardedResults).toHaveLength(1);
        const discardedUseFrame = messages.findIndex(
          (message: {
            type?: string;
            message?: { content?: Array<{ type?: string; id?: string }> };
          }) =>
            message.type === 'assistant' &&
            message.message?.content?.some(
              (block) =>
                block.type === 'tool_use' && block.id === 'discarded-tool',
            ),
        );
        const discardedResultFrame = messages.findIndex(
          (message: {
            message?: {
              content?: Array<{ type?: string; tool_use_id?: string }>;
            };
          }) =>
            message.message?.content?.some(
              (block) =>
                block.type === 'tool_result' &&
                block.tool_use_id === 'discarded-tool',
            ),
        );
        expect(discardedUseFrame).toBeGreaterThanOrEqual(0);
        expect(discardedResultFrame).toBeGreaterThan(discardedUseFrame);
      }
      expect(stdout).toContain('accepted attempt');
      expect(blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'tool_use', id: 'kept-tool' }),
          expect.objectContaining({
            type: 'tool_result',
            tool_use_id: 'kept-tool',
          }),
        ]),
      );
    },
  );

  // 【補足】継続ターンで Retry が起きても、既にユーザーへ届けたテキストが失われないことを JSON / STREAM_JSON × drain 有無で確認する。
  it.each([
    [OutputFormat.JSON, false],
    [OutputFormat.JSON, true],
    [OutputFormat.STREAM_JSON, false],
    [OutputFormat.STREAM_JSON, true],
  ] as const)(
    'preserves delivered text across a continuation Retry in %s (drain=%s)',
    async (format, drain) => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      if (format === OutputFormat.STREAM_JSON) {
        vi.mocked(mockConfig.getIncludePartialMessages).mockReturnValue(true);
      }
      setupMetricsMock();
      const finished: ServerLlmStreamEvent = {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
      };
      if (drain) {
        mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
          cb?.(
            'Monitor ready',
            '<task-notification>ready</task-notification>',
            {
              monitorId: 'mon_continuation',
              toolUseId: 'tool_monitor',
              status: 'running',
              eventCount: 1,
            },
          );
        });
        mockLlmClient.sendMessageStream.mockReturnValueOnce(
          createStreamFromEvents([finished]),
        );
      }
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'prefix ' },
          { type: LlmEventType.Retry, isContinuation: true },
          { type: LlmEventType.Content, value: 'suffix' },
          finished,
        ]),
      );

      await expect(
        runNonInteractive(mockConfig, mockSettings, 'test', 'continuation'),
      ).resolves.toBe(0);

      expect(mockCoreExecuteToolCall).not.toHaveBeenCalled();
      const stdout = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      const messages =
        format === OutputFormat.JSON
          ? JSON.parse(stdout)
          : stdout
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
      expect(JSON.stringify(messages)).toContain('prefix suffix');
      if (format === OutputFormat.STREAM_JSON) {
        const assistantMessages = messages.filter(
          (message: { type?: string; message?: { content?: unknown[] } }) =>
            message.type === 'assistant' &&
            message.message?.content?.some(
              (block: { type?: string }) => block.type === 'text',
            ),
        );
        expect(assistantMessages).toHaveLength(1);
        expect(
          messages.find(
            (message: { type?: string }) => message.type === 'result',
          )?.result,
        ).toContain('prefix suffix');
      }
    },
  );

  // 【補足】回復用の保留ツールを破棄しても、継続して出力されたテキストは保持されることを確認する。
  it.each([OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'preserves continuation text while discarding a pending recovery tool in %s',
    async (format) => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      setupMetricsMock();
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'prefix-answer ' },
          {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'recovery-tool',
              name: 'test-tool',
              args: {},
              isClientInitiated: false,
              prompt_id: 'continuation-tool',
            },
          },
          { type: LlmEventType.Retry, isContinuation: true },
          { type: LlmEventType.Content, value: 'suffix' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
          },
        ]),
      );

      await expect(
        runNonInteractive(
          mockConfig,
          mockSettings,
          'test',
          'continuation-tool',
        ),
      ).resolves.toBe(0);

      expect(mockCoreExecuteToolCall).not.toHaveBeenCalled();
      const stdout = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      const messages =
        format === OutputFormat.JSON
          ? JSON.parse(stdout)
          : stdout
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
      const assistantText = messages
        .filter((message: { type?: string }) => message.type === 'assistant')
        .flatMap(
          (message: { message?: { content?: Array<{ text?: string }> } }) =>
            message.message?.content ?? [],
        )
        .map((block: { text?: string }) => block.text ?? '')
        .join('');
      expect(assistantText).toContain('prefix-answer suffix');
      if (format === OutputFormat.JSON) {
        expect(JSON.stringify(messages)).not.toContain('recovery-tool');
      } else {
        const useFrame = messages.findIndex(
          (message: {
            type?: string;
            message?: { content?: Array<{ type?: string; id?: string }> };
          }) =>
            message.type === 'assistant' &&
            message.message?.content?.some(
              (block) =>
                block.type === 'tool_use' && block.id === 'recovery-tool',
            ),
        );
        const resultFrame = messages.findIndex(
          (message: {
            message?: {
              content?: Array<{ type?: string; tool_use_id?: string }>;
            };
          }) =>
            message.message?.content?.some(
              (block) =>
                block.type === 'tool_result' &&
                block.tool_use_id === 'recovery-tool',
            ),
        );
        expect(useFrame).toBeGreaterThanOrEqual(0);
        expect(resultFrame).toBeGreaterThan(useFrame);
      }
    },
  );

  // 【補足】drain 試行中にモデルのフォールバック（別モデルへの切り替え）が起きても、破棄されたツールが修復されることを確認する。
  it('repairs a discarded tool when a drain attempt falls back models', async () => {
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    const finished: ServerLlmStreamEvent = {
      type: LlmEventType.Finished,
      value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
    };
    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      cb?.('Monitor ready', '<task-notification>ready</task-notification>', {
        monitorId: 'mon_fallback',
        toolUseId: 'tool_monitor',
        status: 'running',
        eventCount: 1,
      });
    });
    const request = (callId: string): ServerLlmStreamEvent => ({
      type: LlmEventType.ToolCallRequest,
      value: {
        callId,
        name: 'test-tool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'fallback-tools',
      },
    });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents([finished]))
      .mockReturnValueOnce(
        createStreamFromEvents([
          request('discarded-tool'),
          {
            type: LlmEventType.ModelFallback,
            fromModel: 'primary',
            toModel: 'fallback',
            fallbackIndex: 0,
          },
          request('kept-tool'),
          finished,
        ]),
      )
      .mockReturnValueOnce(createStreamFromEvents([finished]));
    mockCoreExecuteToolCall.mockResolvedValue({
      callId: 'kept-tool',
      responseParts: [{ text: 'accepted' }],
      resultDisplay: 'accepted',
      error: undefined,
      errorType: undefined,
      executionStatus: 'success',
    });

    await expect(
      runNonInteractive(mockConfig, mockSettings, 'test', 'fallback-tools'),
    ).resolves.toBe(0);

    expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
    expect(mockCoreExecuteToolCall.mock.calls[0][1]).toMatchObject({
      callId: 'kept-tool',
    });
    const messages = JSON.parse(
      processStdoutSpy.mock.calls.map((call) => String(call[0])).join(''),
    );
    expect(JSON.stringify(messages)).not.toContain('discarded-tool');
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'system',
          subtype: 'model_fallback',
        }),
      ]),
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      'Falling back from primary to fallback (1 buffered tool call(s) discarded).\n',
    );
  });

  // 【補足】JSON 出力で試行がリセットされるたびに、モデルフォールバックの記録が消えずにすべて残ることを確認する。
  it('retains every model fallback marker across repeated JSON attempt resets', async () => {
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'abandoned primary' },
        {
          type: LlmEventType.ModelFallback,
          fromModel: 'primary',
          toModel: 'fallback-a',
          fallbackIndex: 0,
        },
        { type: LlmEventType.Content, value: 'abandoned fallback-a' },
        {
          type: LlmEventType.ModelFallback,
          fromModel: 'fallback-a',
          toModel: 'fallback-b',
          fallbackIndex: 1,
        },
        { type: LlmEventType.Content, value: 'final answer' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ]),
    );

    await expect(
      runNonInteractive(mockConfig, mockSettings, 'test', 'two-fallbacks'),
    ).resolves.toBe(0);

    const messages = JSON.parse(
      processStdoutSpy.mock.calls.map((call) => String(call[0])).join(''),
    );
    const fallbacks = messages.filter(
      (message: { type?: string; subtype?: string }) =>
        message.type === 'system' && message.subtype === 'model_fallback',
    );
    expect(fallbacks).toHaveLength(2);
    expect(
      messages.filter(
        (message: { type?: string; subtype?: string }) =>
          message.type === 'system' && message.subtype === 'retry',
      ),
    ).toHaveLength(2);
    expect(fallbacks).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          fromModel: 'primary',
          toModel: 'fallback-a',
        }),
      }),
      expect.objectContaining({
        data: expect.objectContaining({
          fromModel: 'fallback-a',
          toModel: 'fallback-b',
        }),
      }),
    ]);
    const output = JSON.stringify(messages);
    expect(output).not.toContain('abandoned primary');
    expect(output).not.toContain('abandoned fallback-a');
    expect(output).toContain('final answer');
  });

  // 【補足】単なる Retry イベントに対しても、構造化出力に再試行を示すマーカーが出ることを確認する。
  it.each([OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'emits a structured marker for a bare Retry in %s',
    async (format) => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      setupMetricsMock();
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'abandoned answer' },
          { type: LlmEventType.Retry },
          { type: LlmEventType.Content, value: 'final answer' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 1 },
            },
          },
        ]),
      );

      await expect(
        runNonInteractive(mockConfig, mockSettings, 'test', 'bare-retry'),
      ).resolves.toBe(0);

      const stdout = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      const messages =
        format === OutputFormat.JSON
          ? JSON.parse(stdout)
          : stdout
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'system',
            subtype: 'retry',
            data: expect.objectContaining({
              discardedToolCalls: 0,
              preserveText: false,
            }),
          }),
        ]),
      );
      const stderr = processStderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      expect(stderr).toContain(
        'Retrying provider attempt (0 buffered tool call(s) discarded).',
      );
      expect(stderr).not.toContain('undefined');
    },
  );

  // 【補足】Retry イベントの分類情報（スカラー値）が構造化出力に含まれることを確認する。
  it.each([OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'surfaces retry classification scalars on a bare Retry in %s',
    async (format) => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      setupMetricsMock();
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'abandoned answer' },
          {
            type: LlmEventType.Retry,
            retryDiagnostics: {
              kind: 'transport',
              reason: 'transport-error',
              transportCode: 'UND_ERR_SOCKET',
            },
          },
          { type: LlmEventType.Content, value: 'final answer' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 1 },
            },
          },
        ]),
      );

      await expect(
        runNonInteractive(
          mockConfig,
          mockSettings,
          'test',
          'retry-diagnostics',
        ),
      ).resolves.toBe(0);

      const stderr = processStderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      expect(stderr).toContain(
        'Retrying provider attempt (0 buffered tool call(s) discarded) ' +
          '[kind=transport, reason=transport-error, transportCode=UND_ERR_SOCKET].',
      );
      expect(stderr).not.toContain('undefined');
    },
  );

  // 【補足】Goal ワーカーのターンが即座に完了したことにするヘルパー（finishTurn を無効化し、空の Finished だけ返す）。
  function mockFinishedGoalWorker(): void {
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);
    mockLlmClient.sendMessageStream.mockImplementation(() =>
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 0 },
          },
        },
      ]),
    );
  }

  // 【補足】headless で入力された `/goal ...` コマンドが、通常のモデル入力として送られる前に処理されることを確認する。
  it.each(goalControlCases)(
    'handles plain Goal $name before ordinary model input',
    async (testCase) => {
      setupMetricsMock();
      mockGetCommands.mockReturnValue([goalCommand]);
      await prepareGoalState(testCase.prepare);
      mockFinishedGoalWorker();

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        testCase.input,
        `goal-plain-${testCase.name}`,
      );

      expect(exitCode).toBe(0);
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(
        testCase.expectedWorkers,
      );
      expect(processStdoutSpy).toHaveBeenCalledWith(
        `${testCase.expectedText}\n`,
      );
      expect(goalRuntime.getSnapshot()).toMatchObject({
        goal:
          testCase.expectedStatus === null
            ? null
            : {
                status: testCase.expectedStatus,
                objective: testCase.expectedObjective,
              },
      });
    },
  );

  // `goalCommand` degrades a persistence-unavailable `status`/`clear` into a
  // successful empty snapshot. The headless consumer then re-requests the
  // very runtime that just failed, so without swallowing that rejection the
  // degradation is defeated in this mode only (interactive and ACP were fine).
  //
  // 日本語
  // `goalCommand` は永続化が使えない場合の `status` / `clear` を「成功した空のスナップショット」に格下げ（degrade）する。
  // しかし headless 側はその直後に失敗したばかりのランタイムを再要求するため、その reject を握りつぶさないと
  // このモードでだけ格下げが無効になってしまう（対話モードと ACP では問題なかった）。
  it.each([
    { input: '/goal', expectedText: 'No Goal is set.' },
    { input: '/goal clear', expectedText: 'Goal cleared.' },
  ])(
    'answers $input from the degraded snapshot when goals cannot be persisted',
    async ({ input, expectedText }) => {
      setupMetricsMock();
      mockGetCommands.mockReturnValue([goalCommand]);
      mockConfig.getChatRecordingService.mockReturnValue(undefined);
      mockConfig.getGoalRuntimeReady = vi.fn(async () => {
        throw new GoalPersistenceUnavailableError('chat recording is disabled');
      });

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        input,
        `goal-degraded-${input}`,
      );

      expect(exitCode).toBe(0);
      expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
      expect(processStdoutSpy).toHaveBeenCalledWith(`${expectedText}\n`);
    },
  );

  // 【補足】本当に永続化を必要とする Goal 操作は、永続化不可のときにきちんと失敗することを確認する。
  it('still fails a Goal operation that genuinely needs persistence', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    mockConfig.getGoalRuntimeReady = vi.fn(async () => {
      throw new GoalPersistenceUnavailableError('chat recording is disabled');
    });

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal ship it',
      'goal-degraded-set',
    );

    expect(exitCode).toBe(1);
    expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
  });

  // 【補足】Core が予約した許可証（permit: goalId / revision / turnId）をそのまま使って Goal を再開することを確認する。
  it('runs resume with the exact permit scheduled by Core', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    mockToolRegistry.getAllToolNames.mockReturnValue([
      'tool_search',
      'tool_call',
    ]);
    await prepareGoalState('paused');
    mockFinishedGoalWorker();
    const abortController = new AbortController();

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-resume-exact',
      { abortController },
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    const [parts, , , options] = mockLlmClient.sendMessageStream.mock.calls[0]!;
    expect(parts[0]?.text).toContain('Continue working on the active Goal.');
    expect(parts[0]?.text).toContain('In Direct mode:');
    expect(parts[0]?.text).not.toContain('In Code Mode, discover');
    expect(parts[0]?.text).toContain(
      `<goal_runtime_data>\n{"goalId":"${options.goalPermit.goalId}","revision":${options.goalPermit.revision},"objective":"existing goal"}\n</goal_runtime_data>`,
    );
    expect(parts[0]?.text).toContain('contains no new real user input');
    expect(parts[0]?.text).toContain('not evidence that the user supplied it');
    expect(options).toMatchObject({
      type: SendMessageType.Goal,
      goalOrigin: 'runtime',
      goalTurnKey: expect.stringMatching(/^goal-runtime:/),
      goalPermit: {
        goalId: expect.any(String),
        revision: expect.any(Number),
        turnId: expect.any(String),
      },
    });
    expect(options.goalTurnKey).toBe(
      `goal-runtime:${options.goalPermit.turnId}`,
    );
    expect(options.goalSignal).toBeInstanceOf(AbortSignal);
    expect(options.getInterruptedGoalPauseReason()).toBe(
      GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
    );
    expect(
      options.getInterruptedGoalPauseReason({ failure: '503 upstream down' }),
    ).toBe(goalPauseReasonForHeadlessFailure('503 upstream down'));
    abortController.abort();
    expect(options.getInterruptedGoalPauseReason()).toBe(
      GOAL_PAUSE_REASON_USER_INTERRUPT,
    );
  });

  // 【補足】検証役（verifier）からのフィードバックが、予約された Goal 継続プロンプトに含まれることを確認する。
  it('includes verifier feedback in a scheduled Goal continuation', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    mockFinishedGoalWorker();
    vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((host) =>
      goalRuntime.bindHost({
        startGoalTurn: (input) =>
          host.startGoalTurn({
            ...input,
            verifierFeedback: 'Need independent evidence',
          }),
        preemptGoalTurn: (reason) => host.preemptGoalTurn(reason),
      }),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-runtime-feedback',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    const [parts] = mockLlmClient.sendMessageStream.mock.calls[0]!;
    expect(parts[0]?.text).toContain(
      'Verifier feedback: Need independent evidence',
    );
  });

  it('carries the spend figures into a scheduled Goal continuation', async () => {
    // The host copies `usage` onto its own turn record. The field is optional
    // on both sides, so a dropped copy typechecks and costs the prompt its
    // budget line on this host alone.
    //
    // 日本語
    // ホストは `usage`（消費量）を自身のターン記録にコピーする。このフィールドは双方で省略可能（optional）なので、
    // コピーし忘れても型チェックは通ってしまい、このホストでだけプロンプトから予算行が消える。それを検出するためのテスト。
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    mockFinishedGoalWorker();
    vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((host) =>
      goalRuntime.bindHost({
        startGoalTurn: (input) =>
          host.startGoalTurn({
            ...input,
            usage: { tokensUsed: 1_234, tokenBudget: 30_000_000, turnCount: 4 },
          }),
        preemptGoalTurn: (reason) => host.preemptGoalTurn(reason),
      }),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-runtime-usage',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    const [parts] = mockLlmClient.sendMessageStream.mock.calls[0]!;
    expect(parts[0]?.text).toContain(
      'Budget: 1,234 of 30,000,000 tokens used, 29,998,766 remaining; 4 Goal turns finished.',
    );
  });

  // 【補足】Goal の目的（objective）が更新されたという通知が、次の Goal 継続プロンプトに含まれることを確認する。
  it('carries the objective-updated notice into a scheduled Goal continuation', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    mockFinishedGoalWorker();
    const deliveredSpy = vi.spyOn(goalRuntime, 'markTurnDelivered');
    vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((host) =>
      goalRuntime.bindHost({
        startGoalTurn: (input) =>
          host.startGoalTurn({
            ...input,
            objectiveUpdated: true,
          }),
        preemptGoalTurn: (reason) => host.preemptGoalTurn(reason),
      }),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-runtime-notice',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    const [parts, , , options] = mockLlmClient.sendMessageStream.mock.calls[0]!;
    expect(parts[0]?.text).toContain(
      'The Goal objective changed since your last turn',
    );
    expect(deliveredSpy).toHaveBeenCalledWith(options.goalTurnKey);
  });

  it('marks a follow-up continuation delivered when the finished turn schedules it', async () => {
    // The first segment finishes through the real runtime, which schedules
    // the next continuation into the headless queue; the promotion site has
    // to mark that turn delivered before its prompt goes out, or a later
    // fail-closed settle would roll its announcement back and re-fire the
    // notice.
    //
    // 日本語
    // 最初のセグメントは本物のランタイムを通って完了し、ランタイムが次の継続ターンを headless のキューに予約する。
    // 昇格（promotion）箇所では、そのターンのプロンプトを送る前に「配信済み（delivered）」と記録しなければならない。
    // そうしないと、後でフェイルクローズ（fail-closed）の確定処理がその告知を巻き戻し、通知が再送されてしまう。
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    const realFinishTurn = goalRuntime.finishTurn.bind(goalRuntime);
    const finishTurn = vi
      .spyOn(goalRuntime, 'finishTurn')
      .mockImplementationOnce(realFinishTurn)
      .mockResolvedValue(undefined);
    mockLlmClient.sendMessageStream.mockImplementation(() =>
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 0 },
          },
        },
      ]),
    );
    const deliveredSpy = vi.spyOn(goalRuntime, 'markTurnDelivered');

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-runtime-promoted',
    );

    expect(finishTurn).toHaveBeenCalledTimes(2);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    const sentKeys = mockLlmClient.sendMessageStream.mock.calls.map(
      (call) => call[3].goalTurnKey,
    );
    expect(sentKeys[1]).not.toBe(sentKeys[0]);
    expect(deliveredSpy.mock.calls.map((call) => call[0])).toEqual(sentKeys);
    // The promoted turn was marked before its prompt was sent.
    // 日本語: 昇格したターンは、プロンプト送信前に配信済みとして記録されている。
    expect(deliveredSpy.mock.invocationCallOrder[1]!).toBeLessThan(
      mockLlmClient.sendMessageStream.mock.invocationCallOrder[1]!,
    );
  });

  it('marks a follow-up continuation delivered after a tool-terminated segment', async () => {
    // Same promotion, other branch: the first segment ends because a tool
    // result terminated the turn (an update_goal proposal), and the real
    // runtime schedules the next continuation from there.
    //
    // 日本語
    // 同じ昇格処理の別分岐: 最初のセグメントがツール結果によってターン終了した場合（update_goal の提案）で、
    // 本物のランタイムがそこから次の継続ターンを予約する。
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    const realFinishTurn = goalRuntime.finishTurn.bind(goalRuntime);
    const finishTurn = vi
      .spyOn(goalRuntime, 'finishTurn')
      .mockImplementationOnce(realFinishTurn)
      .mockResolvedValue(undefined);
    mockCoreExecuteToolCall.mockResolvedValue({
      callId: 'update-goal-promoted',
      responseParts: [{ text: 'proposal recorded' }],
      resultDisplay: 'proposal recorded',
      error: undefined,
      errorType: undefined,
      terminateTurn: true,
    });
    const finished = () =>
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 0 },
          },
        },
      ]);
    mockLlmClient.sendMessageStream
      .mockImplementationOnce(
        (
          _parts: Part[],
          _signal: AbortSignal,
          _promptId: string,
          sendOptions: { goalPermit?: GoalTurnPermit },
        ) =>
          createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'update-goal-promoted',
                name: 'update_goal',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-runtime-promoted-tool',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]),
      )
      .mockImplementation(finished);
    const deliveredSpy = vi.spyOn(goalRuntime, 'markTurnDelivered');

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-runtime-promoted-tool',
    );

    expect(finishTurn).toHaveBeenCalledTimes(2);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    const sentKeys = mockLlmClient.sendMessageStream.mock.calls.map(
      (call) => call[3].goalTurnKey,
    );
    expect(sentKeys[1]).not.toBe(sentKeys[0]);
    expect(deliveredSpy.mock.calls.map((call) => call[0])).toEqual(sentKeys);
    expect(deliveredSpy.mock.invocationCallOrder[1]!).toBeLessThan(
      mockLlmClient.sendMessageStream.mock.invocationCallOrder[1]!,
    );
  });

  // 【補足】予算を使い切った Goal 継続では、作業を締めくくる「wind-down（引き継ぎ）」文面が表示されることを確認する。
  it('renders the wind-down hand-off on a budget-spent Goal continuation', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    mockFinishedGoalWorker();
    vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((host) =>
      goalRuntime.bindHost({
        startGoalTurn: (input) =>
          host.startGoalTurn({ ...input, windDown: true }),
        preemptGoalTurn: (reason) => host.preemptGoalTurn(reason),
      }),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-runtime-wind-down',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    const [parts] = mockLlmClient.sendMessageStream.mock.calls[0]!;
    expect(parts[0]?.text).toContain(
      'An autonomous budget for this Goal window is spent',
    );
  });

  // 【補足】ツール結果を返す継続（ToolResult continuation）の間も、Goal の許可証（permit）が変わらず保持されることを確認する。
  it('keeps the exact Goal permit through a ToolResult continuation', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'tool response' }],
    });
    let requestCount = 0;
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) => {
        requestCount += 1;
        if (requestCount === 1) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'goal-tool-1',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-resume-tool-result',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        return createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 0 },
            },
          },
        ]);
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-resume-tool-result',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    const firstOptions = mockLlmClient.sendMessageStream.mock.calls[0]![3];
    const secondOptions = mockLlmClient.sendMessageStream.mock.calls[1]![3];
    expect(secondOptions).toMatchObject({
      type: SendMessageType.ToolResult,
      goalPermit: firstOptions.goalPermit,
      goalTurnKey: firstOptions.goalTurnKey,
      goalOrigin: 'runtime',
    });
    expect(secondOptions.goalSignal).toBe(firstOptions.goalSignal);
  });

  // 【補足】チームメイト（teammate: 並行して動く別エージェント）からのメッセージが Goal のツール継続に合流したとき、
  // 【補足】チームメイト用の呼び出しが開始されることを確認する。
  it('starts a teammate invocation when a message joins a Goal tool continuation', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);

    let leaderMessageCallback: ((formatted: string) => void) | null = null;
    const teamEvents = new EventEmitter();
    const teamManager = {
      setLeaderMessageCallback: vi.fn(
        (callback: ((formatted: string) => void) | null) => {
          leaderMessageCallback = callback;
        },
      ),
      getEventEmitter: () => teamEvents,
      hasActiveTeammates: () => false,
      drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(mockConfig.getTeamManager).mockReturnValue(teamManager as never);

    mockCoreExecuteToolCall.mockImplementation(async () => {
      leaderMessageCallback?.('Teammate finished the delegated task.');
      return {
        responseParts: [{ text: 'tool response' }],
      };
    });
    let requestCount = 0;
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) => {
        requestCount += 1;
        if (requestCount === 1) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'goal-tool-with-teammate',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-teammate-handoff',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        return createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 0 },
            },
          },
        ]);
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-teammate-handoff',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    const firstOptions = mockLlmClient.sendMessageStream.mock.calls[0]![3];
    const [, , secondPromptId, secondOptions] =
      mockLlmClient.sendMessageStream.mock.calls[1]!;
    expect(secondPromptId).toBe('goal-teammate-handoff/teammate/2');
    expect(secondOptions).toMatchObject({
      type: SendMessageType.Teammate,
      goalPermit: firstOptions.goalPermit,
      goalTurnKey: firstOptions.goalTurnKey,
      goalOrigin: 'runtime',
    });
    expect(endInteractionSpanSpy).toHaveBeenCalledWith('ok', {
      promptId: 'goal-teammate-handoff',
    });
    expect(endInteractionSpanSpy.mock.invocationCallOrder[0]).toBeLessThan(
      mockLlmClient.sendMessageStream.mock.invocationCallOrder[1]!,
    );
  });

  // 【補足】チームメイトのターン後に Goal 継続へ戻るとき、プロンプト ID がベース ID に戻ることを確認する（R8-F2 はレビュー指摘番号）。
  // 【補足】プロンプト ID は「ledger（ターンごとの記録台帳）」の識別に使われるため、誤った ID だと記録から漏れる。
  it('restores the base prompt id for a Goal continuation after a teammate turn (R8-F2)', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);

    let leaderMessageCallback: ((formatted: string) => void) | null = null;
    const teamEvents = new EventEmitter();
    const teamManager = {
      setLeaderMessageCallback: vi.fn(
        (callback: ((formatted: string) => void) | null) => {
          leaderMessageCallback = callback;
        },
      ),
      getEventEmitter: () => teamEvents,
      hasActiveTeammates: () => false,
      drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(mockConfig.getTeamManager).mockReturnValue(teamManager as never);

    let host: Parameters<typeof goalRuntime.bindHost>[0] | undefined;
    vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((bound) => {
      host = bound;
      return goalRuntime.bindHost(bound);
    });

    mockCoreExecuteToolCall.mockImplementation(async () => {
      // A teammate message joins the Goal tool continuation, and the runtime
      // queues a follow-up Goal segment that runs after the teammate turn.
      // 日本語: チームメイトのメッセージが Goal のツール継続に合流し、ランタイムはチームメイトのターンの後に
      // 実行される Goal の後続セグメントをキューに積む。
      leaderMessageCallback?.('Teammate finished the delegated task.');
      const goal = goalRuntime.getSnapshot().goal!;
      await host!.startGoalTurn({
        permit: {
          goalId: goal.goalId,
          revision: goal.revision,
          turnId: 'goal-f2-next',
        },
        continuationContext: 'continue after the teammate handoff',
      });
      return { responseParts: [{ text: 'tool response' }] };
    });

    let requestCount = 0;
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) => {
        requestCount += 1;
        if (requestCount === 1) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'goal-f2-tool',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-f2',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        return createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
          },
        ]);
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-f2',
    );

    const calls = mockLlmClient.sendMessageStream.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(3);
    const [, , firstPromptId] = calls[0]!;
    const [, , secondPromptId, secondOptions] = calls[1]!;
    const [, , thirdPromptId, thirdOptions] = calls[2]!;
    expect(firstPromptId).toBe('goal-f2');
    expect(secondPromptId).toBe('goal-f2/teammate/2');
    expect(secondOptions).toMatchObject({ type: SendMessageType.Teammate });
    // The follow-up Goal segment must restore the base id, not inherit the
    // teammate turn's registered id (which would drop it from the ledger for
    // the rest of the run).
    // 日本語: Goal の後続セグメントはベース ID を復元しなければならない。チームメイトのターンで登録された ID を
    // 引き継ぐと、その後の実行中ずっと ledger から外れてしまう。
    expect(thirdPromptId).toBe('goal-f2');
    expect(thirdOptions).toMatchObject({ type: SendMessageType.Goal });
  });

  // 【補足】ランタイム起点の Goal 実行は、ベースのプロンプト ID を保ちつつも、毎回新しい ledger ターンを開くことを確認する（R10-4）。
  it('opens a fresh ledger turn for a runtime Goal run while keeping the base prompt id (R10-4)', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);

    let leaderMessageCallback: ((formatted: string) => void) | null = null;
    const teamEvents = new EventEmitter();
    const teamManager = {
      setLeaderMessageCallback: vi.fn(
        (callback: ((formatted: string) => void) | null) => {
          leaderMessageCallback = callback;
        },
      ),
      getEventEmitter: () => teamEvents,
      hasActiveTeammates: () => false,
      drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(mockConfig.getTeamManager).mockReturnValue(teamManager as never);

    let host: Parameters<typeof goalRuntime.bindHost>[0] | undefined;
    vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((bound) => {
      host = bound;
      return goalRuntime.bindHost(bound);
    });

    mockCoreExecuteToolCall.mockImplementation(async () => {
      leaderMessageCallback?.('Teammate finished the delegated task.');
      const goal = goalRuntime.getSnapshot().goal!;
      await host!.startGoalTurn({
        permit: {
          goalId: goal.goalId,
          revision: goal.revision,
          turnId: 'goal-ledger-next',
        },
        continuationContext: 'continue the goal run',
      });
      return { responseParts: [{ text: 'tool response' }] };
    });

    let requestCount = 0;
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) => {
        requestCount += 1;
        if (requestCount === 1) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'goal-ledger-tool',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-ledger-key',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        return createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
          },
        ]);
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-ledger-key',
    );

    const calls = mockLlmClient.sendMessageStream.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(3);
    const [, , firstPromptId, firstOptions] = calls[0]!;
    const [, , thirdPromptId, thirdOptions] = calls[2]!;
    // Both runtime Goal segments keep the base prompt id for identity.
    // 日本語: 両方のランタイム Goal セグメントは識別用にベースのプロンプト ID を保つ。
    expect(firstPromptId).toBe('goal-ledger-key');
    expect(thirdPromptId).toBe('goal-ledger-key');
    expect(thirdOptions).toMatchObject({ type: SendMessageType.Goal });
    // Each runtime Goal run opens its own ledger turn, derived from its stable
    // goalTurnKey and distinct from the base prompt id, so a fallback the
    // foreground turn exhausted is re-probed for the Goal run instead of
    // staying skipped for the rest of the session. Pin the key shape concretely
    // (not derived from the goalTurnKey field it must prove); the third call
    // below pins the exact prompt_id + goalTurnKey formula.
    //
    // 日本語
    // ランタイム Goal の各実行は、安定した goalTurnKey から導出された、ベースのプロンプト ID とは別の
    // ledger ターンを開く。これにより、前景（foreground）ターンで使い切ったフォールバックが、セッションの残り全体で
    // スキップされ続けるのではなく、Goal 実行のために再度試される。キーの形は（証明対象の goalTurnKey フィールドから
    // 導出せず）具体的な値で固定する。下の 3 回目の呼び出しで prompt_id + goalTurnKey の正確な式を固定する。
    expect(firstOptions.ledgerTurnKey).toMatch(
      /^goal-ledger-key\/goal\/goal-runtime:[\w-]+$/,
    );
    expect(firstOptions.ledgerTurnKey).not.toBe(firstPromptId);
    expect(thirdOptions.ledgerTurnKey).toBe(
      'goal-ledger-key/goal/goal-runtime:goal-ledger-next',
    );
    // The two Goal runs are distinct ledger turns, not one shared foreground
    // turn.
    // 日本語: 2 つの Goal 実行は、1 つの前景ターンを共有するのではなく、別々の ledger ターンである。
    expect(thirdOptions.ledgerTurnKey).not.toBe(firstOptions.ledgerTurnKey);
  });

  // 【補足】チームメイトのターン自身のツール継続では、チームメイト用 ID を保つことを確認する（S3）。
  it('keeps the teammate id for a teammate turn’s own ToolResult continuation (S3)', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);

    let leaderMessageCallback: ((formatted: string) => void) | null = null;
    const teamEvents = new EventEmitter();
    const teamManager = {
      setLeaderMessageCallback: vi.fn(
        (callback: ((formatted: string) => void) | null) => {
          leaderMessageCallback = callback;
        },
      ),
      getEventEmitter: () => teamEvents,
      hasActiveTeammates: () => false,
      drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(mockConfig.getTeamManager).mockReturnValue(teamManager as never);

    let toolExecCount = 0;
    mockCoreExecuteToolCall.mockImplementation(async () => {
      toolExecCount += 1;
      // Only the Goal segment's tool handoff raises the teammate message; the
      // teammate turn's own tool must not raise another one.
      // 日本語: チームメイトメッセージを発生させるのは Goal セグメントのツール引き継ぎだけで、
      // チームメイトのターン自身のツールがもう 1 件発生させてはならない。
      if (toolExecCount === 1) {
        leaderMessageCallback?.('Teammate finished the delegated task.');
      }
      return { responseParts: [{ text: 'tool response' }] };
    });

    let requestCount = 0;
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) => {
        requestCount += 1;
        if (requestCount === 1) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'goal-s3-tool',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-s3-cont',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        if (requestCount === 2) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'teammate-s3-tool',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-s3-cont/teammate/2',
              },
            },
          ]);
        }
        return createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
          },
        ]);
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-s3-cont',
    );

    const calls = mockLlmClient.sendMessageStream.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(3);
    const [, , secondPromptId, secondOptions] = calls[1]!;
    const [, , thirdPromptId, thirdOptions] = calls[2]!;
    expect(secondPromptId).toBe('goal-s3-cont/teammate/2');
    expect(secondOptions).toMatchObject({ type: SendMessageType.Teammate });
    // The teammate turn's tool continuation is still background: it keeps the
    // registered teammate id rather than restoring the base id, so it stays
    // excluded from the live turn's ledger for the whole teammate turn.
    //
    // 日本語
    // チームメイトのターンのツール継続は依然としてバックグラウンド扱い。ベース ID に戻さず登録済みのチームメイト ID を保つので、
    // チームメイトのターンの間ずっと、実行中ターンの ledger からは除外されたままになる。
    expect(thirdPromptId).toBe('goal-s3-cont/teammate/2');
    expect(thirdOptions).toMatchObject({ type: SendMessageType.ToolResult });
  });

  // 【補足】チームメイトのターンが terminateTurn で終わった後、キューの Goal がベース ID に戻ることを確認する（S3）。
  it('restores the base id for a queued Goal after a teammate turn ends via terminateTurn (S3)', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);

    let leaderMessageCallback: ((formatted: string) => void) | null = null;
    const teamEvents = new EventEmitter();
    const teamManager = {
      setLeaderMessageCallback: vi.fn(
        (callback: ((formatted: string) => void) | null) => {
          leaderMessageCallback = callback;
        },
      ),
      getEventEmitter: () => teamEvents,
      hasActiveTeammates: () => false,
      drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(mockConfig.getTeamManager).mockReturnValue(teamManager as never);

    let host: Parameters<typeof goalRuntime.bindHost>[0] | undefined;
    vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((bound) => {
      host = bound;
      return goalRuntime.bindHost(bound);
    });

    let toolExecCount = 0;
    mockCoreExecuteToolCall.mockImplementation(async () => {
      toolExecCount += 1;
      if (toolExecCount === 1) {
        // The Goal segment's tool handoff raises the teammate message and
        // queues a follow-up Goal run.
        // 日本語: Goal セグメントのツール引き継ぎがチームメイトメッセージを発生させ、後続の Goal 実行をキューに積む。
        leaderMessageCallback?.('Teammate finished the delegated task.');
        const goal = goalRuntime.getSnapshot().goal!;
        await host!.startGoalTurn({
          permit: {
            goalId: goal.goalId,
            revision: goal.revision,
            turnId: 'goal-s3-term-next',
          },
          continuationContext: 'continue after the teammate handoff',
        });
        return { responseParts: [{ text: 'tool response' }] };
      }
      // The teammate turn's own tool ends the turn via terminateTurn.
      // 日本語: チームメイトのターン自身のツールが terminateTurn でターンを終了させる。
      return {
        responseParts: [{ text: 'proposal recorded' }],
        terminateTurn: true,
      };
    });

    let requestCount = 0;
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) => {
        requestCount += 1;
        if (requestCount === 1) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'goal-s3-term-tool',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-s3-term',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        if (requestCount === 2) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'teammate-s3-update-goal',
                name: 'update_goal',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-s3-term/teammate/2',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        return createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
          },
        ]);
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-s3-term',
    );

    const calls = mockLlmClient.sendMessageStream.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(3);
    const [, , secondPromptId, secondOptions] = calls[1]!;
    const [, , thirdPromptId, thirdOptions] = calls[2]!;
    expect(secondPromptId).toBe('goal-s3-term/teammate/2');
    expect(secondOptions).toMatchObject({ type: SendMessageType.Teammate });
    // The terminateTurn queued-goal branch must clear the teammate flag, so the
    // follow-up Goal run restores the base id rather than inheriting the
    // teammate turn's registered id.
    // 日本語: terminateTurn のキュー済み Goal 分岐はチームメイトフラグをクリアしなければならない。
    // そうすれば後続の Goal 実行は、チームメイトのターンで登録された ID を引き継がずベース ID を復元する。
    expect(thirdPromptId).toBe('goal-s3-term');
    expect(thirdOptions).toMatchObject({ type: SendMessageType.Goal });
  });

  // 【補足】上と同じ検証を、共有ループの tool_ended_turn（ツールによるターン終了）経路で行う（S3）。
  it('restores the base id for a queued Goal after a teammate turn ends via tool_ended_turn (S3)', async () => {
    useSharedLoopWithModToolHooks();
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);

    let leaderMessageCallback: ((formatted: string) => void) | null = null;
    const teamEvents = new EventEmitter();
    const teamManager = {
      setLeaderMessageCallback: vi.fn(
        (callback: ((formatted: string) => void) | null) => {
          leaderMessageCallback = callback;
        },
      ),
      getEventEmitter: () => teamEvents,
      hasActiveTeammates: () => false,
      drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(mockConfig.getTeamManager).mockReturnValue(teamManager as never);

    let host: Parameters<typeof goalRuntime.bindHost>[0] | undefined;
    vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((bound) => {
      host = bound;
      return goalRuntime.bindHost(bound);
    });

    let toolExecCount = 0;
    mockCoreExecuteToolCall.mockImplementation(async () => {
      toolExecCount += 1;
      if (toolExecCount === 1) {
        leaderMessageCallback?.('Teammate finished the delegated task.');
        const goal = goalRuntime.getSnapshot().goal!;
        await host!.startGoalTurn({
          permit: {
            goalId: goal.goalId,
            revision: goal.revision,
            turnId: 'goal-s3-shared-next',
          },
          continuationContext: 'continue after the teammate handoff',
        });
        return { responseParts: [{ text: 'tool response' }] };
      }
      return {
        responseParts: [{ text: 'proposal recorded' }],
        terminateTurn: true,
      };
    });

    let requestCount = 0;
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) => {
        requestCount += 1;
        if (requestCount === 1) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'goal-s3-shared-tool',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-s3-shared',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        if (requestCount === 2) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'teammate-s3-shared-update-goal',
                name: 'update_goal',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-s3-shared/teammate/2',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        return createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
          },
        ]);
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-s3-shared',
    );

    const calls = mockLlmClient.sendMessageStream.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(3);
    const [, , secondPromptId, secondOptions] = calls[1]!;
    const [, , thirdPromptId, thirdOptions] = calls[2]!;
    expect(secondPromptId).toBe('goal-s3-shared/teammate/2');
    expect(secondOptions).toMatchObject({ type: SendMessageType.Teammate });
    // The shared loop's tool_ended_turn queued-goal branch must clear the
    // teammate flag, so the follow-up Goal run restores the base id rather than
    // inheriting the teammate turn's registered id.
    // 日本語: 共有ループの tool_ended_turn のキュー済み Goal 分岐はチームメイトフラグをクリアしなければならない。
    // そうすれば後続の Goal 実行は、チームメイトのターンの ID を引き継がずベース ID を復元する。
    expect(thirdPromptId).toBe('goal-s3-shared');
    expect(thirdOptions).toMatchObject({ type: SendMessageType.Goal });
  });

  // 【補足】Goal の最初のセグメントがチームメイトのバッチと重なっても、ベース ID を保つことを確認する（R14）。
  it('keeps the base id for a Goal first segment coinciding with a teammate batch (R14)', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);

    let leaderMessageCallback: ((formatted: string) => void) | null = null;
    const teamEvents = new EventEmitter();
    const teamManager = {
      setLeaderMessageCallback: vi.fn(
        (callback: ((formatted: string) => void) | null) => {
          leaderMessageCallback = callback;
        },
      ),
      getEventEmitter: () => teamEvents,
      hasActiveTeammates: () => false,
      drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(mockConfig.getTeamManager).mockReturnValue(teamManager as never);

    let host: Parameters<typeof goalRuntime.bindHost>[0] | undefined;
    vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((bound) => {
      host = bound;
      return goalRuntime.bindHost(bound);
    });

    let toolExecCount = 0;
    mockCoreExecuteToolCall.mockImplementation(async () => {
      toolExecCount += 1;
      if (toolExecCount === 1) {
        leaderMessageCallback?.('Teammate finished the delegated task.');
        const goal = goalRuntime.getSnapshot().goal!;
        await host!.startGoalTurn({
          permit: {
            goalId: goal.goalId,
            revision: goal.revision,
            turnId: 'goal-r14-next',
          },
          continuationContext: 'continue after the teammate handoff',
        });
        return { responseParts: [{ text: 'tool response' }] };
      }
      // The teammate turn's tool raises ANOTHER teammate message (left pending
      // for the next Goal first segment) and ends the turn via terminateTurn.
      // 日本語: チームメイトのターンのツールが「さらに別の」チームメイトメッセージを発生させ（次の Goal 最初セグメント用に
      // 保留される）、terminateTurn でターンを終了する。
      leaderMessageCallback?.('Another teammate result.');
      return {
        responseParts: [{ text: 'proposal recorded' }],
        terminateTurn: true,
      };
    });

    let requestCount = 0;
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) => {
        requestCount += 1;
        if (requestCount === 1) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'goal-r14-tool',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-r14',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        if (requestCount === 2) {
          return createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'teammate-r14-update-goal',
                name: 'update_goal',
                args: {},
                isClientInitiated: false,
                prompt_id: 'goal-r14/teammate/2',
                goalContext: sendOptions.goalPermit,
              },
            },
          ]);
        }
        return createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
          },
        ]);
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-r14',
    );

    const calls = mockLlmClient.sendMessageStream.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(3);
    const [, , secondPromptId, secondOptions] = calls[1]!;
    const [, , thirdPromptId, thirdOptions] = calls[2]!;
    expect(secondPromptId).toBe('goal-r14/teammate/2');
    expect(secondOptions).toMatchObject({ type: SendMessageType.Teammate });
    // The next Goal first segment coincides with the pending teammate batch:
    // it is a Goal send (not a Teammate send), so it keeps the base id rather
    // than wearing the teammate id and rotating the ledger key mid-turn.
    // 日本語: 次の Goal 最初セグメントは保留中のチームメイトバッチと重なる。これは（Teammate 送信ではなく）Goal 送信なので、
    // チームメイト ID を名乗ってターン途中で ledger キーを切り替えるのではなく、ベース ID を保つ。
    expect(thirdPromptId).toBe('goal-r14');
    expect(thirdOptions).toMatchObject({ type: SendMessageType.Goal });
  });

  // 【補足】update_goal ツールが呼ばれたら、追加のモデル呼び出しをせずに Goal ターンを終えることを確認する。
  it('ends a Goal turn without another model call after update_goal', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    const finishTurn = vi
      .spyOn(goalRuntime, 'finishTurn')
      .mockResolvedValue(undefined);
    mockCoreExecuteToolCall.mockResolvedValue({
      callId: 'update-goal-terminal',
      responseParts: [{ text: 'proposal recorded' }],
      resultDisplay: 'proposal recorded',
      error: undefined,
      errorType: undefined,
      terminateTurn: true,
    });
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) =>
        createStreamFromEvents([
          {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'update-goal-terminal',
              name: 'update_goal',
              args: {},
              isClientInitiated: false,
              prompt_id: 'goal-terminal-tool-result',
              goalContext: sendOptions.goalPermit,
            },
          },
        ]),
    );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-terminal-tool-result',
    );

    expect(exitCode).toBe(0);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    expect(mockLlmClient.addHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [{ text: 'proposal recorded' }],
    });
    expect(finishTurn).toHaveBeenCalledOnce();
    expect(endInteractionSpanSpy).toHaveBeenCalledWith('ok', {
      promptId: 'goal-terminal-tool-result',
    });
  });

  // 【補足】ツールフックが停止を指示したらターンを終え、それまでのツール結果は履歴に残すことを確認する。
  it('ends the turn on a tool hook stop and keeps the results in history', async () => {
    useSharedLoopWithModToolHooks();
    setupMetricsMock();
    const parts = [
      {
        functionResponse: {
          id: 'hook-stop-call',
          name: 'read_file',
          response: { output: 'read' },
        },
      },
    ];
    mockCoreExecuteToolCall.mockResolvedValue({
      callId: 'hook-stop-call',
      responseParts: parts,
      resultDisplay: 'read',
      error: undefined,
      errorType: undefined,
      hookStopReason: 'budget spent',
    });
    mockLlmClient.sendMessageStream.mockImplementation(() =>
      createStreamFromEvents([
        {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'hook-stop-call',
            name: 'read_file',
            args: {},
            isClientInitiated: false,
            prompt_id: 'hook-stop',
          },
        },
      ]),
    );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      'read it',
      'hook-stop',
    );

    expect(exitCode).toBe(0);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    expect(mockLlmClient.addHistory).toHaveBeenCalledWith({
      role: 'user',
      parts: [
        expect.objectContaining({
          functionResponse: expect.objectContaining({ id: 'hook-stop-call' }),
        }),
      ],
    });
    expect(processStderrSpy).toHaveBeenCalledWith(
      'A hook stopped the turn: budget spent\n',
    );
  });

  // 【補足】headless のターン確定処理中に起きた Goal 状態の変化も、ストリーム出力に流れることを確認する。
  it('streams Goal state changes that happen while a headless turn settles', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    vi.spyOn(goalRuntime, 'finishTurn').mockImplementation(async (permit) => {
      await goalRuntime.dispatch({
        action: 'pause',
        expectedGoalId: permit.goalId,
        expectedRevision: permit.revision,
      });
    });
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'proposal recorded' }],
      terminateTurn: true,
    });
    mockLlmClient.sendMessageStream.mockImplementation(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: { goalPermit?: GoalTurnPermit },
      ) =>
        createStreamFromEvents([
          {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'update-goal-state-stream',
              name: 'update_goal',
              args: {},
              isClientInitiated: false,
              prompt_id: 'goal-state-stream',
              goalContext: sendOptions.goalPermit,
            },
          },
        ]),
    );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-state-stream',
    );

    expect(exitCode).toBe(0);
    const statuses = processStdoutSpy.mock.calls
      .map(
        ([chunk]) =>
          JSON.parse(String(chunk)) as {
            event?: {
              type?: string;
              goal_state?: { goal?: { status?: string } };
            };
          },
      )
      .filter(({ event }) => event?.type === 'goal_state')
      .map(({ event }) => event?.goal_state?.goal?.status);
    expect(statuses).toContain('active');
    expect(statuses).toContain('paused');
  });

  // 【補足】ツールを使わない（テキストだけの）Goal ターンでも、許可証を解放する前に記録を flush することを確認する。
  it('flushes a plain-text Goal turn before releasing its permit', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    const finishTurn = vi
      .spyOn(goalRuntime, 'finishTurn')
      .mockResolvedValue(undefined);
    const flush = vi.fn().mockResolvedValue(undefined);
    Object.assign(mockConfig, {
      getChatRecordingService: vi.fn(() => ({
        flush,
        finalize: vi.fn().mockResolvedValue(undefined),
      })),
    });
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'still working' },
        {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 0 },
          },
        },
      ]),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-plain-text',
    );

    expect(flush).toHaveBeenCalled();
    expect(finishTurn).toHaveBeenCalledOnce();
    expect(flush.mock.invocationCallOrder[0]).toBeLessThan(
      finishTurn.mock.invocationCallOrder[0]!,
    );
  });

  // 【補足】ランタイムが起こす Goal セグメントは、汎用のセッションターン上限（maxSessionTurns）に数えないことを確認する。
  it('does not charge runtime Goal segments to the generic session turn cap', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);
    vi.mocked(mockConfig.getMaxSessionTurns).mockReturnValue(0);
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'tool response' }],
    });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([
          {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'goal-unlimited-turns-tool',
              name: 'testTool',
              args: {},
              isClientInitiated: false,
              prompt_id: 'goal-unlimited-turns',
            },
          },
        ]),
      )
      .mockReturnValueOnce(
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 0 },
            },
          },
        ]),
      );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-unlimited-turns',
    );

    expect(exitCode).toBe(0);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
  });

  // 【補足】逆に、Goal 実行中でも実ユーザー入力には汎用ターン上限が適用されることを確認する。
  it('still applies the generic turn cap to real user input during a Goal', async () => {
    setupMetricsMock();
    await prepareGoalState('active');
    vi.mocked(mockConfig.getMaxSessionTurns).mockReturnValue(0);
    let goalStatusAtExit: string | undefined;
    vi.mocked(process.exit).mockImplementation((code) => {
      goalStatusAtExit = goalRuntime.getSnapshot().goal?.status;
      throw new Error(`process.exit(${code}) called`);
    });

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'A real user update',
        'goal-user-turn-cap',
      ),
    ).rejects.toThrow('process.exit(53) called');

    expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
    expect(goalStatusAtExit).toBe('paused');
    expect(goalRuntime.getSnapshot().goal?.lastReason).toBe(
      goalPauseReasonForHeadlessFailure(
        'Headless Goal stopped after the session turn limit',
      ),
    );
  });

  // 【補足】明示的なツール呼び出し回数の予算（--max-tool-calls 等）は、ランタイム Goal の作業にも適用されることを確認する。
  it('keeps explicit tool-call budgets on runtime Goal work', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.mocked(mockConfig.getMaxSessionTurns).mockReturnValue(0);
    vi.mocked(mockConfig.getMaxToolCalls).mockReturnValue(0);
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents([
        {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'goal-explicit-budget-tool',
            name: 'testTool',
            args: {},
            isClientInitiated: false,
            prompt_id: 'goal-explicit-budget',
          },
        },
      ]),
    );

    const run = runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-explicit-budget',
    ).catch(() => undefined);

    await vi.waitFor(() =>
      expect(processStderrSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Run aborted: tool-call budget of 0 exceeded (--max-tool-calls)',
        ),
      ),
    );
    expect(endInteractionSpanSpy).toHaveBeenCalledWith('error', {
      promptId: 'goal-explicit-budget',
      errorMessage:
        'Run aborted: tool-call budget of 0 exceeded (--max-tool-calls); observed 1.',
      errorType: 'run_budget_exceeded',
    });
    expect(endInteractionSpanSpy).not.toHaveBeenCalledWith(
      'cancelled',
      expect.objectContaining({ promptId: 'goal-explicit-budget' }),
    );

    expect(mockCoreExecuteToolCall).not.toHaveBeenCalled();
    expect(goalRuntime.getSnapshot()).toMatchObject({
      activity: 'idle',
      // The budget is what stopped this Goal. The generic failure prose
      // would tell a headless user their turn broke and point them at a
      // slash command in a process that has already exited.
      // 日本語: この Goal を止めたのは予算。汎用の失敗メッセージだと、headless ユーザーに「ターンが壊れた」と伝え、
      // 既に終了したプロセスでスラッシュコマンドを使うよう促してしまう。
      goal: {
        status: 'paused',
        lastReason: goalPauseReasonForRunBudget('tool-calls'),
      },
    });
    expect(
      mockLlmClient.sendMessageStream.mock.calls[0]![3].getInterruptedGoalPauseReason(),
    ).toBe(goalPauseReasonForRunBudget('tool-calls'));

    void run;
  });

  // 【補足】中断（abort）後に実行中のモデルストリームが reject しても、予算エラーとして記録されることを確認する。
  it('records a budget error when an in-flight model stream rejects after abort', async () => {
    setupMetricsMock();
    vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(0.01);
    const runAbortController = new AbortController();
    let interactionOpen = true;
    getActiveInteractionSpanSpy.mockImplementation(() =>
      interactionOpen ? interactionSpan : undefined,
    );
    endInteractionSpanSpy.mockImplementation((_status, metadata) => {
      if (metadata?.promptId === 'budget-stream-abort') {
        interactionOpen = false;
      }
    });
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      (async function* () {
        yield { type: LlmEventType.Content, value: 'partial response' };
        if (!runAbortController.signal.aborted) {
          await new Promise<void>((_, reject) => {
            runAbortController.signal.addEventListener(
              'abort',
              () => {
                if (
                  getActiveInteractionSpanSpy('budget-stream-abort') ===
                  interactionSpan
                ) {
                  endInteractionSpanSpy('cancelled', {
                    promptId: 'budget-stream-abort',
                  });
                }
                reject(new Error('stream aborted after budget expiry'));
              },
              { once: true },
            );
          });
        }
        throw new Error('stream aborted after budget expiry');
      })(),
    );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'wait for the model',
        'budget-stream-abort',
        { abortController: runAbortController },
      ),
    ).rejects.toThrow('process.exit(55) called');

    expect(endInteractionSpanSpy).toHaveBeenCalledWith('error', {
      promptId: 'budget-stream-abort',
      errorMessage:
        'Run aborted: wall-clock budget of 0.01s exceeded (--max-wall-time).',
      errorType: 'run_budget_exceeded',
    });
    expect(endInteractionSpanSpy).not.toHaveBeenCalledWith(
      'cancelled',
      expect.objectContaining({ promptId: 'budget-stream-abort' }),
    );
  });

  // 【補足】明示的な実時間（wall-clock）予算が切れたら、Goal の確定処理（settlement）も中断されることを確認する。
  it('interrupts Goal settlement when the explicit wall-clock budget expires', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(0.01);
    const runAbortController = new AbortController();
    vi.spyOn(goalRuntime, 'finishTurn').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          runAbortController.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        }),
    );
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'proposal recorded' }],
      terminateTurn: true,
    });
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents([
        {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'goal-wall-budget',
            name: 'update_goal',
            args: {},
            isClientInitiated: false,
            prompt_id: 'goal-wall-budget',
          },
        },
      ]),
    );

    const run = runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-wall-budget',
      { abortController: runAbortController },
    ).catch(() => undefined);

    await vi.waitFor(() =>
      expect(processStderrSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Run aborted: wall-clock budget of 0.01s exceeded (--max-wall-time)',
        ),
      ),
    );
    expect(goalRuntime.getSnapshot()).toMatchObject({
      activity: 'idle',
      // Same discrimination in the settlement window, where the abort
      // listener inside `finishGoalTurn` is the writer that settles first.
      // 日本語: 確定処理の時間帯でも同じ判別を行う。ここでは `finishGoalTurn` 内の abort リスナーが最初に確定させる書き手になる。
      goal: {
        status: 'paused',
        lastReason: goalPauseReasonForRunBudget('wall-time'),
      },
    });

    void run;
  });

  it('names the wall-time budget when the model stream settles the interrupted Goal turn', async () => {
    // The pause that reaches the record on a mid-stream stop is the one
    // `LlmClient.sendMessageStream` dispatches from inside its own generator,
    // before headless ever sees the error -- so the stub below settles the
    // turn the way that generator does, reading the reason off the host
    // resolver. Without the resolver a budget stop reads as a user interrupt.
    //
    // 日本語
    // ストリーム途中の停止で記録に残る一時停止（pause）は、headless がエラーを見る前に
    // `LlmClient.sendMessageStream` が自身の generator 内から発行するもの。そのため下のスタブは、その generator と
    // 同じやり方（ホストのリゾルバーから理由を読む）でターンを確定させる。リゾルバーがないと、予算による停止が
    // ユーザー中断として記録されてしまう。
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(0.01);
    const runAbortController = new AbortController();
    mockLlmClient.sendMessageStream.mockImplementation(() =>
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
        },
      ]),
    );
    mockLlmClient.sendMessageStream.mockImplementationOnce(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: {
          goalPermit: GoalTurnPermit;
          getInterruptedGoalPauseReason: () => string;
        },
      ) =>
        (async function* (): AsyncGenerator<ServerLlmStreamEvent> {
          await new Promise<void>((resolve) => {
            if (runAbortController.signal.aborted) {
              resolve();
              return;
            }
            runAbortController.signal.addEventListener(
              'abort',
              () => resolve(),
              { once: true },
            );
          });
          await goalRuntime.dispatch({
            action: 'pause',
            expectedGoalId: sendOptions.goalPermit.goalId,
            expectedRevision: sendOptions.goalPermit.revision,
            reason: sendOptions.getInterruptedGoalPauseReason(),
          });
          await goalRuntime.finishTurn(sendOptions.goalPermit);
          yield { type: LlmEventType.UserCancelled };
        })(),
    );

    const run = runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-wall-budget-in-generator',
      { abortController: runAbortController },
    ).catch(() => undefined);

    await vi.waitFor(() =>
      expect(goalRuntime.getSnapshot().goal).toMatchObject({
        status: 'paused',
        lastReason: goalPauseReasonForRunBudget('wall-time'),
      }),
    );

    void run;
  });

  it('names the failure in the headless register when an interrupted Goal turn dies', async () => {
    // A model stream that fails without aborting the run is the dominant
    // headless Goal failure, and it settles in the same generator. The
    // interactive failure wording would tell a process that has already
    // exited to run a slash command; the clean run-ended wording would claim
    // a run that died finished.
    //
    // 日本語
    // 実行を中断せずに失敗するモデルストリームは headless Goal の失敗として最も多く、同じ generator 内で確定する。
    // 対話モード用の失敗文言では、既に終了したプロセスにスラッシュコマンドを実行せよと言ってしまう。
    // 正常終了（run-ended）の文言では、異常終了した実行を「完了した」と主張してしまう。
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    mockLlmClient.sendMessageStream.mockImplementation(() =>
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
        },
      ]),
    );
    mockLlmClient.sendMessageStream.mockImplementationOnce(
      (
        _parts: Part[],
        _signal: AbortSignal,
        _promptId: string,
        sendOptions: {
          goalPermit: GoalTurnPermit;
          getInterruptedGoalPauseReason: () => string;
        },
      ) =>
        (async function* (): AsyncGenerator<ServerLlmStreamEvent> {
          await goalRuntime.dispatch({
            action: 'pause',
            expectedGoalId: sendOptions.goalPermit.goalId,
            expectedRevision: sendOptions.goalPermit.revision,
            reason: sendOptions.getInterruptedGoalPauseReason({
              failure: 'the model stream broke',
            }),
          });
          await goalRuntime.finishTurn(sendOptions.goalPermit);
          yield {
            type: LlmEventType.Error,
            value: {
              error: { message: 'the model stream broke', status: 500 },
            },
          };
        })(),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-headless-stream-error',
    ).catch(() => undefined);

    const { goal } = goalRuntime.getSnapshot();
    expect(goal).toMatchObject({
      status: 'paused',
      lastReason: goalPauseReasonForHeadlessFailure('the model stream broke'),
    });
    // A run that died did not end cleanly, and a process that has already
    // exited cannot run a slash command.
    // 日本語: 異常終了した実行は正常に終わっておらず、既に終了したプロセスはスラッシュコマンドを実行できない。
    expect(goal?.lastReason).not.toBe(GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED);
    expect(goal?.lastReason).not.toContain('/goal resume');
  });

  it('records a user interrupt when the abort lands inside the settle window', async () => {
    // The same Ctrl+C a moment earlier is routed by `routeAbort` and named a
    // user interrupt; landing in `finishTurn`'s persistence window must not
    // change what the journal says happened.
    // 日本語: 少し前の同じ Ctrl+C なら `routeAbort` が処理してユーザー中断と名付ける。`finishTurn` の永続化の
    // 時間帯に届いたからといって、ジャーナルに記録される内容が変わってはならない。
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    const runAbortController = new AbortController();
    let enteredFinishTurn: () => void = () => {};
    const inFinishTurn = new Promise<void>((resolve) => {
      enteredFinishTurn = resolve;
    });
    vi.spyOn(goalRuntime, 'finishTurn').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          enteredFinishTurn();
          runAbortController.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        }),
    );
    mockLlmClient.sendMessageStream.mockImplementation(() =>
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
        },
      ]),
    );

    const run = runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-settle-window-interrupt',
      { abortController: runAbortController, recoverableCancellation: true },
    ).catch(() => undefined);
    await inFinishTurn;
    runAbortController.abort();
    await run;

    expect(goalRuntime.getSnapshot().goal).toMatchObject({
      status: 'paused',
      lastReason: GOAL_PAUSE_REASON_USER_INTERRUPT,
    });
  });

  // 【補足】予算と無関係に Goal 実行がキャンセルされた場合は、ユーザー中断として記録されることを確認する（両ループで）。
  it.each([false, true])(
    'records a user interrupt when a Goal run is cancelled outside any budget (shared loop: %s)',
    async (shared) => {
      // `routeAbort` is the writer here, and with no budget tripped the stop
      // is the user's own, not a run that ran out of its allowance.
      // 日本語: ここでの書き手は `routeAbort`。予算が尽きていないので、停止はユーザー自身によるものであり、
      // 許容量を使い切った実行ではない。
      setupMetricsMock();
      Object.assign(mockConfig, { isUnifiedAgentLoopEnabled: () => shared });
      mockGetCommands.mockReturnValue([goalCommand]);
      await prepareGoalState('paused');
      const runAbortController = new AbortController();
      mockLlmClient.sendMessageStream.mockImplementation(() =>
        (async function* (): AsyncGenerator<ServerLlmStreamEvent> {
          runAbortController.abort();
          yield {
            type: LlmEventType.UserCancelled,
          } as ServerLlmStreamEvent;
        })(),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        '/goal resume',
        'goal-user-cancel',
        { abortController: runAbortController, recoverableCancellation: true },
      ).catch(() => undefined);

      expect(goalRuntime.getSnapshot().goal).toMatchObject({
        status: 'paused',
        lastReason: GOAL_PAUSE_REASON_USER_INTERRUPT,
      });
    },
  );

  // 【補足】Goal の一時停止がストリーム途中で割り込んでも、その Goal ターンをきちんと終えることを確認する（両ループで）。
  it.each([false, true])(
    'finishes a Goal turn that a Goal pause preempts mid-stream (shared loop: %s)',
    async (shared) => {
      // The pause aborts only the Goal signal the client merges in, so the
      // client reports a cancel while the run itself goes on.
      // 日本語: 一時停止はクライアントがマージする Goal 用シグナルだけを中断するので、クライアントはキャンセルを報告するが、
      // 実行自体は続く。
      setupMetricsMock();
      Object.assign(mockConfig, { isUnifiedAgentLoopEnabled: () => shared });
      mockGetCommands.mockReturnValue([goalCommand]);
      await prepareGoalState('paused');
      mockLlmClient.sendMessageStream.mockImplementation(
        (
          _parts: unknown,
          _signal: AbortSignal,
          _promptId: string,
          sendOptions: { goalPermit: GoalTurnPermit },
        ) =>
          (async function* (): AsyncGenerator<ServerLlmStreamEvent> {
            await goalRuntime.dispatch({
              action: 'pause',
              expectedGoalId: sendOptions.goalPermit.goalId,
              expectedRevision: sendOptions.goalPermit.revision,
              reason: 'paused by another client',
            });
            yield { type: LlmEventType.UserCancelled } as ServerLlmStreamEvent;
          })(),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        '/goal resume',
        'goal-preempted',
      );

      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
      expect(goalRuntime.getSnapshot().goal).toMatchObject({
        status: 'paused',
        lastReason: 'paused by another client',
      });
    },
  );

  // 【補足】構造化出力（--json-schema）で Goal 実行が終わったとき、headless 用の文言で記録されることを確認する。
  it('records the headless register when a Goal run ends with structured output', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('paused');
    (mockConfig.getJsonSchema as Mock).mockReturnValue({
      type: 'object',
      properties: { summary: { type: 'string' } },
    });
    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'ok' }],
    });
    mockLlmClient.sendMessageStream.mockImplementation(() =>
      createStreamFromEvents([
        {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'tool-structured-goal',
            name: 'structured_output',
            args: { summary: 'done' },
            isClientInitiated: false,
            prompt_id: 'goal-structured-output',
          },
        },
      ]),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal resume',
      'goal-structured-output',
    );

    const { goal } = goalRuntime.getSnapshot();
    expect(goal).toMatchObject({
      status: 'paused',
      lastReason: GOAL_PAUSE_REASON_HEADLESS_RUN_ENDED,
    });
    // The run succeeded; nothing here failed, and the process is exiting.
    // 日本語: 実行は成功しており、何も失敗しておらず、プロセスは終了しようとしている。
    expect(goal?.lastReason).not.toContain('could not finish');
    expect(goal?.lastReason).not.toContain('/goal resume');
  });

  // 【補足】実ユーザー入力が来たら、ホストをバインドする前にアクティブな Goal の権利を確保（claim）することを確認する。
  it('claims an active Goal for real user input before binding the host', async () => {
    setupMetricsMock();
    await prepareGoalState('active');
    mockFinishedGoalWorker();
    const beginTurn = vi.spyOn(goalRuntime, 'beginTurn');

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'A real user update',
      'goal-real-user',
    );

    expect(beginTurn).toHaveBeenCalledWith('goal-real-user');
    expect(beginTurn.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(mockConfig.bindGoalTurnHost).mock.invocationCallOrder[0]!,
    );
    expect(mockLlmClient.sendMessageStream.mock.calls[0]![3]).toMatchObject({
      type: SendMessageType.UserQuery,
      goalOrigin: 'user',
      goalTurnKey: 'goal-real-user',
      goalPermit: {
        goalId: expect.any(String),
        revision: expect.any(Number),
        turnId: expect.any(String),
      },
    });
  });

  // 【補足】Goal ターンの実行中に実ユーザー入力が来たら、そのターンの完了を待ってから受け付けることを確認する。
  it.each(bothLoops)(
    'waits for an active Goal turn before admitting real user input ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      setupMetricsMock();
      await prepareGoalState('active');
      const occupyingPermit = goalRuntime.beginTurn('occupying-turn');
      expect(occupyingPermit).toBeDefined();
      const finishOccupyingTurn = goalRuntime.finishTurn.bind(goalRuntime);
      mockFinishedGoalWorker();
      const beginTurn = vi.spyOn(goalRuntime, 'beginTurn');

      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'A queued user update',
        'goal-queued-user',
      );

      await vi.waitFor(() =>
        expect(beginTurn).toHaveBeenCalledWith('goal-queued-user'),
      );
      expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();

      await finishOccupyingTurn(occupyingPermit!);
      await run;

      const sendOptions = mockLlmClient.sendMessageStream.mock.calls[0]![3];
      expect(sendOptions).toMatchObject({
        type: SendMessageType.UserQuery,
        workflowModeEligible: false,
        goalOrigin: 'user',
        goalTurnKey: 'goal-queued-user',
        goalPermit: {
          goalId: occupyingPermit!.goalId,
          revision: occupyingPermit!.revision,
          turnId: expect.any(String),
        },
      });
      expect(sendOptions.goalPermit.turnId).not.toBe(occupyingPermit!.turnId);
    },
  );

  // 【補足】部分メッセージ（partial messages）出力が有効でも、Goal 関連のストリームイベントは v2 状態の 1 種類だけであることを確認する。
  it('emits Goal v2 state as the only Goal stream event with partial messages on', async () => {
    setupMetricsMock();
    mockGetCommands.mockReturnValue([goalCommand]);
    await prepareGoalState('active');
    vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    vi.mocked(mockConfig.getIncludePartialMessages).mockReturnValue(true);

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/goal',
      'goal-direct-order',
    );

    const goalEventTypes = processStdoutSpy.mock.calls
      .map(
        ([chunk]) => JSON.parse(String(chunk)) as { event?: { type?: string } },
      )
      .map(({ event }) => event?.type)
      .filter((type) => type === 'goal_state' || type === 'active_goal');
    expect(goalEventTypes).toEqual(['goal_state']);
    expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
  });

  // 【補足】以下は画像入力（vision）関連テスト用の共通データとヘルパー。
  const headlessImageParts: Part[] = [
    { text: 'inspect this image' },
    { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
  ];
  const finishedEvents: ServerLlmStreamEvent[] = [
    {
      type: LlmEventType.Finished,
      value: {
        reason: undefined,
        usageMetadata: { totalTokenCount: 1 },
      },
    },
  ];

  async function mockHeadlessImageInput(): Promise<void> {
    const { handleAtCommand } = await import(
      './ui/hooks/atCommandProcessor.js'
    );
    vi.mocked(handleAtCommand).mockResolvedValue({
      processedQuery: headlessImageParts,
      shouldProceed: true,
    });
  }

  function configureHeadlessVisionModel(model: {
    id: string;
    baseUrl?: string;
    agentCapable?: boolean;
  }) {
    const runtimeView = {
      contentGenerator: {},
      contentGeneratorConfig: {
        model: model.id,
        authType: 'openai',
      },
    };
    const resolveForModel = vi.fn().mockResolvedValue(runtimeView);
    mockConfig = {
      ...mockConfig,
      getEffectiveInputModalities: vi.fn().mockReturnValue({}),
      getDefaultVisionBridgeModel: vi.fn().mockReturnValue(model),
      getBaseLlmClient: vi.fn().mockReturnValue({ resolveForModel }),
    } as unknown as Config;
    return { resolveForModel, runtimeView };
  }

  // 【補足】最も基本的なケース: 入力を処理してテキスト出力を書き出すこと（両ループで）。
  it.each(bothLoops)(
    'should process input and write text output ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      setupMetricsMock();
      const events: ServerLlmStreamEvent[] = [
        { type: LlmEventType.Content, value: 'Hello' },
        { type: LlmEventType.Content, value: ' World' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 10 } },
        },
      ];
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents(events),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Test input',
        'prompt-id-1',
      );

      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
        [{ text: 'Test input' }],
        expect.any(AbortSignal),
        'prompt-id-1',
        {
          type: SendMessageType.UserQuery,
          workflowModeEligible: true,
          modelOverride: undefined,
          submittedPrompt: 'Test input',
          ...(shared ? { onPromptAdmitted: expect.any(Function) } : {}),
        },
      );
      expect(processStdoutSpy).toHaveBeenCalledWith('Hello World\n');
      expect(mockShutdownTelemetry).toHaveBeenCalled();
    },
  );

  // 【補足】stream-json モードではワークフロー承認用チャネルを登録し、終了時に解除することを確認する。
  it('registers and clears the stream-json workflow approval channel', async () => {
    setupMetricsMock();
    const setApprovalRequestCallback =
      mockWorkflowRunRegistry.setApprovalRequestCallback;
    const handleWorkflowApproval = vi.fn().mockResolvedValue(undefined);
    const controlService = {
      permission: { handleWorkflowApproval },
    } as unknown as ControlService;
    const approvalSignal = new AbortController().signal;
    mockLlmClient.sendMessageStream.mockImplementation(
      async function* (): AsyncGenerator<ServerLlmStreamEvent> {
        const callback = setApprovalRequestCallback.mock.calls[0]?.[0] as
          | WorkflowApprovalRequestCallback
          | undefined;
        expect(callback).toBeTypeOf('function');
        await callback?.(
          { runId: 'wf_stream' } as never,
          {
            approvalId: 'wfap_stream',
            name: 'run_shell_command',
          } as never,
          { command: 'echo safe' },
          approvalSignal,
        );
        yield {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 0 },
          },
        };
      },
    );

    await runNonInteractive(mockConfig, mockSettings, 'test', 'p-workflow', {
      controlService,
    });

    expect(handleWorkflowApproval).toHaveBeenCalledWith(
      'wf_stream',
      expect.objectContaining({ approvalId: 'wfap_stream' }),
      { command: 'echo safe' },
      approvalSignal,
    );
    expect(setApprovalRequestCallback).toHaveBeenLastCalledWith(undefined);
  });

  // 【補足】通常の headless（テキスト）モードではワークフロー承認チャネルを登録しないことを確認する。
  it('does not register a workflow approval channel in plain headless mode', async () => {
    setupMetricsMock();
    const setApprovalRequestCallback =
      mockWorkflowRunRegistry.setApprovalRequestCallback;
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 0 },
          },
        },
      ]),
    );

    await runNonInteractive(mockConfig, mockSettings, 'test', 'p-headless');

    expect(setApprovalRequestCallback).not.toHaveBeenCalled();
  });

  // 【補足】deferred(): 外部から resolve/reject できる Promise を作るヘルパー（非同期処理のタイミングをテスト側で制御するため）。
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((settle) => {
      resolve = settle;
    });
    return { promise, resolve };
  }

  // 【補足】失敗したワークフローの永続化が終わるのを待ってから、モデルに通知することを確認する。
  it('waits for a failed workflow to finish persisting before notifying the model', async () => {
    setupMetricsMock();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onResultEmitted = vi.fn();
    const { promise: completion, resolve: finishPersisting } = deferred();
    mockWorkflowRunRegistry.hasRunningEntries.mockReturnValue(true);
    mockWorkflowRunRegistry.getHandle.mockReturnValue({
      runId: 'wf_bg',
      completion,
    });
    mockLlmClient.sendMessageStream
      .mockImplementationOnce(async function* () {
        const notify = mockWorkflowRunRegistry.setCompletionCallback.mock
          .calls[0]?.[0] as WorkflowRunCompletionCallback | undefined;
        expect(notify).toBeTypeOf('function');
        setTimeout(() => {
          notify?.(
            'Background workflow "review" failed.',
            '<task-notification>workflow failed</task-notification>',
            { runId: 'wf_bg', status: 'failed' },
          );
          mockWorkflowRunRegistry.hasRunningEntries.mockReturnValue(false);
          mockWorkflowRunRegistry.list.mockReturnValue([
            { runId: 'wf_bg', status: 'failed' },
          ]);
        }, 150);
        yield { type: LlmEventType.Content, value: 'Started it.' };
        yield {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
        };
      })
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'It finished.' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 0 },
            },
          },
        ]),
      );

    try {
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'run it',
        'p-wf-bg',
        { onResultEmitted },
      );
      await vi.advanceTimersByTimeAsync(400);
      const turnsBeforePersistence =
        mockLlmClient.sendMessageStream.mock.calls.length;
      const resultsBeforePersistence = onResultEmitted.mock.calls.length;
      finishPersisting();
      mockWorkflowRunRegistry.getHandle.mockReturnValue(undefined);
      await vi.advanceTimersByTimeAsync(100);
      await run;
      expect(turnsBeforePersistence).toBe(1);
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(resultsBeforePersistence).toBe(0);
      expect(onResultEmitted).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }

    expect(
      JSON.stringify(mockLlmClient.sendMessageStream.mock.calls[1]?.[0]),
    ).toContain('workflow failed');
    expect(
      mockWorkflowRunRegistry.setCompletionCallback,
    ).toHaveBeenLastCalledWith(undefined);
  });

  // 【補足】中断（interrupt）や予算切れでキャンセルされたワークフローが、終了前に自身の終了を記録できることを確認する。
  it.each([
    { reason: 'interrupt', exitCode: 130 },
    { reason: 'turn limit', exitCode: 53 },
    { reason: 'provider error', exitCode: 1 },
  ])(
    'lets a cancelled workflow record its end before exit on $reason',
    async ({ reason, exitCode }) => {
      setupMetricsMock();
      const order: string[] = [];
      const { promise: completion, resolve: settle } = deferred();
      mockWorkflowRunRegistry.list.mockReturnValue([{ runId: 'wf_bg' }]);
      mockWorkflowRunRegistry.getHandle.mockReturnValue({ completion });
      mockWorkflowRunRegistry.abortAll.mockImplementation(() => {
        order.push('aborted');
        setTimeout(() => {
          order.push('settled');
          settle();
        }, 20);
      });
      vi.mocked(process.exit).mockImplementation((code) => {
        order.push('exit');
        throw new Error(`process.exit(${code}) called`);
      });
      const controller = new AbortController();
      if (reason === 'turn limit') {
        vi.mocked(mockConfig.getMaxSessionTurns).mockReturnValue(0);
      }
      if (reason === 'provider error') {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
          OutputFormat.JSON,
        );
      }
      mockLlmClient.sendMessageStream.mockImplementation(async function* () {
        yield { type: LlmEventType.Content, value: 'Started it.' };
        if (reason === 'provider error') {
          yield {
            type: LlmEventType.Error,
            value: { error: { message: 'Provider failure', status: 500 } },
          };
          return;
        }
        controller.abort();
        yield {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
        };
      });

      await expect(
        runNonInteractive(mockConfig, mockSettings, 'run it', 'p-wf-int', {
          abortController: controller,
        }),
      ).rejects.toThrow(`process.exit(${exitCode}) called`);

      expect(order.slice(0, 3)).toEqual(['aborted', 'settled', 'exit']);
    },
  );

  // 【補足】ワークフロー待機中の割り込みを、キャンセル前に「回復可能かどうか」で分類することを確認する。
  it.each([
    { kind: 'recoverable', recoverable: true },
    { kind: 'terminal', recoverable: false },
  ])(
    'classifies a $kind interrupt during the workflow wait before cancelling',
    async ({ recoverable }) => {
      setupMetricsMock();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const controller = new AbortController();
      const { promise: waiting, resolve: enterHoldback } = deferred();
      mockWorkflowRunRegistry.hasRunningEntries.mockImplementation(() => {
        enterHoldback();
        return true;
      });
      mockWorkflowRunRegistry.list.mockReturnValue([
        { runId: 'wf_bg', status: 'running' },
      ]);
      mockWorkflowRunRegistry.getHandle.mockReturnValue({
        completion: new Promise<never>(() => {}),
      });
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
          },
        ]),
      );

      try {
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'run it',
          'p-wf-wait',
          {
            abortController: controller,
            recoverableCancellation: recoverable,
          },
        ).catch((error: unknown) => error);
        await waiting;
        controller.abort(recoverable ? new TurnInterruptedError() : undefined);
        await vi.advanceTimersByTimeAsync(2_100);
        const exitedWithinOneWindow = vi.mocked(process.exit).mock.calls.length;
        await vi.advanceTimersByTimeAsync(2_000);

        if (recoverable) {
          expect(await run).toBe(130);
          expect(process.exit).not.toHaveBeenCalled();
          expect(mockWorkflowRunRegistry.abortAll).not.toHaveBeenCalled();
        } else {
          expect(await run).toEqual(new Error('process.exit(130) called'));
          expect(exitedWithinOneWindow).toBe(1);
          expect(mockWorkflowRunRegistry.abortAll).toHaveBeenCalledOnce();
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】再開された headless セッションで、復旧したバックグラウンドエージェントの通知がプロンプトの先頭に付くことを確認する。
  it('prepends the recovered background agents notice on a resumed headless prompt', async () => {
    setupMetricsMock();
    // A resumed session with a one-shot recovered-agents notice pending.
    // 日本語: 一回限りの「復旧したエージェント」通知が保留中の、再開済みセッション。
    vi.mocked(mockConfig.getResumedSessionData).mockReturnValue({} as never);
    vi.mocked(mockConfig.consumePendingRecoveredAgentsNotice).mockReturnValue(
      'Restored 2 background agents from the previous session.',
    );
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
        },
      ]),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Continue the work',
      'prompt-resume-notice',
    );

    expect(mockConfig.consumePendingRecoveredAgentsNotice).toHaveBeenCalled();
    const [request] = mockLlmClient.sendMessageStream.mock.calls[0]!;
    // The notice is prepended as a system-reminder ahead of the user prompt.
    // 日本語: 通知はユーザープロンプトの前に system-reminder として付加される。
    expect(request).toEqual([
      {
        text: expect.stringContaining(
          'Restored 2 background agents from the previous session.',
        ),
      },
      { text: 'Continue the work' },
    ]);
    expect((request as Array<{ text: string }>)[0].text).toContain(
      SYSTEM_REMINDER_OPEN,
    );
  });

  // 【補足】中断されたターンの継続実行では、復旧エージェント通知を消費しないことを確認する。
  it('does not consume the recovered-agents notice on an interrupted-turn continuation', async () => {
    setupMetricsMock();
    // A resumed session with a one-shot recovered-agents notice pending, but
    // this run is an interrupted-turn continuation. The `!continueInterrupted`
    // guard must leave the notice for the user's next ordinary prompt.
    //
    // 日本語
    // 一回限りの復旧エージェント通知が保留中の再開セッションだが、今回の実行は中断ターンの継続。
    // `!continueInterrupted` のガードにより、通知はユーザーの次の通常プロンプトのために残しておかなければならない。
    vi.mocked(mockConfig.getResumedSessionData).mockReturnValue({} as never);
    vi.mocked(mockConfig.consumePendingRecoveredAgentsNotice).mockReturnValue(
      'Restored 2 background agents from the previous session.',
    );
    mockLlmClient.getChat = vi.fn(() => ({
      getDebugResponses: mockGetDebugResponses,
      getHistoryShallow: vi.fn().mockReturnValue([]),
      getHistory: vi.fn().mockReturnValue([
        {
          role: 'model',
          parts: [{ functionCall: { id: 'call-1', name: 'shell' } }],
        },
      ]),
    }));
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
        },
      ]),
    );

    await runNonInteractive(mockConfig, mockSettings, '', 'prompt-c-notice', {
      continueInterrupted: true,
    });

    // The notice is not consumed, and the continuation send carries only the
    // synthesized functionResponse — no recovered-agents system-reminder.
    // 日本語: 通知は消費されず、継続の送信には合成された functionResponse だけが含まれる（復旧エージェントの system-reminder はない）。
    expect(
      mockConfig.consumePendingRecoveredAgentsNotice,
    ).not.toHaveBeenCalled();
    const [request] = mockLlmClient.sendMessageStream.mock.calls[0]!;
    expect(request).toEqual([
      {
        functionResponse: {
          id: 'call-1',
          name: 'shell',
          response: { error: expect.stringContaining('not recorded') },
        },
      },
    ]);
  });

  // 【補足】headless の YOLO モード（全自動承認）でも、チームメイトの明示的な承認要求は迂回できないことを確認する（安全性のため）。
  it('does not let headless YOLO bypass explicit teammate approval', async () => {
    setupMetricsMock();
    const teamEvents = new EventEmitter();
    const respond = vi.fn().mockResolvedValue(undefined);
    const teamManager = {
      setLeaderMessageCallback: vi.fn(),
      getEventEmitter: () => teamEvents,
      hasActiveTeammates: () => false,
      drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.YOLO);
    vi.mocked(mockConfig.getTeamManager).mockReturnValue(teamManager as never);
    let emittedApproval = false;
    mockLlmClient.sendMessageStream.mockImplementation(
      async function* (): AsyncGenerator<ServerLlmStreamEvent> {
        if (!emittedApproval) {
          emittedApproval = true;
          teamEvents.emit(TeamEventType.TEAMMATE_APPROVAL_REQUEST, {
            teammateName: 'worker',
            toolName: 'run_shell_command',
            toolInput: { command: "python -c 'print(1)'" },
            confirmationDetails: {
              type: 'info',
              title: 'Permission rule requires confirmation',
              prompt: 'Allow this operation?',
              hideAlwaysAllow: true,
            },
            respond,
            timestamp: Date.now(),
          });
        }
        yield {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 0 },
          },
        };
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Test input',
      'prompt-exact-teammate',
    );

    await vi.waitFor(() =>
      expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        cancelMessage: expect.stringContaining(
          'requires an explicit interactive approval surface',
        ),
      }),
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'requires an explicit interactive approval surface',
      ),
    );
    expect(processStderrSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('exact-invocation'),
    );
  });

  // 【補足】明示的な承認 UI を表示できない場合、現在のモードを説明するメッセージを返すことを確認する。
  it('describes the active mode when explicit teammate approval cannot be shown', async () => {
    setupMetricsMock();
    const teamEvents = new EventEmitter();
    const respond = vi.fn().mockResolvedValue(undefined);
    const teamManager = {
      setLeaderMessageCallback: vi.fn(),
      getEventEmitter: () => teamEvents,
      hasActiveTeammates: () => false,
      drainLeaderInbox: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.DEFAULT);
    vi.mocked(mockConfig.getTeamManager).mockReturnValue(teamManager as never);
    let emittedApproval = false;
    mockLlmClient.sendMessageStream.mockImplementation(
      async function* (): AsyncGenerator<ServerLlmStreamEvent> {
        if (!emittedApproval) {
          emittedApproval = true;
          teamEvents.emit(TeamEventType.TEAMMATE_APPROVAL_REQUEST, {
            teammateName: 'worker',
            toolName: 'run_shell_command',
            toolInput: { command: "python -c 'print(1)'" },
            confirmationDetails: {
              type: 'info',
              title: 'Permission rule requires confirmation',
              prompt: 'Allow this operation?',
              hideAlwaysAllow: true,
            },
            respond,
            timestamp: Date.now(),
          });
        }
        yield {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 0 },
          },
        };
      },
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Test input',
      'prompt-exact-teammate-default',
    );

    await vi.waitFor(() =>
      expect(respond).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel, {
        cancelMessage: expect.stringContaining(
          `current approval mode (${ApprovalMode.DEFAULT})`,
        ),
      }),
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `current approval mode (${ApprovalMode.DEFAULT})`,
      ),
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'Use --input-format stream-json --output-format stream-json',
      ),
    );
    expect(processStderrSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('cannot be bypassed by YOLO mode'),
    );
  });

  // 【補足】continueInterrupted: 前回の実行が途中で中断されていた場合に、その続きから再開する機能のテスト群。
  describe('continueInterrupted', () => {
    it.each(bothLoops)(
      're-submits an orphaned trailing user prompt with Retry semantics ($loop)',
      async ({ shared }) => {
        if (shared) useSharedLoopWithModToolHooks();
        setupMetricsMock();
        // The orphan strip + restore is owned by the Retry send path in
        // client.ts (covered by client.test.ts); here we only assert the
        // continuation hands off to that path with Retry semantics.
        // 日本語: 孤立したユーザーエントリの除去と復元は client.ts の Retry 送信経路が担当している（client.test.ts で検証）。
        // ここでは継続処理が Retry の意味づけでその経路に引き渡すことだけを確認する。
        mockLlmClient.getChat = vi.fn(() => ({
          getDebugResponses: mockGetDebugResponses,
          getHistoryShallow: vi.fn().mockReturnValue([]),
          getHistory: vi
            .fn()
            .mockReturnValue([
              { role: 'user', parts: [{ text: 'do the thing' }] },
            ]),
        }));
        mockLlmClient.sendMessageStream.mockReturnValue(
          createStreamFromEvents([
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 5 },
              },
            },
          ]),
        );

        await runNonInteractive(mockConfig, mockSettings, '', 'prompt-c1', {
          continueInterrupted: true,
        });

        expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
          [{ text: 'do the thing' }],
          expect.any(AbortSignal),
          'prompt-c1',
          expect.objectContaining({
            type: SendMessageType.Retry,
            workflowModeEligible: false,
          }),
        );
      },
    );

    // 【補足】中断されたターンの再実行時に、プランモードのリマインダーを追加する／重複させないことを確認する。
    it.each([
      { name: 'plain prompt', withSnapshot: false, withReminder: false },
      { name: 'catalog snapshot', withSnapshot: true, withReminder: false },
      {
        name: 'catalog and existing reminder',
        withSnapshot: true,
        withReminder: true,
      },
    ])(
      'adds or deduplicates plan reminders on interrupted replay: $name',
      async ({ withSnapshot, withReminder }) => {
        setupMetricsMock();
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
        mockLlmClient.stripOrphanedUserEntriesFromHistory = vi.fn();
        const parts: Part[] = [{ text: 'do the thing' }];
        if (withSnapshot) {
          parts.push(
            getAutoMemorySnapshot(
              [],
              '<system-reminder>CATALOG</system-reminder>',
            )!,
          );
        }
        if (withReminder) {
          parts.unshift({
            text: '<system-reminder>Existing plan reminder</system-reminder>',
          });
        }
        mockLlmClient.getChat = vi.fn(() => ({
          getDebugResponses: mockGetDebugResponses,
          getHistoryShallow: vi.fn().mockReturnValue([]),
          getHistory: vi.fn().mockReturnValue([{ role: 'user', parts }]),
        }));
        mockLlmClient.sendMessageStream.mockReturnValue(
          createStreamFromEvents([
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 5 },
              },
            },
          ]),
        );

        await runNonInteractive(mockConfig, mockSettings, '', 'prompt-c-plan', {
          continueInterrupted: true,
        });

        const [request, , , options] =
          mockLlmClient.sendMessageStream.mock.calls[0]!;
        expect(options).toEqual(
          expect.objectContaining({ type: SendMessageType.Retry }),
        );
        expect(request).toEqual(
          withReminder
            ? parts
            : [
                { text: expect.stringContaining('Plan mode is active.') },
                ...parts,
              ],
        );
      },
    );

    // 【補足】結果が返っていない（宙ぶらりんの）ツール呼び出しを、合成した ToolResult パートで閉じることを確認する。
    // 【補足】LLM API は「ツール呼び出しには必ず対応する結果が必要」なので、これがないと次のリクエストがエラーになる。
    it('closes dangling tool calls with synthesized ToolResult parts', async () => {
      setupMetricsMock();
      mockLlmClient.getChat = vi.fn(() => ({
        getDebugResponses: mockGetDebugResponses,
        getHistoryShallow: vi.fn().mockReturnValue([]),
        getHistory: vi.fn().mockReturnValue([
          {
            role: 'model',
            parts: [{ functionCall: { id: 'call-1', name: 'shell' } }],
          },
        ]),
      }));
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
          },
        ]),
      );

      await runNonInteractive(mockConfig, mockSettings, '', 'prompt-c2', {
        continueInterrupted: true,
      });

      const [request, , , options] =
        mockLlmClient.sendMessageStream.mock.calls[0]!;
      expect(options).toEqual(
        expect.objectContaining({ type: SendMessageType.ToolResult }),
      );
      expect(request).toEqual([
        {
          functionResponse: {
            id: 'call-1',
            name: 'shell',
            response: { error: expect.stringContaining('not recorded') },
          },
        },
      ]);
    });

    // 【補足】継続したツール結果にプランモードのリマインダーを付けても、functionResponse の位置を動かさないことを確認する。
    it('adds plan mode reminders to a continued tool result without moving function responses', async () => {
      setupMetricsMock();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockLlmClient.getChat = vi.fn(() => ({
        getDebugResponses: mockGetDebugResponses,
        getHistoryShallow: vi.fn().mockReturnValue([]),
        getHistory: vi.fn().mockReturnValue([
          {
            role: 'model',
            parts: [{ functionCall: { id: 'call-1', name: 'shell' } }],
          },
        ]),
      }));
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
          },
        ]),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        '',
        'prompt-c-tool-plan',
        {
          continueInterrupted: true,
        },
      );

      const [request, , , options] =
        mockLlmClient.sendMessageStream.mock.calls[0]!;
      expect(options).toEqual(
        expect.objectContaining({ type: SendMessageType.ToolResult }),
      );
      expect(request).toEqual([
        {
          functionResponse: {
            id: 'call-1',
            name: 'shell',
            response: { error: expect.stringContaining('not recorded') },
          },
        },
        { text: expect.stringContaining(SYSTEM_REMINDER_OPEN) },
      ]);
    });

    // 【補足】最後のターンが正常に終わっていたら、継続処理は何もしない（no-op）ことを確認する。
    it('is a no-op when the last turn ended cleanly', async () => {
      setupMetricsMock();
      mockLlmClient.getChat = vi.fn(() => ({
        getDebugResponses: mockGetDebugResponses,
        getHistoryShallow: vi.fn().mockReturnValue([]),
        getHistory: vi
          .fn()
          .mockReturnValue([{ role: 'model', parts: [{ text: 'all done' }] }]),
      }));

      await runNonInteractive(mockConfig, mockSettings, '', 'prompt-c3', {
        continueInterrupted: true,
      });

      expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
    });

    // 【補足】ローカルコマンドが完了した後にキャンセルされたモデルプロンプトは、継続を拒否することを確認する。
    it('refuses a cancelled model prompt after a completed local command', async () => {
      setupMetricsMock();
      const content: Content = {
        role: 'user',
        parts: [{ text: 'do the thing' }],
      };
      markApiHistoryPrompt(content, 'client-A');
      const historyOwner = {
        history: [content],
        unaccountedContextSnapshots: new WeakSet<Part>(),
      } as unknown as LlmChat;
      mockLlmClient.getChat = vi.fn(() => ({
        getDebugResponses: mockGetDebugResponses,
        getHistory: () => LlmChat.prototype.getHistory.call(historyOwner),
        getHistoryShallow: () =>
          LlmChat.prototype.getHistoryShallow.call(historyOwner),
      }));
      mockConfig
        .getChatRecordingService()
        .readActiveTranscriptChain.mockResolvedValue([
          {
            uuid: 'user-A',
            type: 'user',
            promptId: 'client-A',
            daemonPromptId: 'daemon-A',
            message: content,
          },
          {
            uuid: 'cancel-A',
            type: 'system',
            subtype: 'turn_result',
            promptId: 'client-A',
            systemPayload: {
              promptId: 'daemon-A',
              state: 'cancelled',
              cancelledAt: 1,
              cancelReason: 'user',
              endedAt: 2,
            },
          },
          {
            uuid: 'docs-B',
            type: 'user',
            promptId: 'client-B',
            daemonPromptId: 'daemon-B',
            message: { role: 'user', parts: [{ text: '/docs' }] },
          },
          {
            uuid: 'complete-B',
            type: 'system',
            subtype: 'turn_result',
            systemPayload: {
              promptId: 'daemon-B',
              state: 'completed',
              endedAt: 3,
            },
          },
        ]);

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        '',
        'prompt-continue-A',
        { continueInterrupted: true },
      );

      expect(exitCode).toBe(0);
      expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
      expect(processStdoutSpy).toHaveBeenCalledWith(
        expect.stringContaining('No interrupted turn to continue.'),
      );
    });

    // 【補足】旧形式（legacy）の原因不明なキャンセルは、直接の継続を拒否することを確認する。
    it('refuses direct continuation of an unknown legacy cancellation', async () => {
      setupMetricsMock();
      mockConfig
        .getChatRecordingService()
        .readActiveTranscriptChain.mockResolvedValue([
          {
            type: 'system',
            subtype: 'turn_result',
            uuid: 'cancel',
            systemPayload: {
              promptId: 'turn-9',
              state: 'cancelled',
              cancelledAt: 1,
              endedAt: 2,
            },
          },
        ]);
      mockLlmClient.getChat = vi.fn(() => ({
        getDebugResponses: mockGetDebugResponses,
        getHistoryShallow: vi.fn().mockReturnValue([]),
        getHistory: vi
          .fn()
          .mockReturnValue([
            { role: 'user', parts: [{ text: 'do the thing' }] },
          ]),
      }));
      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        '',
        'prompt-c5',
        { continueInterrupted: true },
      );
      expect(exitCode).toBe(0);
      expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
    });
  });

  it('on EPIPE, destroys stdout and returns normally instead of process.exit', async () => {
    // Regression: process.exit(0) on EPIPE bypassed runExitCleanup → flush()
    // and dropped queued JSONL writes for `qwen -p ... | head -1` patterns.
    // process.exit is mocked to throw in beforeEach, so reaching the
    // assertion also proves the bypass route is gone.
    //
    // 日本語
    // リグレッションテスト: EPIPE（パイプの読み手が先に閉じた）時に process.exit(0) すると runExitCleanup → flush() を
    // 迂回してしまい、`qwen -p ... | head -1` のような使い方でキュー済みの JSONL 書き込みが失われていた。
    // process.exit は beforeEach で例外を投げるようモックしているので、アサーションに到達すること自体が迂回経路が無くなった証明になる。
    setupMetricsMock();
    const stdoutDestroySpy = vi
      .spyOn(process.stdout, 'destroy')
      .mockReturnValue(process.stdout);

    mockLlmClient.sendMessageStream.mockImplementation(
      async function* mockStream(): AsyncGenerator<ServerLlmStreamEvent> {
        process.stdout.emit(
          'error',
          Object.assign(new Error('EPIPE'), { code: 'EPIPE' }),
        );
        yield { type: LlmEventType.Content, value: 'Hello' };
        yield {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 0 },
          },
        };
      },
    );

    await runNonInteractive(mockConfig, mockSettings, 'test', 'p1');

    expect(stdoutDestroySpy).toHaveBeenCalled();
  });

  // 【補足】Stop フックのシステムメッセージは、テキストモードでのみ表示される（JSON 系出力を壊さない）ことを確認する。
  it.each([OutputFormat.TEXT, OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'surfaces Stop hook system messages only in text mode (%s)',
    async (format) => {
      setupMetricsMock();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      const warning =
        'Stop hook blocked continuation 2 consecutive times; overriding and ending the turn.';
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents([
          { type: LlmEventType.HookSystemMessage, value: warning },
        ]),
      );
      await runNonInteractive(mockConfig, mockSettings, 'test', 'stop-cap');
      const warnings = processStderrSpy.mock.calls.filter(([text]) =>
        String(text).includes(warning),
      );
      expect(warnings).toHaveLength(format === OutputFormat.TEXT ? 1 : 0);
    },
  );

  // 【補足】キュー済みの Stop フックメッセージの無害化（sanitize）は、テキストモードでのみ行われることを確認する。
  it.each([OutputFormat.TEXT, OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'sanitizes queued Stop hook messages only in text mode (%s)',
    async (format) => {
      setupMetricsMock();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      mockMonitorRegistry.setNotificationCallback.mockImplementation(
        (callback) => {
          if (!callback) return;
          callback(
            'Monitor event',
            '<task-notification>ready</task-notification>',
            {
              monitorId: 'mon_1',
              toolUseId: 'tool_mon_1',
              status: 'running',
              eventCount: 1,
            },
          );
        },
      );
      const warning =
        'Stop hook blocked continuation 2 consecutive times; overriding and ending the turn.';
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'done' },
            ...finishedEvents,
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            {
              type: LlmEventType.HookSystemMessage,
              value: '\u001b[2J' + warning + '\u202e',
            },
            ...finishedEvents,
          ]),
        );
      await runNonInteractive(mockConfig, mockSettings, 'test', 'stop-drain');
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(
        processStderrSpy.mock.calls.filter(([text]) =>
          String(text).includes(warning),
        ),
      ).toHaveLength(format === OutputFormat.TEXT ? 1 : 0);
      const output = processStderrSpy.mock.calls
        .map(([text]) => String(text))
        .join('');
      expect(output).not.toContain('\u001b');
      expect(output).not.toContain('\u202e');
    },
  );

  // 【補足】Stop フックのメッセージに含まれる端末制御文字（エスケープシーケンス等）を無害化することを確認する（端末乗っ取り防止）。
  it('neutralizes terminal control characters in Stop hook system messages', async () => {
    setupMetricsMock();
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        {
          type: LlmEventType.HookSystemMessage,
          value: 'hook says \u001b[2Jhello\u202e',
        },
      ]),
    );
    await runNonInteractive(mockConfig, mockSettings, 'test', 'stop-output');
    const output = processStderrSpy.mock.calls
      .map(([text]) => String(text))
      .join('');
    expect(output).toContain('hook says');
    expect(output).toContain('hello');
    expect(output).not.toContain('\u001b');
    expect(output).not.toContain('\u202e');
  });

  // 【補足】ループ検出（同じ呼び出しの繰り返し）が発生したら非ゼロで終了し、保留中のツール呼び出しはスキップすることを確認する。
  it('returns non-zero and skips pending tool calls after loop detection', async () => {
    setupMetricsMock();
    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        name: 'testTool',
        args: { arg1: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-loop-detected',
      },
    };
    const events: ServerLlmStreamEvent[] = [
      toolCallEvent,
      {
        type: LlmEventType.LoopDetected,
        value: { loopType: LoopType.TURN_TOOL_CALL_CAP },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      'Use a tool',
      'prompt-id-loop-detected',
    );

    expect(exitCode).toBe(1);
    expect(mockCoreExecuteToolCall).not.toHaveBeenCalled();
    expect(processStdoutSpy).not.toHaveBeenCalled();
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('Loop detection halted the run'),
    );
  });

  // 【補足】1 ターンあたりのツール呼び出し上限で停止した場合、設定項目 maxToolCallsPerTurn のヒントを表示することを確認する。
  it('shows the maxToolCallsPerTurn hint when the per-turn cap halts the run', async () => {
    setupMetricsMock();
    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Partial work' },
      {
        type: LlmEventType.LoopDetected,
        value: { loopType: LoopType.TURN_TOOL_CALL_CAP },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      'Long turn',
      'prompt-id-turn-cap',
    );

    expect(exitCode).toBe(1);
    // The cap has its own knob, so the message must point at it rather than
    // claiming the halt cannot be configured away.
    // 日本語: この上限には専用の設定項目があるので、メッセージは「設定では回避できない」と言うのではなく、その設定を指し示す必要がある。
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('`model.maxToolCallsPerTurn`'),
    );
    expect(processStderrSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('cannot be disabled'),
    );
  });

  // 【補足】停止にループ理由が付いている場合、その原因をメッセージで明示することを確認する。
  it('names the cause when the stop carries its loop reason', async () => {
    setupMetricsMock();
    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Partial work' },
      {
        type: LlmEventType.LoopDetected,
        value: {
          loopType: LoopType.TURN_TOOL_CALL_CAP,
          loopReason: LoopReason.EXPLICIT_CAP,
          toolCallCount: 4,
          toolCallLimit: 3,
        },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      'Long turn',
      'prompt-id-turn-cap-reason',
    );

    expect(exitCode).toBe(1);
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'the per-turn tool-call limit set by `model.maxToolCallsPerTurn` (3)',
      ),
    );
  });

  // 【補足】ループ検出で停止したとき、JSON 出力がエラーとしてマークされることを確認する。
  it('marks JSON output as an error when loop detection halts the run', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Partial work' },
      {
        type: LlmEventType.LoopDetected,
        value: { loopType: LoopType.TURN_TOOL_CALL_CAP },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      'Test input',
      'prompt-id-loop-json',
    );

    expect(exitCode).toBe(1);
    const outputCalls = processStdoutSpy.mock.calls.filter(
      (call) => typeof call[0] === 'string',
    );
    const lastOutput = outputCalls.at(-1)?.[0];
    expect(typeof lastOutput).toBe('string');
    const parsed = JSON.parse(lastOutput as string) as Array<{
      type?: string;
      is_error?: boolean;
      error?: { message?: string };
    }>;
    const resultMessage = parsed.find((msg) => msg.type === 'result');
    expect(resultMessage?.is_error).toBe(true);
    expect(resultMessage?.error?.message).toContain(
      'Loop detection halted the run',
    );
  });

  // 【補足】記録（transcript）の finalize に失敗した場合、JSON の最終結果を出す前にそれを報告することを確認する。
  it('finalizes and reports recording failure before the JSON terminal result', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'Answer' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ]),
    );
    const order: string[] = [];
    let recordingFailureListener:
      | ((event: { sessionId: string; error: Error }) => void)
      | undefined;
    (
      mockConfig as unknown as {
        onChatRecordingFailure: (
          listener: (event: { sessionId: string; error: Error }) => void,
        ) => () => void;
        getChatRecordingService: () => {
          finalize: () => void;
          flush: () => Promise<void>;
        };
      }
    ).onChatRecordingFailure = (listener) => {
      recordingFailureListener = listener;
      return vi.fn();
    };
    (
      mockConfig as unknown as {
        getChatRecordingService: () => {
          finalize: () => void;
          flush: () => Promise<void>;
        };
      }
    ).getChatRecordingService = () => ({
      finalize: () => order.push('finalize'),
      flush: async () => {
        order.push('flush');
        recordingFailureListener?.({
          sessionId: 'affected-session',
          error: new Error('/private/transcript.jsonl: ENOSPC'),
        });
        throw new Error('write failed');
      },
    });

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Test input',
      'prompt-recording-failure',
    );

    const output = processStdoutSpy.mock.calls.at(-1)?.[0] as string;
    const messages = JSON.parse(output) as Array<{
      type: string;
      subtype?: string;
      session_id?: string;
      data?: { session_id?: string };
    }>;
    const warningIndex = messages.findIndex(
      (message) => message.subtype === 'session_recording_degraded',
    );
    const resultIndex = messages.findIndex(
      (message) => message.type === 'result',
    );
    expect(order).toEqual(['finalize', 'flush']);
    expect(warningIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBeLessThan(resultIndex);
    expect(messages[warningIndex]).toMatchObject({
      session_id: 'affected-session',
      data: { session_id: 'affected-session' },
    });
    expect(output).not.toContain('/private/transcript.jsonl');
  });

  // 【補足】呼び出し元がストリームアダプターを所有している場合は、flush はするが finalize はしない（所有者に任せる）ことを確認する。
  it('flushes but does not finalize when the caller owns the stream adapter', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    setupMetricsMock();
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'Answer' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ]),
    );
    const finalize = vi.fn();
    const flush = vi.fn().mockResolvedValue(undefined);
    (
      mockConfig as unknown as {
        getChatRecordingService: () => {
          finalize: () => void;
          flush: () => Promise<void>;
        };
      }
    ).getChatRecordingService = () => ({ finalize, flush });
    const adapter = new StreamJsonOutputAdapter(mockConfig, false);

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Test input',
      'prompt-caller-owned-adapter',
      { adapter },
    );

    expect(flush).toHaveBeenCalledOnce();
    expect(finalize).not.toHaveBeenCalled();
  });

  // 【補足】単一のツール呼び出しを実行し、その結果をモデルに返して応答を得る基本フローを確認する（両ループで）。
  it.each(bothLoops)(
    'should handle a single tool call and respond ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      setupMetricsMock();
      const toolCallEvent: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-1',
          name: 'testTool',
          args: { arg1: 'value1' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-2',
        },
      };
      const toolResponse: Part[] = [{ text: 'Tool response' }];
      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: toolResponse,
        executionStatus: 'success',
      });

      const firstCallEvents: ServerLlmStreamEvent[] = [toolCallEvent];
      const secondCallEvents: ServerLlmStreamEvent[] = [
        { type: LlmEventType.Content, value: 'Final answer' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 10 } },
        },
      ];

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(createStreamFromEvents(firstCallEvents))
        .mockReturnValueOnce(createStreamFromEvents(secondCallEvents));

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Use a tool',
        'prompt-id-2',
        { humanInput: { text: 'ultracode use a tool' } },
      );

      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(mockCoreExecuteToolCall).toHaveBeenCalledWith(
        mockConfig,
        expect.objectContaining({ name: 'testTool' }),
        expect.any(AbortSignal),
        expect.objectContaining({
          outputUpdateHandler: expect.any(Function),
        }),
      );
      // Verify first call has type: UserQuery
      // 日本語: 1 回目の呼び出しが type: UserQuery であることを確認
      expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
        1,
        [{ text: 'Use a tool' }],
        expect.any(AbortSignal),
        'prompt-id-2',
        {
          type: SendMessageType.UserQuery,
          workflowModeEligible: true,
          modelOverride: undefined,
          submittedPrompt: 'Use a tool',
          humanInput: { text: 'ultracode use a tool' },
          ...(shared ? { onPromptAdmitted: expect.any(Function) } : {}),
        },
      );

      // Verify second call (after tool execution) has type: ToolResult
      // 日本語: 2 回目（ツール実行後）の呼び出しが type: ToolResult であることを確認
      expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
        2,
        [{ text: 'Tool response' }],
        expect.any(AbortSignal),
        'prompt-id-2',
        { type: SendMessageType.ToolResult, workflowModeEligible: false },
      );
      expect(processStdoutSpy).toHaveBeenCalledWith('Final answer\n');
      // Verify recordCompletedToolCall is called with the tool name and args.
      // 日本語: recordCompletedToolCall がツール名と引数付きで呼ばれることを確認する。
      expect(mockLlmClient.recordCompletedToolCall).toHaveBeenCalledWith(
        'testTool',
        { arg1: 'value1' },
      );
      // Verify getPendingMemoryTaskPromises is called at the end of the session.
      // 日本語: セッションの最後に getPendingMemoryTaskPromises が呼ばれることを確認する。
      expect(mockLlmClient.getPendingMemoryTaskPromises).toHaveBeenCalled();
    },
  );

  // 【補足】実行側でキャンセルしたツール呼び出しも、その結果（キャンセル）を記録することを確認する（両ループで）。
  it.each(bothLoops)(
    'records the result of a tool call the run cancelled ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      setupMetricsMock();
      const recordToolResult = vi.fn();
      (
        mockConfig as Config & {
          getChatRecordingService: () => {
            recordToolResult: typeof recordToolResult;
            finalize: ReturnType<typeof vi.fn>;
            flush: ReturnType<typeof vi.fn>;
          };
        }
      ).getChatRecordingService = () => ({
        recordToolResult,
        finalize: vi.fn(),
        flush: vi.fn().mockResolvedValue(undefined),
      });
      const controller = new AbortController();
      mockCoreExecuteToolCall.mockImplementation(
        async (_config: unknown, request: { callId: string; name: string }) => {
          controller.abort();
          const error = new Error('Tool call cancelled by user.');
          return {
            callId: request.callId,
            responseParts: [
              {
                functionResponse: {
                  id: request.callId,
                  name: request.name,
                  response: { error: error.message },
                },
              },
            ],
            resultDisplay: error.message,
            error,
            errorType: ToolErrorType.EXECUTION_FAILED,
            executionStatus: 'cancelled',
          };
        },
      );
      const request = (callId: string): ServerLlmStreamEvent => ({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId,
          name: 'testTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-cancel',
        },
      });
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([request('cancelled-1')]),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Use a tool',
        'prompt-cancel',
        { abortController: controller },
      ).catch(() => undefined);

      expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
      expect(
        recordToolResult.mock.calls.map((call) => call[1]?.callId),
      ).toEqual(['cancelled-1']);
    },
  );

  // 【補足】managed memory（会話から自動抽出して保存する記憶）のバックグラウンド処理が、
  // 【補足】正常終了・エラー・SIGINT・予算切れといった各終端経路でどう待機・解放されるかを検証するテスト群。
  describe('managed memory settlement on terminal paths', () => {
    let finishMemory: (count: number) => void;
    let rejectMemory: (error: Error) => void;
    let memoryTask: Promise<number>;

    beforeEach(() => {
      setupMetricsMock();
      memoryTask = new Promise<number>((resolve, reject) => {
        finishMemory = resolve;
        rejectMemory = reject;
      });
      mockLlmClient.getPendingMemoryTaskPromises.mockReturnValueOnce([
        memoryTask,
      ]);
    });

    // 【補足】メモリの drain（完了待ち）中に stderr 書き込みが失敗しても、配信済みの結果を重複出力しないことを確認する。
    it.each(['SIGINT', 'budget'] as const)(
      'does not duplicate a delivered result when %s stderr fails during memory drain',
      async (reason) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
          OutputFormat.STREAM_JSON,
        );
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        if (reason === 'budget') {
          vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(1);
        }
        mockLlmClient.sendMessageStream.mockReturnValue(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Completed answer' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        );
        const controller = new AbortController();
        const beforeSigint = process.listeners('SIGINT');
        const beforeAbort = getEventListeners(controller.signal, 'abort');
        const stderrError = new Error('stderr write failed after result');
        let failedWrites = 0;
        processStderrSpy.mockImplementation(() => {
          if (controller.signal.aborted && failedWrites === 0) {
            failedWrites++;
            throw stderrError;
          }
          return true;
        });
        const onResultEmitted = vi.fn();
        let settled = false;
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'Complete then cancel',
          'abort-after-result',
          { abortController: controller, onResultEmitted },
        )
          .catch((error: unknown) => error)
          .finally(() => {
            settled = true;
          });
        try {
          await vi.waitFor(() =>
            expect(
              mockLlmClient.getPendingMemoryTaskPromises,
            ).toHaveBeenCalledOnce(),
          );
          expect(onResultEmitted).toHaveBeenCalledOnce();
          expect(settled).toBe(false);
          if (reason === 'budget') await vi.advanceTimersByTimeAsync(1_000);
          else process.emit('SIGINT');
          await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
          // This handler is already inside the outer catch. A stderr failure
          // propagates; it must not recursively retry or duplicate the result.
          // 日本語: このハンドラーは既に外側の catch の中にいる。stderr の失敗はそのまま伝播させ、再帰的なリトライや結果の重複をしてはならない。
          await expect(run).resolves.toBe(stderrError);
          expect(process.exit).not.toHaveBeenCalled();
          expect(failedWrites).toBe(1);
          const frames = processStdoutSpy.mock.calls.flatMap(
            ([chunk]) => JSON.parse(String(chunk)) as CLIMessage | CLIMessage[],
          );
          expect(frames.filter((frame) => frame.type === 'result')).toEqual([
            expect.objectContaining({ is_error: false }),
          ]);
          expect(onResultEmitted).toHaveBeenCalledOnce();
          // The unresolved task remains available for a later invocation.
          // 日本語: 未解決のタスクは、後の呼び出しで使えるよう残しておく。
          expect(
            mockLlmClient.consumePendingMemoryTaskPromises,
          ).not.toHaveBeenCalled();
          expect(
            mockLlmClient.removePendingMemoryTaskPromises,
          ).toHaveBeenCalledExactlyOnceWith([]);
          expect(process.listeners('SIGINT')).toEqual(beforeSigint);
          expect(getEventListeners(controller.signal, 'abort')).toEqual(
            beforeAbort,
          );
        } finally {
          vi.useRealTimers();
          finishMemory(0);
        }
      },
    );

    // 【補足】中断以外のエラーで終わった一回限りの実行では、メモリ drain の待ち時間に上限があることを確認する。
    it('bounds the one-shot memory drain on a non-abort error terminal', async () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // The one-shot shape (llm.tsx calls runNonInteractive with no
      // options, so no memoryWaitStopSignal): a failed run whose memory
      // extraction is in flight must not stay alive forever after its
      // error envelope is already on the wire (R6-2).
      //
      // 日本語
      // 一回限りの形（llm.tsx はオプションなしで runNonInteractive を呼ぶので memoryWaitStopSignal がない）:
      // メモリ抽出が実行中のまま失敗した実行は、エラー結果を既に出力し終えた後に永遠に生き続けてはならない（R6-2）。
      const failure = new Error('gateway failed before any content');
      mockLlmClient.sendMessageStream.mockImplementationOnce(
        async function* () {
          yield Promise.reject(failure);
        },
      );
      let drainEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        drainEntered = resolve;
      });
      let drainCalls = 0;
      mockLlmClient.getPendingMemoryTaskPromises
        .mockReset()
        .mockImplementation(() => {
          drainCalls += 1;
          if (drainCalls === 1) {
            drainEntered();
            return [memoryTask];
          }
          return [];
        });
      let settled = false;
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'fail with an extraction in flight',
        'one-shot-error-drain',
      )
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      try {
        // The drain holds the memory task and its bounded window just
        // armed; vi.waitFor is avoided here because it advances the fake
        // clock and would eat the window's budget.
        // 日本語: drain はメモリタスクを保持し、上限付きの待機時間が始まったところ。vi.waitFor はフェイクタイマーの時計を進めて
        // 待機時間の予算を消費してしまうので、ここでは使わない。
        await entered.promise;
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
        // The run settles with its original error outcome, and stopping
        // the wait neither cancels the task nor drops its identity.
        // 日本語: 実行は元のエラー結果で確定し、待機の停止によってタスクがキャンセルされたり識別情報が失われたりしない。
        await expect(run).resolves.toBe(failure);
        expect(
          mockLlmClient.removePendingMemoryTaskPromises,
        ).toHaveBeenCalledWith([]);
      } finally {
        vi.useRealTimers();
        finishMemory(0);
      }
    });

    // 【補足】成功で終わった場合は、失敗時の待機上限を超えてもメモリ処理の完了を待つことを確認する。
    it('waits past the failure window for memory on a success terminal', async () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // The success terminal keeps the invocation alive for the memory
      // writes its own turn started, bounded only by the run's abort —
      // the base behavior (R6-2): advancing past the failure window must
      // not end the wait while a task is still in flight.
      //
      // 日本語
      // 成功終端では、自身のターンが開始したメモリ書き込みのために呼び出しを生かしておき、上限は実行の abort だけ
      // （基本動作、R6-2）。失敗時の待機時間を過ぎても、タスクが実行中なら待機を終えてはならない。
      mockLlmClient.sendMessageStream.mockImplementationOnce(
        async function* () {
          yield { type: LlmEventType.Content, value: 'Done' };
          yield {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 1 },
            },
          };
        },
      );
      let drainEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        drainEntered = resolve;
      });
      let drainCalls = 0;
      mockLlmClient.getPendingMemoryTaskPromises
        .mockReset()
        .mockImplementation(() => {
          drainCalls += 1;
          if (drainCalls === 1) {
            drainEntered();
            return [memoryTask];
          }
          return [];
        });
      let settled = false;
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'succeed with an extraction in flight',
        'one-shot-success-drain',
      )
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      try {
        await entered.promise;
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(6_000);
        expect(settled).toBe(false);
        finishMemory(0);
        await vi.waitFor(() => expect(settled).toBe(true), { timeout: 500 });
        await expect(run).resolves.toBe(0);
      } finally {
        vi.useRealTimers();
        finishMemory(0);
      }
    });

    // 【補足】中断されたメモリ処理を、次回の呼び出しのために追跡対象として残すことを確認する。
    it.each([
      { interruption: 'during memory drain', mixed: false },
      { interruption: 'before catch drain', mixed: false },
      { interruption: 'during memory drain with mixed tasks', mixed: true },
    ])(
      'keeps interrupted memory tracked for the next invocation after interruption $interruption',
      async ({ interruption, mixed }) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
          OutputFormat.STREAM_JSON,
        );
        const rejectedTask = Promise.reject(new Error('Memory write failed'));
        void rejectedTask.catch(() => undefined);
        const queueOwner = {
          pendingMemoryTaskPromises: mixed
            ? [Promise.resolve(2), rejectedTask, memoryTask]
            : [memoryTask],
        };
        const clientOwner = queueOwner as unknown as LlmClient;
        mockLlmClient.getPendingMemoryTaskPromises
          .mockReset()
          .mockImplementation(() =>
            LlmClient.prototype.getPendingMemoryTaskPromises.call(clientOwner),
          );
        mockLlmClient.removePendingMemoryTaskPromises.mockImplementation(
          (tasks: ReadonlyArray<Promise<number>>) =>
            LlmClient.prototype.removePendingMemoryTaskPromises.call(
              clientOwner,
              tasks,
            ),
        );
        mockLlmClient.consumePendingMemoryTaskPromises.mockImplementation(() =>
          LlmClient.prototype.consumePendingMemoryTaskPromises.call(
            clientOwner,
          ),
        );
        let finishNewTask!: (count: number) => void;
        const newTask = new Promise<number>((resolve) => {
          finishNewTask = resolve;
        });
        const abortController = new AbortController();
        const signalListeners = process.listeners('SIGINT');
        const firstResult = vi.fn();
        mockLlmClient.sendMessageStream.mockImplementation(() => {
          if (interruption === 'before catch drain') {
            abortController.abort(new TurnInterruptedError());
            throw abortController.signal.reason;
          }
          return createStreamFromEvents([
            { type: LlmEventType.Content, value: 'First answer' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]);
        });
        let firstSettled = false;
        const firstRun = runNonInteractive(
          mockConfig,
          mockSettings,
          'First input',
          'prompt-interrupted-memory-first',
          {
            abortController,
            recoverableCancellation: true,
            onResultEmitted: firstResult,
          },
        ).finally(() => {
          firstSettled = true;
        });
        let secondRun: Promise<number> | undefined;
        let secondSettled = false;
        const secondResult = vi.fn();

        try {
          await vi.waitFor(() => expect(firstResult).toHaveBeenCalledOnce());
          await vi.waitFor(() =>
            expect(
              mockLlmClient.getPendingMemoryTaskPromises,
            ).toHaveBeenCalled(),
          );
          if (interruption !== 'before catch drain') {
            expect(firstSettled).toBe(false);
            if (mixed) queueOwner.pendingMemoryTaskPromises.push(newTask);
            abortController.abort(new TurnInterruptedError());
          }
          await expect(firstRun).resolves.toBe(130);
          expect(process.exit).not.toHaveBeenCalled();
          expect(process.listeners('SIGINT')).toEqual(signalListeners);
          expect(getEventListeners(abortController.signal, 'abort')).toEqual(
            [],
          );
          expect(queueOwner.pendingMemoryTaskPromises).toHaveLength(
            mixed ? 2 : 1,
          );
          expect(queueOwner.pendingMemoryTaskPromises[0]).toBe(memoryTask);
          if (mixed) {
            expect(queueOwner.pendingMemoryTaskPromises[1]).toBe(newTask);
          }

          mockLlmClient.sendMessageStream.mockImplementation(() =>
            createStreamFromEvents([
              { type: LlmEventType.Content, value: 'Second answer' },
              {
                type: LlmEventType.Finished,
                value: {
                  reason: undefined,
                  usageMetadata: { totalTokenCount: 1 },
                },
              },
            ]),
          );
          secondRun = runNonInteractive(
            mockConfig,
            mockSettings,
            'Second input',
            'prompt-interrupted-memory-second',
            { recoverableCancellation: true, onResultEmitted: secondResult },
          ).finally(() => {
            secondSettled = true;
          });
          await vi.waitFor(() => expect(secondResult).toHaveBeenCalledOnce());
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(secondSettled).toBe(false);
          expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
        } finally {
          finishMemory(1);
          finishNewTask(3);
          await firstRun;
          if (secondRun) await secondRun;
        }
        await expect(secondRun).resolves.toBe(0);
        expect(process.exit).not.toHaveBeenCalled();
        expect(queueOwner.pendingMemoryTaskPromises).toEqual([]);
        expect(
          mockLlmClient.consumePendingMemoryTaskPromises,
        ).not.toHaveBeenCalled();
        expect(process.listeners('SIGINT')).toEqual(signalListeners);
      },
    );

    // 【補足】メモリ待機を停止しても、成功したターン自体はキャンセルしないことを確認する。
    it.each([false, true])(
      'stops the memory wait without cancelling a successful turn (already stopped=%s)',
      async (alreadyStopped) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
          OutputFormat.STREAM_JSON,
        );
        mockLlmClient.sendMessageStream.mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Answer' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        );
        const abortController = new AbortController();
        const memoryWaitStopController = new AbortController();
        const signalListeners = process.listeners('SIGINT');
        const abortListeners = getEventListeners(
          abortController.signal,
          'abort',
        );
        const stopListeners = getEventListeners(
          memoryWaitStopController.signal,
          'abort',
        );
        if (alreadyStopped) memoryWaitStopController.abort();
        const flushOutput = vi.fn().mockResolvedValue(undefined);
        const modSession = {
          initialize: vi.fn().mockResolvedValue(undefined),
          flushLogs: vi.fn(),
          flushOutput,
          discardSubmittedPrompts: () => {},
          notePersonPrompt: () => {},
          submitPrompt: () => ({ text: '', context: undefined }),
          hasSubmittedPrompts: () => false,
          takeSubmittedPrompt: () => undefined,
          hasToolHooks: () => false,
          syncSession: () => Promise.resolve(undefined),
          startTurn: () => undefined,
        } as unknown as ModSession;
        const onResultEmitted = vi.fn();
        let settled = false;
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'Test input',
          'prompt-memory-wait-stop',
          {
            abortController,
            memoryWaitStopSignal: memoryWaitStopController.signal,
            modSession,
            onResultEmitted,
          },
        )
          .catch((error: unknown) => error)
          .finally(() => {
            settled = true;
          });

        try {
          await vi.waitFor(() =>
            expect(
              mockLlmClient.getPendingMemoryTaskPromises,
            ).toHaveBeenCalledOnce(),
          );
          expect(onResultEmitted).toHaveBeenCalledOnce();
          expect(flushOutput).toHaveBeenCalled();
          if (!alreadyStopped) {
            expect(settled).toBe(false);
            memoryWaitStopController.abort();
          }
          await vi.waitFor(() => expect(settled).toBe(true));
          await expect(run).resolves.toBe(0);
          expect(abortController.signal.aborted).toBe(false);
          expect(process.exit).not.toHaveBeenCalled();
          expect(onResultEmitted).toHaveBeenCalledOnce();
          const results = processStdoutSpy.mock.calls
            .map(([chunk]) => JSON.parse(String(chunk)) as CLIMessage)
            .filter((message) => message.type === 'result');
          expect(results).toEqual([
            expect.objectContaining({ is_error: false, result: 'Answer' }),
          ]);
          expect(
            mockLlmClient.removePendingMemoryTaskPromises,
          ).toHaveBeenCalledExactlyOnceWith([]);
          expect(process.listeners('SIGINT')).toEqual(signalListeners);
          expect(getEventListeners(abortController.signal, 'abort')).toEqual(
            abortListeners,
          );
          expect(
            getEventListeners(memoryWaitStopController.signal, 'abort'),
          ).toEqual(stopListeners);
        } finally {
          finishMemory(0);
          await run;
        }
      },
    );

    // 【補足】キャンセル（SIGINT / 予算）が起きたら、保留中のメモリ処理の待機をやめることを確認する。
    it.each([
      { cancellation: 'SIGINT before catch', beforeCatch: true },
      { cancellation: 'SIGINT during catch drain', beforeCatch: false },
      { cancellation: 'wall-time budget during catch drain', budget: true },
      {
        cancellation: 'recoverable interrupt before catch',
        beforeCatch: true,
        recoverable: true,
      },
      {
        cancellation: 'recoverable interrupt during catch drain',
        recoverable: true,
      },
      {
        cancellation: 'SIGINT with memory wait stopped',
        memoryWaitStopped: true,
      },
      {
        cancellation: 'budget with memory wait stopped',
        budget: true,
        memoryWaitStopped: true,
      },
    ])(
      'stops waiting for pending memory on $cancellation',
      async ({ beforeCatch, budget, recoverable, memoryWaitStopped }) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
          OutputFormat.STREAM_JSON,
        );
        if (budget) {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          // Below the one-shot drain's default window (5 s) so the budget
          // cancellation is still what releases the wait.
          // 日本語: 一回限りの drain のデフォルト待機時間（5 秒）より短くし、待機を解放するのが予算キャンセルであるようにする。
          vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(2);
        }
        const abortController = new AbortController();
        const memoryWaitStopController = new AbortController();
        const signalListeners = process.listeners('SIGINT');
        const abortListeners = getEventListeners(
          abortController.signal,
          'abort',
        );
        if (memoryWaitStopped) {
          abortController.signal.addEventListener(
            'abort',
            () => memoryWaitStopController.abort(),
            { once: true },
          );
        }
        const cancel = () => {
          if (recoverable) {
            abortController.abort(new TurnInterruptedError());
          } else {
            process.emit('SIGINT');
          }
        };
        const executionError = new Error('Model stream failed');
        mockLlmClient.sendMessageStream.mockImplementation(() => {
          if (beforeCatch) cancel();
          throw executionError;
        });
        const adapter = new StreamJsonOutputAdapter(mockConfig, false);
        const emitResult = vi.spyOn(adapter, 'emitResult');
        const onResultEmitted = vi.fn();
        let settled = false;
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'Test input',
          'prompt-memory-cancellation',
          {
            adapter,
            abortController,
            memoryWaitStopSignal: memoryWaitStopped
              ? memoryWaitStopController.signal
              : undefined,
            recoverableCancellation: recoverable,
            onResultEmitted,
          },
        )
          .catch((error: unknown) => error)
          .finally(() => {
            settled = true;
          });

        try {
          await vi.waitFor(() =>
            expect(onResultEmitted).toHaveBeenCalledOnce(),
          );
          if (!beforeCatch) {
            await vi.waitFor(() =>
              expect(
                mockLlmClient.getPendingMemoryTaskPromises,
              ).toHaveBeenCalledOnce(),
            );
            expect(settled).toBe(false);
            expect(abortController.signal.aborted).toBe(false);
            if (budget) {
              await vi.advanceTimersByTimeAsync(10_000);
              vi.useRealTimers();
            } else {
              cancel();
            }
          }
          expect(abortController.signal.aborted).toBe(true);
          if (memoryWaitStopped) {
            expect(memoryWaitStopController.signal.aborted).toBe(true);
          }

          // Memory has no completion timer: cancellation must finish the run
          // while it remains pending, before the fixture releases it below.
          // 日本語: メモリには完了タイマーがない。下でフィクスチャが解放する前、保留中のままでもキャンセルによって実行を終えなければならない。
          await vi.waitFor(() => expect(settled).toBe(true));
          if (recoverable) {
            await expect(run).resolves.toBe(130);
            expect(process.exit).not.toHaveBeenCalled();
          } else {
            await expect(run).resolves.toEqual(
              new Error(`process.exit(${budget ? 55 : 130}) called`),
            );
            expect(process.exit).toHaveBeenCalledExactlyOnceWith(
              budget ? 55 : 130,
            );
          }
          rejectMemory(new Error('Memory task failed after cancellation'));
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(emitResult).toHaveBeenCalledOnce();
          expect(onResultEmitted).toHaveBeenCalledOnce();
          expect(process.listeners('SIGINT')).toEqual(signalListeners);
          expect(getEventListeners(abortController.signal, 'abort')).toEqual(
            abortListeners,
          );
        } finally {
          vi.useRealTimers();
          finishMemory(0);
          await run;
        }
      },
    );

    // 【補足】メモリ処理が保留中のまま、各終端の後でも SIGINT に正しく反応することを確認する。
    it.each([
      'success',
      'structured success',
      'GLOBAL_TOOL_CALL_DUPLICATE',
      'drain-turn loop detection',
      'drain-turn structured success',
      'TEXT loop detection',
      'TEXT already reported error',
    ] as const)(
      'honors SIGINT while memory remains pending after %s',
      async (terminal) => {
        const textMode = terminal.startsWith('TEXT');
        const structured = terminal.endsWith('structured success');
        const drainTurn = terminal.startsWith('drain-turn');
        const duplicate = terminal === 'GLOBAL_TOOL_CALL_DUPLICATE';
        const loop = duplicate || terminal.endsWith('loop detection');
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
          textMode ? OutputFormat.TEXT : OutputFormat.STREAM_JSON,
        );
        if (structured) {
          vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
            type: 'object',
            properties: { summary: { type: 'string' } },
            required: ['summary'],
          });
          mockCoreExecuteToolCall.mockResolvedValue({
            responseParts: [{ text: 'ok' }],
          });
        }
        const terminalEvent: ServerLlmStreamEvent = structured
          ? {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'memory-cancel-structured',
                name: 'structured_output',
                args: { summary: 'done' },
                isClientInitiated: false,
                prompt_id: 'prompt-memory-terminal-cancel',
              },
            }
          : loop
            ? {
                type: LlmEventType.LoopDetected,
                value: { loopType: LoopType.TURN_TOOL_CALL_CAP },
              }
            : terminal === 'TEXT already reported error'
              ? {
                  type: LlmEventType.Error,
                  value: {
                    error: { message: '429 Too Many Requests', status: 429 },
                  },
                }
              : {
                  type: LlmEventType.Finished,
                  value: {
                    reason: undefined,
                    usageMetadata: { totalTokenCount: 1 },
                  },
                };
        if (drainTurn) {
          mockMonitorRegistry.setNotificationCallback.mockImplementation(
            (callback) => {
              callback?.(
                'Monitor ready',
                '<task-notification>ready</task-notification>',
                {
                  monitorId: 'memory-cancel-monitor',
                  toolUseId: 'memory-cancel-tool',
                  status: 'running',
                  eventCount: 1,
                },
              );
            },
          );
          mockLlmClient.sendMessageStream.mockReturnValueOnce(
            createStreamFromEvents([
              {
                type: LlmEventType.Finished,
                value: {
                  reason: undefined,
                  usageMetadata: { totalTokenCount: 1 },
                },
              },
            ]),
          );
        }
        if (duplicate) {
          vi.mocked(mockConfig.getMaxToolCalls).mockReturnValue(1);
          const toolCall: ServerLlmStreamEvent = {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'memory-cancel-duplicate',
              providerCallId: 'memory-cancel-duplicate',
              name: 'testTool',
              args: { arg1: 'value1' },
              isClientInitiated: false,
              prompt_id: 'prompt-memory-terminal-cancel',
            },
          };
          mockCoreExecuteToolCall.mockResolvedValue({
            responseParts: [{ text: 'Tool response' }],
          });
          mockLlmClient.sendMessageStream
            .mockReturnValueOnce(createStreamFromEvents([toolCall]))
            .mockReturnValueOnce(createStreamFromEvents([toolCall]))
            .mockReturnValueOnce(createStreamFromEvents([toolCall]));
        } else {
          mockLlmClient.sendMessageStream.mockReturnValueOnce(
            createStreamFromEvents([terminalEvent]),
          );
        }
        const abortController = new AbortController();
        const signalListeners = process.listeners('SIGINT');
        const abortListeners = getEventListeners(
          abortController.signal,
          'abort',
        );
        const onResultEmitted = vi.fn();
        let settled = false;
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'Test input',
          'prompt-memory-terminal-cancel',
          { abortController, onResultEmitted },
        )
          .catch((error: unknown) => error)
          .finally(() => {
            settled = true;
          });

        try {
          await vi.waitFor(() =>
            expect(
              mockLlmClient.getPendingMemoryTaskPromises,
            ).toHaveBeenCalledOnce(),
          );
          expect(settled).toBe(false);
          expect(onResultEmitted).toHaveBeenCalledTimes(textMode ? 0 : 1);
          // Returning a terminal helper without awaiting it must not remove
          // the invocation's signal handlers while that helper still waits.
          // 日本語: 終端処理ヘルパーを await せずに返しても、そのヘルパーがまだ待機している間は、呼び出しのシグナルハンドラーを外してはならない。
          expect(process.listeners('SIGINT')).toHaveLength(
            signalListeners.length + 1,
          );
          process.emit('SIGINT');
          expect(abortController.signal.aborted).toBe(true);
          await vi.waitFor(() => expect(settled).toBe(true));
          await expect(run).resolves.toEqual(
            new Error('process.exit(130) called'),
          );
          expect(process.exit).toHaveBeenCalledExactlyOnceWith(130);
          if (textMode) {
            expect(processStdoutSpy).not.toHaveBeenCalled();
            expect(processStderrSpy).toHaveBeenCalledTimes(2);
            expect(
              processStderrSpy.mock.calls.map(([chunk]) => String(chunk)),
            ).toEqual([
              expect.stringContaining(
                terminal === 'TEXT loop detection'
                  ? 'Loop detection halted the run (turn_tool_call_cap:'
                  : '429 Too Many Requests',
              ),
              'Operation cancelled.\n',
            ]);
          } else {
            const results = processStdoutSpy.mock.calls
              .flatMap(
                ([chunk]) =>
                  JSON.parse(String(chunk)) as CLIMessage | CLIMessage[],
              )
              .filter((message) => message.type === 'result');
            expect(results).toEqual([
              expect.objectContaining(
                loop
                  ? {
                      is_error: true,
                      error: {
                        message: expect.stringContaining(
                          duplicate
                            ? LoopType.GLOBAL_TOOL_CALL_DUPLICATE
                            : LoopType.TURN_TOOL_CALL_CAP,
                        ),
                      },
                    }
                  : {
                      is_error: false,
                      ...(structured
                        ? { structured_result: { summary: 'done' } }
                        : {}),
                    },
              ),
            ]);
            expect(onResultEmitted).toHaveBeenCalledOnce();
          }
          expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(
            duplicate ? 3 : drainTurn ? 2 : 1,
          );
          expect(process.listeners('SIGINT')).toEqual(signalListeners);
          expect(getEventListeners(abortController.signal, 'abort')).toEqual(
            abortListeners,
          );
        } finally {
          finishMemory(0);
          await run;
        }
      },
    );

    // 【補足】1 つの結果を返した後でも、保留中のメモリ処理が終わるまで次の継続ターンを直列化（待たせる）ことを確認する。
    it('serializes real continued turns behind pending memory after one result', async () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      mockLlmClient.getChat.mockReturnValue({
        getDebugResponses: mockGetDebugResponses,
        getHistoryShallow: vi.fn().mockReturnValue([]),
        getHistory: vi.fn().mockReturnValue([
          {
            role: 'user',
            parts: [{ text: 'Continue the interrupted work' }],
          },
        ]),
      });
      mockLlmClient.sendMessageStream.mockImplementation(() =>
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Answer' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
          },
        ]),
      );
      const adapter = new StreamJsonOutputAdapter(mockConfig, false);
      const emitResult = vi.spyOn(adapter, 'emitResult');
      const onResultEmitted = vi.fn();
      const options = { adapter, onResultEmitted, continueInterrupted: true };
      const runFirst = runNonInteractive(
        mockConfig,
        mockSettings,
        '',
        'prompt-memory-continued-first',
        options,
      );
      // Match the caller's serialization boundary using real invocations:
      // receiving a result alone must not release the next invocation.
      // 日本語: 本物の呼び出しを使って呼び出し元の直列化の境界に合わせる。結果を受け取っただけでは次の呼び出しを解放してはならない。
      const runSecond = runFirst.then(() =>
        runNonInteractive(
          mockConfig,
          mockSettings,
          '',
          'prompt-memory-continued-second',
          options,
        ),
      );
      const runs = Promise.all([runFirst, runSecond]);
      void runs.catch(() => undefined);

      try {
        await vi.waitFor(() =>
          expect(
            mockLlmClient.getPendingMemoryTaskPromises,
          ).toHaveBeenCalledOnce(),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(emitResult).toHaveBeenCalledOnce();
        expect(onResultEmitted).toHaveBeenCalledOnce();
        expect(mockLlmClient.sendMessageStream).toHaveBeenCalledExactlyOnceWith(
          [{ text: 'Continue the interrupted work' }],
          expect.any(AbortSignal),
          'prompt-memory-continued-first',
          expect.objectContaining({ type: SendMessageType.Retry }),
        );

        finishMemory(1);
        await expect(runs).resolves.toEqual([0, 0]);
        expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(mockLlmClient.sendMessageStream).toHaveBeenLastCalledWith(
          [{ text: 'Continue the interrupted work' }],
          expect.any(AbortSignal),
          'prompt-memory-continued-second',
          expect.objectContaining({ type: SendMessageType.Retry }),
        );
        expect(emitResult).toHaveBeenCalledTimes(2);
        expect(onResultEmitted).toHaveBeenCalledTimes(2);
        expect(process.exit).not.toHaveBeenCalled();
      } finally {
        finishMemory(0);
        await runs;
      }
    });

    // 【補足】各種終端（スキーマエラー等）の結果をメモリ確定前に出力し、その後メモリを待ってから戻ることを確認する。
    it.each([
      { terminal: 'schema error', drainTurn: false, format: OutputFormat.JSON },
      {
        terminal: 'structured success',
        drainTurn: false,
        format: OutputFormat.STREAM_JSON,
      },
      {
        terminal: 'structured success',
        drainTurn: true,
        format: OutputFormat.STREAM_JSON,
      },
    ])(
      'emits $terminal before memory settles and waits before returning (drain=$drainTurn)',
      async ({ terminal, drainTurn, format }) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
        vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
        });
        const structuredResult = { summary: 'done' };
        const plainTextTurn: ServerLlmStreamEvent[] = [
          { type: LlmEventType.Content, value: 'Plain text answer' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
          },
        ];
        if (drainTurn) {
          mockMonitorRegistry.setNotificationCallback.mockImplementation(
            (callback) => {
              callback?.(
                'Monitor ready',
                '<task-notification>ready</task-notification>',
                {
                  monitorId: 'memory-test-monitor',
                  toolUseId: 'memory-test-tool',
                  status: 'running',
                  eventCount: 1,
                },
              );
            },
          );
          mockLlmClient.sendMessageStream.mockReturnValueOnce(
            createStreamFromEvents(plainTextTurn),
          );
        }
        mockLlmClient.sendMessageStream.mockReturnValueOnce(
          createStreamFromEvents(
            terminal === 'schema error'
              ? plainTextTurn
              : [
                  {
                    type: LlmEventType.ToolCallRequest,
                    value: {
                      callId: 'memory-test-structured',
                      name: 'structured_output',
                      args: structuredResult,
                      isClientInitiated: false,
                      prompt_id: 'prompt-memory-schema',
                    },
                  },
                ],
          ),
        );
        mockCoreExecuteToolCall.mockResolvedValue({
          responseParts: [{ text: 'ok' }],
        });
        const onResultEmitted = vi.fn();
        let settled = false;
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'Return structured output',
          'prompt-memory-schema',
          { onResultEmitted },
        ).finally(() => {
          settled = true;
        });
        const results = () =>
          processStdoutSpy.mock.calls
            .flatMap(
              ([chunk]) =>
                JSON.parse(String(chunk)) as CLIMessage | CLIMessage[],
            )
            .filter((message) => message.type === 'result');

        try {
          await vi.waitFor(() =>
            expect(onResultEmitted).toHaveBeenCalledOnce(),
          );
          expect(results()).toEqual([
            expect.objectContaining(
              terminal === 'schema error'
                ? {
                    is_error: true,
                    error: {
                      message: expect.stringContaining('structured_output'),
                    },
                  }
                : { is_error: false, structured_result: structuredResult },
            ),
          ]);
          expect(
            mockLlmClient.getPendingMemoryTaskPromises,
          ).toHaveBeenCalledOnce();
          expect(settled).toBe(false);
          finishMemory(1);
          await expect(run).resolves.toBe(terminal === 'schema error' ? 1 : 0);
          expect(results()).toHaveLength(1);
          expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(
            drainTurn ? 2 : 1,
          );
        } finally {
          finishMemory(0);
          await run;
        }
      },
    );

    // 【補足】stream-json でスキーマエラーは 1 回だけ出力され、その後に混在するメモリタスクの確定を待つことを確認する。
    it('emits one stream-JSON schema error before mixed memory tasks settle', async () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      vi.mocked(mockConfig.getJsonSchema).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      });
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Plain text answer' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
          },
        ]),
      );
      let finishSecondMemory!: (count: number) => void;
      let rejectSecondMemory!: (error: Error) => void;
      const secondMemoryTask = new Promise<number>((resolve, reject) => {
        finishSecondMemory = resolve;
        rejectSecondMemory = reject;
      });
      mockLlmClient.getPendingMemoryTaskPromises
        .mockReset()
        .mockReturnValue([])
        .mockReturnValueOnce([memoryTask, secondMemoryTask]);
      const onResultEmitted = vi.fn();
      let settled = false;
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'Return structured output',
        'prompt-memory-schema-mixed',
        { onResultEmitted },
      ).finally(() => {
        settled = true;
      });

      try {
        await vi.waitFor(() => expect(onResultEmitted).toHaveBeenCalledOnce());
        const outputAtResult = processStdoutSpy.mock.calls.map(([chunk]) =>
          String(chunk),
        );
        const results = outputAtResult
          .map((chunk) => JSON.parse(chunk) as CLIMessage)
          .filter((message) => message.type === 'result');
        expect(results).toEqual([
          expect.objectContaining({
            is_error: true,
            error: { message: expect.stringContaining('structured_output') },
          }),
        ]);
        expect(settled).toBe(false);
        finishMemory(1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        rejectSecondMemory(new Error('Memory task failed'));
        await expect(run).resolves.toBe(1);
        expect(onResultEmitted).toHaveBeenCalledOnce();
        expect(
          processStdoutSpy.mock.calls.map(([chunk]) => String(chunk)),
        ).toEqual(outputAtResult);
        expect(
          mockLlmClient.removePendingMemoryTaskPromises,
        ).toHaveBeenCalledWith([memoryTask, secondMemoryTask]);
      } finally {
        finishMemory(0);
        finishSecondMemory(0);
        await run;
      }
    });

    // 【補足】ループ検出や報告済みエラーで終わる TEXT モードでも、出力を重複させずにメモリを drain することを確認する。
    it.each(['loop detection', 'already reported error'] as const)(
      'drains memory before leaving TEXT mode after %s without duplicating output',
      async (terminal) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
          OutputFormat.TEXT,
        );
        mockLlmClient.sendMessageStream.mockReturnValueOnce(
          createStreamFromEvents([
            terminal === 'loop detection'
              ? {
                  type: LlmEventType.LoopDetected,
                  value: { loopType: LoopType.TURN_TOOL_CALL_CAP },
                }
              : {
                  type: LlmEventType.Error,
                  value: {
                    error: { message: '429 Too Many Requests', status: 429 },
                  },
                },
          ]),
        );
        const onResultEmitted = vi.fn();
        let settled = false;
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'Test input',
          'prompt-memory-text-error',
          { onResultEmitted },
        )
          .catch((error: unknown) => error)
          .finally(() => {
            settled = true;
          });

        try {
          await vi.waitFor(() =>
            expect(
              mockLlmClient.getPendingMemoryTaskPromises,
            ).toHaveBeenCalledOnce(),
          );
          expect(settled).toBe(false);
          expect(processStderrSpy).toHaveBeenCalledTimes(1);
          expect(processStderrSpy).toHaveBeenCalledWith(
            expect.stringContaining(
              terminal === 'loop detection'
                ? 'Loop detection halted the run'
                : '429 Too Many Requests',
            ),
          );
          rejectMemory(new Error('Memory task failed'));
          if (terminal === 'loop detection') {
            await expect(run).resolves.toBe(1);
          } else {
            await expect(run).resolves.toBeInstanceOf(AlreadyReportedError);
          }
          expect(processStderrSpy).toHaveBeenCalledTimes(1);
          expect(processStdoutSpy).not.toHaveBeenCalled();
          expect(onResultEmitted).not.toHaveBeenCalled();
        } finally {
          finishMemory(0);
          await run;
        }
      },
    );

    // 【補足】生成成功後に終端出力の emit / flush が失敗した場合、その出力エラーが保持（報告）されることを確認する。
    it.each(['emit', 'flush'] as const)(
      'preserves output error after successful generation when terminal %s fails',
      async (failure) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
          OutputFormat.STREAM_JSON,
        );
        mockLlmClient.sendMessageStream.mockReturnValueOnce(
          createStreamFromEvents([
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        );
        const outputError = new Error('Output failed');
        const retryError = new Error('Error output also failed');
        const adapter = new StreamJsonOutputAdapter(mockConfig, false);
        const emitResult = vi.spyOn(adapter, 'emitResult');
        const flushOutput = vi.fn().mockResolvedValue(undefined);
        if (failure === 'emit') {
          emitResult
            .mockImplementationOnce(() => {
              throw outputError;
            })
            .mockImplementation(() => {
              throw retryError;
            });
        } else {
          flushOutput.mockRejectedValueOnce(outputError);
        }
        const modSession = {
          initialize: vi.fn().mockResolvedValue(undefined),
          flushLogs: vi.fn(),
          flushOutput,
          discardSubmittedPrompts: () => {},
          notePersonPrompt: () => {},
          submitPrompt: () => ({ text: '', context: undefined }),
          hasSubmittedPrompts: () => false,
          takeSubmittedPrompt: () => undefined,
          hasToolHooks: () => false,
          syncSession: () => Promise.resolve(undefined),
          startTurn: () => undefined,
        } as unknown as ModSession;
        const onResultEmitted = vi.fn();
        let settled = false;
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'Test input',
          'prompt-memory-success-output-failure',
          { adapter, modSession, onResultEmitted },
        )
          .catch((error: unknown) => error)
          .finally(() => {
            settled = true;
          });

        try {
          await vi.waitFor(() =>
            expect(
              mockLlmClient.getPendingMemoryTaskPromises,
            ).toHaveBeenCalledOnce(),
          );
          expect(emitResult).toHaveBeenCalledOnce();
          expect(emitResult).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ isError: false }),
          );
          expect(onResultEmitted).toHaveBeenCalledTimes(
            failure === 'emit' ? 0 : 1,
          );
          expect(flushOutput).toHaveBeenCalledTimes(failure === 'emit' ? 0 : 1);
          expect(settled).toBe(false);
          rejectMemory(new Error('Memory task failed'));
          await expect(run).resolves.toBe(outputError);
          expect(emitResult).toHaveBeenCalledTimes(failure === 'emit' ? 2 : 1);
          if (failure === 'emit') {
            expect(emitResult).toHaveBeenNthCalledWith(
              2,
              expect.objectContaining({
                isError: true,
                errorMessage: outputError.message,
              }),
            );
          }
          expect(onResultEmitted).toHaveBeenCalledTimes(
            failure === 'emit' ? 0 : 1,
          );
          const results = processStdoutSpy.mock.calls
            .map(([chunk]) => JSON.parse(String(chunk)) as CLIMessage)
            .filter((message) => message.type === 'result');
          expect(results).toEqual(
            failure === 'emit'
              ? []
              : [expect.objectContaining({ is_error: false })],
          );
        } finally {
          finishMemory(0);
          await run;
        }
      },
    );

    // 【補足】終端出力が失敗しても、メモリは drain し、実行エラーを保持することを確認する。
    it.each(['emit', 'flush'] as const)(
      'drains memory when terminal output %s fails and preserves the execution error',
      async (failure) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
          OutputFormat.STREAM_JSON,
        );
        const executionError = new Error('Execution failed');
        mockLlmClient.sendMessageStream.mockImplementation(() => {
          throw executionError;
        });
        const outputError = new Error('Output failed');
        const adapter = new StreamJsonOutputAdapter(mockConfig, false);
        const emitResult = vi.spyOn(adapter, 'emitResult');
        const flushOutput = vi.fn().mockResolvedValue(undefined);
        if (failure === 'emit') {
          emitResult.mockImplementation(() => {
            throw outputError;
          });
        } else {
          flushOutput.mockRejectedValueOnce(outputError);
        }
        const modSession = {
          initialize: vi.fn().mockResolvedValue(undefined),
          flushLogs: vi.fn(),
          flushOutput,
          discardSubmittedPrompts: () => {},
          notePersonPrompt: () => {},
          submitPrompt: () => ({ text: '', context: undefined }),
          hasSubmittedPrompts: () => false,
          takeSubmittedPrompt: () => undefined,
          hasToolHooks: () => false,
          syncSession: () => Promise.resolve(undefined),
          startTurn: () => undefined,
        } as unknown as ModSession;
        const onResultEmitted = vi.fn();
        let settled = false;
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'Test input',
          'prompt-memory-output-failure',
          { adapter, modSession, onResultEmitted },
        )
          .catch((error: unknown) => error)
          .finally(() => {
            settled = true;
          });

        try {
          await vi.waitFor(() =>
            expect(
              mockLlmClient.getPendingMemoryTaskPromises,
            ).toHaveBeenCalledOnce(),
          );
          expect(emitResult).toHaveBeenCalledOnce();
          expect(onResultEmitted).toHaveBeenCalledTimes(
            failure === 'emit' ? 0 : 1,
          );
          expect(flushOutput).toHaveBeenCalledTimes(failure === 'emit' ? 0 : 1);
          expect(settled).toBe(false);
          rejectMemory(new Error('Memory task failed'));
          await expect(run).resolves.toBe(executionError);
          expect(emitResult).toHaveBeenCalledOnce();
          expect(onResultEmitted).toHaveBeenCalledTimes(
            failure === 'emit' ? 0 : 1,
          );
        } finally {
          finishMemory(0);
          await run;
        }
      },
    );
  });

  // 【補足】ツールが選んだ「ターン全体用モデル」が、次のリクエストで使われることを確認する（両ループで）。
  it.each(bothLoops)(
    'uses a tool-selected full-turn model for the next request ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      setupMetricsMock();
      const model = 'qwen3-vl-plus\0';
      mockCoreExecuteToolCall.mockImplementation(
        async (_config, request, _signal, options) => {
          if (request.callId === 'tool-image') {
            expect(options.onToolResultFullTurnModel?.(model)).toBe(true);
            return {
              responseParts: [{ text: 'Tool response with image' }],
              modelOverride: model,
            };
          }
          return {
            responseParts: [{ text: 'Skill response' }],
            modelOverride: undefined,
          };
        },
      );
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-image',
                name: 'screenshot_tool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'prompt-tool-image',
              },
            },
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'skill-after-image',
                name: 'skill_tool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'prompt-tool-image',
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Image understood' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Use the screenshot tool',
        'prompt-tool-image',
      );

      expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
        2,
        [{ text: 'Tool response with image' }, { text: 'Skill response' }],
        expect.any(AbortSignal),
        'prompt-tool-image',
        {
          type: SendMessageType.ToolResult,
          workflowModeEligible: false,
          modelOverride: model,
        },
      );
    },
  );

  // 【補足】同じバッチ内でツールが矛盾するモデルを選んだ場合は拒否することを確認する。
  it.each(bothLoops)(
    'rejects a conflicting tool-selected full-turn model within a batch ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      setupMetricsMock();
      const first = 'qwen3-vl-plus\0';
      const second = 'qwen3-vl-max\0';
      const accepted: Record<string, boolean> = {};
      mockCoreExecuteToolCall.mockImplementation(
        async (_config, request, _signal, options) => {
          if (request.callId === 'tool-image-a') {
            accepted['a'] = options.onToolResultFullTurnModel?.(first) ?? false;
            return {
              responseParts: [{ text: 'first image' }],
              modelOverride: first,
            };
          }
          if (request.callId === 'tool-image-b') {
            accepted['b'] =
              options.onToolResultFullTurnModel?.(second) ?? false;
            return {
              responseParts: [{ text: 'second image' }],
              modelOverride: second,
            };
          }
          return {
            responseParts: [{ text: 'other' }],
            modelOverride: undefined,
          };
        },
      );
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-image-a',
                name: 'screenshot_tool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'prompt-tool-image',
              },
            },
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-image-b',
                name: 'screenshot_tool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'prompt-tool-image',
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Image understood' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Use the screenshot tool',
        'prompt-tool-image',
      );

      expect(accepted['a']).toBe(true);
      expect(accepted['b']).toBe(false);
      expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
        2,
        [{ text: 'first image' }, { text: 'second image' }],
        expect.any(AbortSignal),
        'prompt-tool-image',
        {
          type: SendMessageType.ToolResult,
          workflowModeEligible: false,
          modelOverride: first,
        },
      );
    },
  );

  // 【補足】drain 項目内で矛盾するモデル選択があった場合も拒否することを確認する。
  it.each(bothLoops)(
    'rejects a conflicting tool-selected full-turn model in a drain item ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      setupMetricsMock();
      const first = 'qwen3-vl-plus\0';
      const second = 'qwen3-vl-max\0';
      const accepted: Record<string, boolean> = {};

      let notificationCallback:
        | ((
            displayText: string,
            modelText: string,
            meta: { agentId: string; toolUseId?: string; status: string },
          ) => void)
        | null = null;
      mockBackgroundTaskRegistry.setNotificationCallback.mockImplementation(
        (cb) => {
          notificationCallback = cb;
        },
      );

      mockCoreExecuteToolCall.mockImplementation(
        async (_config, request, _signal, options) => {
          if (request.callId === 'tool-main') {
            notificationCallback?.('Agent done', 'Agent completed', {
              agentId: 'bg-1',
              status: 'completed',
            });
            return { responseParts: [{ text: 'main tool done' }] };
          }
          if (request.callId === 'drain-tool-a') {
            accepted['a'] = options.onToolResultFullTurnModel?.(first) ?? false;
            return {
              responseParts: [{ text: 'drain image a' }],
              modelOverride: first,
            };
          }
          if (request.callId === 'drain-tool-b') {
            accepted['b'] =
              options.onToolResultFullTurnModel?.(second) ?? false;
            return {
              responseParts: [{ text: 'drain image b' }],
              modelOverride: second,
            };
          }
          return {
            responseParts: [{ text: 'other' }],
            modelOverride: undefined,
          };
        },
      );

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-main',
                name: 'some_tool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'prompt-drain',
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Main done' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'drain-tool-a',
                name: 'screenshot_tool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'prompt-drain',
              },
            },
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'drain-tool-b',
                name: 'screenshot_tool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'prompt-drain',
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Drain done' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Do something',
        'prompt-drain',
      );

      expect(accepted['a']).toBe(true);
      expect(accepted['b']).toBe(false);
      expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
        4,
        [{ text: 'drain image a' }, { text: 'drain image b' }],
        expect.any(AbortSignal),
        'prompt-drain/automatic/3',
        { type: SendMessageType.ToolResult, modelOverride: first },
      );
    },
  );

  // 【補足】並列ツール実行のテスト群。モデルが 1 ターンで複数のツール呼び出しを返したとき、
  // 【補足】読み取り系（Kind.Read 等の concurrency-safe）は並列、編集系（Kind.Edit 等の副作用あり）は直列で実行する
  // 【補足】「パーティション分け」と、同時実行数・予算上限・結果の順序を検証する。対話モードのスケジューラと同じ挙動が目標。
  describe('parallel tool execution', () => {
    const finishTurn: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'done' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
      },
    ];

    function toolCallEvents(
      ids: string[],
      name: string,
      promptId: string,
    ): ServerLlmStreamEvent[] {
      return ids.map((callId) => ({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId,
          name,
          args: {},
          isClientInitiated: false,
          prompt_id: promptId,
        },
      }));
    }

    // 【補足】enter_plan_mode（プランモード移行）は同じバッチの他のツールから隔離し、スキップされた呼び出しを予算に数えないことを確認する。
    it.each(bothLoops)(
      'isolates enter_plan_mode from headless siblings without charging skipped calls to the budget ($loop)',
      async ({ shared }) => {
        setupMetricsMock();
        if (shared) useSharedLoopWithModToolHooks();
        const recordToolResult = vi.fn();
        (
          mockConfig as Config & {
            getChatRecordingService: () => {
              recordToolResult: typeof recordToolResult;
              finalize: ReturnType<typeof vi.fn>;
              flush: ReturnType<typeof vi.fn>;
            };
          }
        ).getChatRecordingService = () => ({
          recordToolResult,
          finalize: vi.fn(),
          flush: vi.fn().mockResolvedValue(undefined),
        });
        vi.mocked(mockConfig.getMaxToolCalls).mockReturnValue(1);
        vi.mocked(mockToolRegistry.getTool).mockImplementation(
          (name: string) =>
            ({
              kind:
                name === ToolNames.READ_FILE
                  ? Kind.Read
                  : name === ToolNames.WRITE_FILE
                    ? Kind.Edit
                    : Kind.Other,
            }) as unknown as ReturnType<typeof mockToolRegistry.getTool>,
        );
        mockCoreExecuteToolCall.mockImplementation(
          async (
            _config: unknown,
            request: { callId: string; name: string },
          ) => ({
            responseParts: [
              {
                functionResponse: {
                  id: request.callId,
                  name: request.name,
                  response: { output: 'entered plan mode' },
                },
              },
            ],
            resultDisplay: 'entered plan mode',
          }),
        );

        mockLlmClient.sendMessageStream
          .mockReturnValueOnce(
            createStreamFromEvents([
              ...toolCallEvents(
                ['write-before-entry'],
                ToolNames.WRITE_FILE,
                'p-plan-boundary',
              ),
              ...toolCallEvents(
                ['enter-plan'],
                ToolNames.ENTER_PLAN_MODE,
                'p-plan-boundary',
              ),
              ...toolCallEvents(
                ['read-after-entry-1', 'read-after-entry-2'],
                ToolNames.READ_FILE,
                'p-plan-boundary',
              ),
            ]),
          )
          .mockReturnValueOnce(createStreamFromEvents(finishTurn));

        await runNonInteractive(
          mockConfig,
          mockSettings,
          'enter plan mode',
          'p-plan-boundary',
        );

        expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
        expect(mockCoreExecuteToolCall.mock.calls[0][1]).toMatchObject({
          callId: 'enter-plan',
          name: ToolNames.ENTER_PLAN_MODE,
        });
        const nextTurnParts = mockLlmClient.sendMessageStream.mock
          .calls[1][0] as Part[];
        expect(nextTurnParts.map((part) => part.functionResponse?.id)).toEqual([
          'write-before-entry',
          'enter-plan',
          'read-after-entry-1',
          'read-after-entry-2',
        ]);
        expect(nextTurnParts[0].functionResponse?.response).toEqual({
          error: PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
        });
        expect(nextTurnParts[1].functionResponse?.response).toEqual({
          output: 'entered plan mode',
        });
        expect(nextTurnParts[2].functionResponse?.response).toEqual({
          error: PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
        });
        expect(nextTurnParts[3].functionResponse?.response).toEqual({
          error: PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE,
        });
        expect(
          recordToolResult.mock.calls
            .map((call) => call[1])
            .filter((metadata) => metadata.callId !== 'enter-plan')
            .map((metadata) => metadata.executionStatus),
        ).toEqual(['not_started', 'not_started', 'not_started']);
      },
    );

    it('stamps a Goal turn’s tool results with the permit that asked for them', async () => {
      // The evidence catalog derives provenance from this stamp; without it a
      // headless Goal produces no `external_fact` at all, so a completion can
      // only ever cite the model's own words and the verifier refuses it.
      //
      // 日本語
      // 証拠カタログ（evidence catalog）はこの刻印（stamp）から出所（provenance）を導出する。これがないと
      // headless Goal は `external_fact` を一切生成せず、完了報告はモデル自身の言葉しか引用できなくなり、検証役に拒否される。
      setupMetricsMock();
      const recordToolResult = vi.fn();
      (
        mockConfig as Config & {
          getChatRecordingService: () => {
            recordToolResult: typeof recordToolResult;
            finalize: ReturnType<typeof vi.fn>;
            flush: ReturnType<typeof vi.fn>;
          };
        }
      ).getChatRecordingService = () => ({
        recordToolResult,
        finalize: vi.fn(),
        flush: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(mockToolRegistry.getTool).mockImplementation(
        (name) =>
          ({ name, kind: Kind.Read }) as unknown as ReturnType<
            typeof mockToolRegistry.getTool
          >,
      );
      vi.mocked(mockToolRegistry.isDeferredAndHidden).mockImplementation(
        (name) => name === ToolNames.GET_GOAL || name === ToolNames.UPDATE_GOAL,
      );
      const permit = { goalId: 'g-1', revision: 2, turnId: 't-1' };
      mockCoreExecuteToolCall.mockImplementation(
        async (
          _config: unknown,
          request: { callId: string; name: string },
        ) => ({
          responseParts: [
            {
              functionResponse: {
                id: request.callId,
                name: request.name,
                response:
                  request.callId === 'shell-failed'
                    ? { error: 'command failed' }
                    : { output: 'ok' },
              },
            },
          ],
          resultDisplay:
            request.callId === 'shell-failed' ? 'command failed' : 'ok',
          ...(request.callId === 'shell-failed'
            ? {
                error: new Error('command failed'),
                errorType: ToolErrorType.EXECUTION_FAILED,
              }
            : {}),
        }),
      );
      const goalToolCall = (
        callId: string,
        name: string,
        args: Record<string, unknown> = {},
      ) => ({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId,
          name,
          args,
          isClientInitiated: false,
          prompt_id: 'p-goal',
          goalContext: permit,
        },
      });
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            goalToolCall('shell-1', ToolNames.READ_FILE),
            goalToolCall('goal-read', ToolNames.GET_GOAL),
            goalToolCall('goal-update-bridged', ToolNames.TOOL_CALL, {
              name: ToolNames.UPDATE_GOAL,
              arguments: {},
            }),
            goalToolCall('shell-failed', ToolNames.SHELL),
          ] as unknown as ServerLlmStreamEvent[]),
        )
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'work the goal',
        'p-goal',
      );

      const optionsByCallId = new Map(
        recordToolResult.mock.calls.map((call) => [call[1]?.callId, call[2]]),
      );
      // An ordinary tool becomes citable external evidence...
      // 日本語: 通常のツールは引用可能な外部証拠になる...
      expect(optionsByCallId.get('shell-1')).toEqual({ goalContext: permit });
      // ...while the Goal's own reads stay out of the catalog.
      // 日本語: ...一方で Goal 自身の読み取りはカタログに入れない。
      expect(optionsByCallId.get('goal-read')).toEqual({
        goalContext: permit,
        provenance: 'goal_runtime',
      });
      expect(optionsByCallId.get('goal-update-bridged')).toEqual({
        goalContext: permit,
        provenance: 'goal_runtime',
      });
      // A failed command is evidence too -- it is exactly what an
      // `infeasible` completion cites -- so the stamp must not depend on the
      // tool succeeding.
      // 日本語: 失敗したコマンドも証拠になる（まさに `infeasible`（実現不可能）の完了報告が引用するもの）。
      // したがって刻印はツールの成功に依存してはならない。
      expect(
        recordToolResult.mock.calls.find(
          (call) => call[1]?.callId === 'shell-failed',
        )?.[1],
      ).toMatchObject({ status: 'error' });
      expect(optionsByCallId.get('shell-failed')).toEqual({
        goalContext: permit,
      });
    });

    // 【補足】Goal ターン外のツール結果には許可証を刻印しないことを確認する。
    it('leaves tool results outside a Goal turn unstamped', async () => {
      setupMetricsMock();
      const recordToolResult = vi.fn();
      (
        mockConfig as Config & {
          getChatRecordingService: () => {
            recordToolResult: typeof recordToolResult;
            finalize: ReturnType<typeof vi.fn>;
            flush: ReturnType<typeof vi.fn>;
          };
        }
      ).getChatRecordingService = () => ({
        recordToolResult,
        finalize: vi.fn(),
        flush: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(mockToolRegistry.getTool).mockReturnValue({
        kind: Kind.Read,
      } as unknown as ReturnType<typeof mockToolRegistry.getTool>);
      mockCoreExecuteToolCall.mockImplementation(
        async (
          _config: unknown,
          request: { callId: string; name: string },
        ) => ({
          responseParts: [
            {
              functionResponse: {
                id: request.callId,
                name: request.name,
                response: { output: 'ok' },
              },
            },
          ],
          resultDisplay: 'ok',
        }),
      );
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents(
            toolCallEvents(['plain-1'], ToolNames.READ_FILE, 'p-plain'),
          ),
        )
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'plain work',
        'p-plain',
      );

      expect(recordToolResult).toHaveBeenCalled();
      for (const call of recordToolResult.mock.calls) {
        expect(call[2]).toBeUndefined();
      }
    });

    // 【補足】読み取り専用のシェル呼び出しの同時実行数が、フック有無などの条件に応じて制限されることを確認する。
    it.each([
      ['no hooks', false, ['git status', 'git status'], 2],
      ['a PreToolUse hook', true, ['git status', 'git status'], 1],
      [
        'a skill earlier in the batch',
        false,
        ['skill', 'git status', 'git status'],
        1,
      ],
    ])(
      'limits read-only shell call concurrency with %s',
      async (_label, preToolUseHook, commands, maxInFlight) => {
        setupMetricsMock();
        Object.assign(mockConfig, {
          getDisableAllHooks: () => false,
          hasHooksForEvent: (event: string) =>
            preToolUseHook && event === 'PreToolUse',
        });
        vi.mocked(mockToolRegistry.getTool).mockImplementation(
          (name: string) =>
            ({
              kind: name === ToolNames.SKILL ? Kind.Other : Kind.Execute,
            }) as unknown as ReturnType<typeof mockToolRegistry.getTool>,
        );
        let inFlight = 0;
        let peak = 0;
        mockCoreExecuteToolCall.mockImplementation(
          async (_config: unknown, req: { callId: string; name: string }) => {
            if (req.name !== ToolNames.SKILL) {
              inFlight += 1;
              peak = Math.max(peak, inFlight);
              await new Promise((resolve) => setTimeout(resolve, 10));
              inFlight -= 1;
            }
            return { responseParts: [{ text: `resp-${req.callId}` }] };
          },
        );
        mockLlmClient.sendMessageStream
          .mockReturnValueOnce(
            createStreamFromEvents(
              commands.map((command, index) => ({
                type: LlmEventType.ToolCallRequest,
                value: {
                  callId: `shell-${index}`,
                  name: command === 'skill' ? ToolNames.SKILL : ToolNames.SHELL,
                  args: command === 'skill' ? {} : { command },
                  isClientInitiated: false,
                  prompt_id: 'p-shell',
                },
              })),
            ),
          )
          .mockReturnValueOnce(createStreamFromEvents(finishTurn));

        await runNonInteractive(mockConfig, mockSettings, 'go', 'p-shell');

        expect(peak).toBe(maxInFlight);
      },
    );

    it('runs a batch of concurrency-safe tool calls concurrently', async () => {
      setupMetricsMock();
      // Kind.Read is concurrency-safe, so the whole batch is one parallel
      // partition (mirrors the interactive scheduler).
      // 日本語: Kind.Read は並行実行しても安全（concurrency-safe）なので、バッチ全体が 1 つの並列パーティションになる（対話モードのスケジューラと同じ）。
      vi.mocked(mockToolRegistry.getTool).mockReturnValue({
        kind: Kind.Read,
      } as unknown as ReturnType<typeof mockToolRegistry.getTool>);

      const total = 3;
      const startOrder: string[] = [];
      let started = 0;
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      // Each call blocks on `gate`, which only opens once EVERY call in the
      // batch has started. Under the old one-at-a-time loop, call #2 never
      // starts until call #1 resolves — but call #1 is parked on the gate, so
      // the gate never opens and the run deadlocks (the test then times out).
      // Reaching `started === total` therefore proves the batch ran in
      // parallel.
      //
      // 日本語
      // 各呼び出しは `gate` で待機し、gate はバッチ内の「すべての」呼び出しが開始して初めて開く。
      // 以前の 1 件ずつ実行するループでは、呼び出し #1 が完了するまで #2 は開始しないが、#1 は gate で止まっているので
      // gate は開かずデッドロックする（テストはタイムアウトする）。したがって `started === total` に到達することが、
      // バッチが並列に実行された証明になる。
      mockCoreExecuteToolCall.mockImplementation(
        async (_config: unknown, req: { callId: string }) => {
          startOrder.push(req.callId);
          started += 1;
          if (started === total) openGate();
          await gate;
          return { responseParts: [{ text: `resp-${req.callId}` }] };
        },
      );

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents(
            toolCallEvents(
              ['tool-1', 'tool-2', 'tool-3'],
              'read',
              'p-parallel',
            ),
          ),
        )
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      await runNonInteractive(mockConfig, mockSettings, 'go', 'p-parallel');

      expect(started).toBe(total);
      expect(startOrder).toEqual(['tool-1', 'tool-2', 'tool-3']);
      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(total);
    });

    // 【補足】ブリッジ（別ツールを包んで呼ぶ envelope 形式の呼び出し）も、引数が object / string どちらでも並列化されることを確認する。
    it.each(['object', 'string'])('parallelizes %s bridges', async (format) => {
      setupMetricsMock();
      const targetName = 'mcp__docs__read';
      vi.mocked(mockToolRegistry.getTool).mockImplementation(
        (name: string) =>
          (name === targetName
            ? { name: targetName, kind: Kind.Read }
            : undefined) as unknown as ReturnType<
            typeof mockToolRegistry.getTool
          >,
      );
      vi.mocked(mockToolRegistry.isDeferredAndHidden).mockImplementation(
        (name: string) => name === targetName,
      );

      const total = 2;
      let started = 0;
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      // R4-6: capture what production actually hands to executeToolCall —
      // the envelope must survive partitioning (a refactor forwarding the
      // computed unwrapped request would run the hidden target under its
      // own name and desync the provider's function-call/response names).
      //
      // 日本語
      // R4-6: 本番コードが executeToolCall に実際に渡すものを捕捉する。envelope（包み）はパーティション分けを経ても
      // そのまま残らなければならない（計算済みの展開後リクエストを渡すようなリファクタリングをすると、隠れた対象ツールが
      // 自分の名前で実行され、プロバイダー側の function-call / response の名前が食い違ってしまう）。
      const executedRequests: Array<{
        callId: string;
        name: string;
        args: Record<string, unknown>;
      }> = [];
      mockCoreExecuteToolCall.mockImplementation(
        async (_config, request, _signal, options) => {
          executedRequests.push({
            callId: request.callId,
            name: request.name,
            args: request.args as Record<string, unknown>,
          });
          started += 1;
          if (started === total) openGate();
          await gate;
          const response = {
            responseParts: [
              {
                functionResponse: {
                  id: request.callId,
                  name: ToolNames.TOOL_CALL,
                  response: { output: 'ok' },
                },
              },
            ],
          };
          await options.onAllToolCallsComplete?.([
            {
              status: 'success',
              request: {
                ...request,
                name: targetName,
                args: { path: request.callId },
              },
              response,
              durationMs: 1,
            } as never,
          ]);
          return response;
        },
      );

      const bridgeEvents = ['bridge-1', 'bridge-2'].map((callId) => ({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId,
          name: ToolNames.TOOL_CALL,
          args: {
            name: targetName,
            arguments:
              format === 'string'
                ? JSON.stringify({ path: callId })
                : { path: callId },
          },
          isClientInitiated: false,
          prompt_id: 'p-bridge-parallel',
        },
      })) as ServerLlmStreamEvent[];
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(createStreamFromEvents(bridgeEvents))
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'read both',
        'p-bridge-parallel',
      );

      expect(started).toBe(total);
      expect(executedRequests).toHaveLength(2);
      for (const req of executedRequests) {
        const args = { path: req.callId };
        expect(req.name).toBe(ToolNames.TOOL_CALL);
        expect(req.args).toEqual({
          name: targetName,
          arguments: format === 'string' ? JSON.stringify(args) : args,
        });
      }
      expect(mockLlmClient.recordCompletedToolCall).toHaveBeenCalledWith(
        targetName,
        { path: 'bridge-1' },
      );
      expect(mockLlmClient.recordCompletedToolCall).toHaveBeenCalledWith(
        targetName,
        { path: 'bridge-2' },
      );
    });

    it('degrades a malformed string-arguments envelope without throwing', async () => {
      // A truncated model output leaves `arguments` as unparseable text; the
      // partition predicate must pass the envelope through untouched (the
      // bridge's own refusal downstream) rather than throw synchronously and
      // abort the headless turn.
      //
      // 日本語
      // モデル出力が途中で切れると `arguments` が解析不能なテキストになる。パーティション判定はその envelope を
      // 手を加えずに通す（拒否は下流のブリッジ自身が行う）べきで、同期的に例外を投げて headless ターンを中断してはならない。
      setupMetricsMock();
      const targetName = 'mcp__docs__read';
      vi.mocked(mockToolRegistry.getTool).mockImplementation(
        (name: string) =>
          (name === targetName
            ? { name: targetName, kind: Kind.Read }
            : undefined) as unknown as ReturnType<
            typeof mockToolRegistry.getTool
          >,
      );
      vi.mocked(mockToolRegistry.isDeferredAndHidden).mockImplementation(
        (name: string) => name === targetName,
      );

      const executedNames: string[] = [];
      mockCoreExecuteToolCall.mockImplementation(async (_config, request) => {
        executedNames.push(request.name);
        return {
          responseParts: [
            {
              functionResponse: {
                id: request.callId,
                name: request.name,
                response: { output: 'ok' },
              },
            },
          ],
        };
      });

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'bridge-bad',
                name: ToolNames.TOOL_CALL,
                args: { name: targetName, arguments: '{"path":' },
                isClientInitiated: false,
                prompt_id: 'p-bridge-malformed',
              },
            },
          ] as ServerLlmStreamEvent[]),
        )
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      await expect(
        runNonInteractive(
          mockConfig,
          mockSettings,
          'read',
          'p-bridge-malformed',
        ),
      ).resolves.not.toThrow();
      // The envelope survived to execution untouched (not unwrapped, not
      // thrown on): the bridge itself produces the graceful refusal.
      // 日本語: envelope は手つかずのまま（展開も例外もなく）実行まで届いた。穏当な拒否はブリッジ自身が生成する。
      expect(executedNames).toEqual([ToolNames.TOOL_CALL]);
    });

    // 【補足】並列実行の完了順がばらばらでも、結果はリクエスト順に確定してモデルへ返すことを確認する。
    it('finalizes concurrent results in request order despite out-of-order completion', async () => {
      setupMetricsMock();
      vi.mocked(mockToolRegistry.getTool).mockReturnValue({
        kind: Kind.Read,
      } as unknown as ReturnType<typeof mockToolRegistry.getTool>);

      const resolvers: Record<string, () => void> = {};
      mockCoreExecuteToolCall.mockImplementation(
        (_config: unknown, req: { callId: string }) =>
          new Promise((resolve) => {
            resolvers[req.callId] = () =>
              resolve({
                responseParts: [
                  {
                    functionResponse: {
                      id: req.callId,
                      name: req.callId,
                      response: { output: `r-${req.callId}` },
                    },
                  },
                ],
              });
          }),
      );

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents(
            toolCallEvents(['a', 'b', 'c'], 'read', 'p-order'),
          ),
        )
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      const run = runNonInteractive(mockConfig, mockSettings, 'go', 'p-order');
      // Wait for all three to launch, then resolve them out of order.
      // 日本語: 3 つすべての起動を待ってから、順不同で解決させる。
      await vi.waitFor(() =>
        expect(Object.keys(resolvers).sort()).toEqual(['a', 'b', 'c']),
      );
      resolvers['c']();
      resolvers['a']();
      resolvers['b']();
      await run;

      // The next model turn must receive the tool responses in the original
      // request order a, b, c — not the completion order c, a, b.
      // 日本語: 次のモデルターンは、完了順 c, a, b ではなく、元のリクエスト順 a, b, c でツール応答を受け取らなければならない。
      const nextTurnParts = mockLlmClient.sendMessageStream.mock
        .calls[1][0] as Part[];
      const ids = nextTurnParts
        .map((part) => part.functionResponse?.id)
        .filter((id): id is string => id === 'a' || id === 'b' || id === 'c');
      expect(ids).toEqual(['a', 'b', 'c']);
    });

    // 【補足】次のモデルターンの前に、headless のツール応答の合計サイズに上限（ハードキャップ）をかけることを確認する
    // 【補足】（巨大な出力でコンテキストウィンドウがあふれるのを防ぐ）。
    it('hard-caps the aggregate headless tool response before the next model turn', async () => {
      setupMetricsMock();
      const recordToolResult = vi.fn();
      (
        mockConfig as Config & {
          getChatRecordingService: () => {
            recordToolResult: typeof recordToolResult;
            finalize: ReturnType<typeof vi.fn>;
            flush: ReturnType<typeof vi.fn>;
          };
        }
      ).getChatRecordingService = () => ({
        recordToolResult,
        finalize: vi.fn(),
        flush: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(mockToolRegistry.getTool).mockReturnValue({
        kind: Kind.Read,
      } as unknown as ReturnType<typeof mockToolRegistry.getTool>);
      (
        mockConfig as Config & {
          getToolOutputBatchBudget: ReturnType<typeof vi.fn>;
        }
      ).getToolOutputBatchBudget = vi.fn().mockReturnValue(10_000);
      const prefix = 'Tool output was too large and has been truncated';
      mockCoreExecuteToolCall.mockImplementation(
        async (_config: unknown, req: { callId: string }) => ({
          responseParts: [
            {
              functionResponse: {
                id: req.callId,
                name: 'read',
                response: { output: `${prefix}${req.callId.repeat(7000)}` },
              },
            },
          ],
          persistedOutputFiles: [],
        }),
      );
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents(toolCallEvents(['a', 'b'], 'read', 'p-cap')),
        )
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      await runNonInteractive(mockConfig, mockSettings, 'go', 'p-cap');

      const nextTurnParts = mockLlmClient.sendMessageStream.mock
        .calls[1][0] as Part[];
      const total = nextTurnParts.reduce((sum, part) => {
        const output = part.functionResponse?.response?.['output'];
        return sum + (typeof output === 'string' ? output.length : 0);
      }, 0);
      expect(total).toBeLessThanOrEqual(10_000);
      expect(recordToolResult).toHaveBeenCalledTimes(2);
      expect(recordToolResult.mock.calls.flatMap((call) => call[0])).toEqual(
        nextTurnParts,
      );
    });

    // 【補足】副作用のある（unsafe）ツール呼び出しは直列に実行されることを確認する。
    it('runs side-effecting (unsafe) tool calls sequentially', async () => {
      setupMetricsMock();
      // Kind.Edit is a mutator: each unsafe call forms its own sequential
      // batch, so call #2 must not start until call #1 has settled.
      // 日本語: Kind.Edit は変更を伴う（mutator）ので、unsafe な呼び出しはそれぞれ独立した直列バッチになる。
      // 呼び出し #1 が確定するまで #2 は開始してはならない。
      vi.mocked(mockToolRegistry.getTool).mockReturnValue({
        kind: Kind.Edit,
      } as unknown as ReturnType<typeof mockToolRegistry.getTool>);

      const startOrder: string[] = [];
      const resolvers: Array<() => void> = [];
      mockCoreExecuteToolCall.mockImplementation(
        (_config: unknown, req: { callId: string }) =>
          new Promise((resolve) => {
            startOrder.push(req.callId);
            resolvers.push(() =>
              resolve({ responseParts: [{ text: `resp-${req.callId}` }] }),
            );
          }),
      );

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents(toolCallEvents(['e1', 'e2'], 'edit', 'p-seq')),
        )
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      const run = runNonInteractive(mockConfig, mockSettings, 'go', 'p-seq');
      await vi.waitFor(() => expect(startOrder).toEqual(['e1']));
      // Flush pending microtasks; the second call must still not have started
      // while the first is unresolved.
      // 日本語: 保留中のマイクロタスクを流す。1 件目が未解決の間、2 件目はまだ開始していてはならない。
      await new Promise((resolve) => setImmediate(resolve));
      expect(startOrder).toEqual(['e1']);
      resolvers[0]();
      await vi.waitFor(() => expect(startOrder).toEqual(['e1', 'e2']));
      resolvers[1]();
      await run;

      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(2);
    });

    // 【補足】並列バッチでも --max-tool-calls の上限ちょうどで打ち切られることを確認する。
    it('caps a parallel batch at exactly --max-tool-calls', async () => {
      setupMetricsMock();
      vi.mocked(mockConfig.getMaxToolCalls).mockReturnValue(2);
      vi.mocked(mockToolRegistry.getTool).mockReturnValue({
        kind: Kind.Read,
      } as unknown as ReturnType<typeof mockToolRegistry.getTool>);
      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'r' }],
      });

      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents(
          toolCallEvents(['t1', 't2', 't3'], 'read', 'p-budget'),
        ),
      );

      // Budget = 2, so the 3rd tick trips the budget and stops the launch
      // loop before the 3rd call runs. The run then unwinds through the
      // budget-abort path; assert on the cap rather than the terminal exit
      // (which routes through the mocked process.exit / cleanup machinery and
      // never settles under these mocks — the same routeAbort the serial path
      // takes).
      //
      // 日本語
      // 予算 = 2 なので、3 回目のカウントで予算を超え、3 件目の実行前に起動ループが止まる。その後実行は予算中断の経路で
      // 巻き戻る。終端の終了コードではなく上限に対してアサートする（終了はモックされた process.exit / 後始末の仕組みを通り、
      // このモック環境では確定しないため。直列経路が通る routeAbort と同じ）。
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'go',
        'p-budget',
      ).catch(() => undefined);

      await vi.waitFor(() =>
        expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(2),
      );
      // A would-be 3rd launch happens synchronously with the first two, so a
      // couple of extra event-loop turns confirm it never fires.
      // 日本語: 仮に 3 件目の起動があるなら最初の 2 件と同期的に起きるので、イベントループを数回進めて発火しないことを確認する。
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(2);

      void run;
    });

    // 【補足】読み取りと編集が混在するバッチが「並列 → 直列 → 並列」に正しく分割されることを確認する。
    it('partitions a mixed batch: parallel reads, sequential edit, parallel reads', async () => {
      setupMetricsMock();
      // read → Kind.Read (safe), edit → Kind.Edit (unsafe). The batch
      // [r1,r2,e1,r3,r4] partitions to [r1,r2](parallel), [e1](sequential),
      // [r3,r4](parallel).
      // 日本語: read → Kind.Read（安全）、edit → Kind.Edit（非安全）。バッチ [r1,r2,e1,r3,r4] は
      // [r1,r2]（並列）、[e1]（直列）、[r3,r4]（並列）に分割される。
      vi.mocked(mockToolRegistry.getTool).mockImplementation(
        (name: string) =>
          ({
            kind: name.startsWith('read') ? Kind.Read : Kind.Edit,
          }) as unknown as ReturnType<typeof mockToolRegistry.getTool>,
      );

      const startOrder: string[] = [];
      const resolvers: Record<string, () => void> = {};
      mockCoreExecuteToolCall.mockImplementation(
        (_config: unknown, req: { callId: string }) =>
          new Promise((resolve) => {
            startOrder.push(req.callId);
            resolvers[req.callId] = () =>
              resolve({ responseParts: [{ text: `resp-${req.callId}` }] });
          }),
      );

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            ...toolCallEvents(['r1', 'r2'], 'read', 'p-mixed'),
            ...toolCallEvents(['e1'], 'edit', 'p-mixed'),
            ...toolCallEvents(['r3', 'r4'], 'read', 'p-mixed'),
          ]),
        )
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      const run = runNonInteractive(mockConfig, mockSettings, 'go', 'p-mixed');

      // Batch 1: r1 and r2 launch together; the edit and later reads wait.
      // 日本語: バッチ 1: r1 と r2 が同時に起動し、edit と後続の read は待つ。
      await vi.waitFor(() => expect(startOrder).toEqual(['r1', 'r2']));
      await new Promise((resolve) => setImmediate(resolve));
      expect(startOrder).toEqual(['r1', 'r2']);
      resolvers['r1']();
      resolvers['r2']();

      // Batch 2: the edit runs alone; r3/r4 must not start until it settles.
      // 日本語: バッチ 2: edit が単独で実行される。確定するまで r3/r4 は開始してはならない。
      await vi.waitFor(() => expect(startOrder).toEqual(['r1', 'r2', 'e1']));
      await new Promise((resolve) => setImmediate(resolve));
      expect(startOrder).toEqual(['r1', 'r2', 'e1']);
      resolvers['e1']();

      // Batch 3: r3 and r4 launch together.
      // 日本語: バッチ 3: r3 と r4 が同時に起動する。
      await vi.waitFor(() =>
        expect(startOrder).toEqual(['r1', 'r2', 'e1', 'r3', 'r4']),
      );
      resolvers['r3']();
      resolvers['r4']();
      await run;

      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(5);
    });

    // 【補足】環境変数 QWEN_CODE_MAX_TOOL_CONCURRENCY で同時実行数が制限されることを確認する。
    it('throttles a parallel batch to QWEN_CODE_MAX_TOOL_CONCURRENCY in flight', async () => {
      setupMetricsMock();
      const prev = process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
      process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'] = '2';
      try {
        vi.mocked(mockToolRegistry.getTool).mockReturnValue({
          kind: Kind.Read,
        } as unknown as ReturnType<typeof mockToolRegistry.getTool>);

        let active = 0;
        let maxActive = 0;
        const startOrder: string[] = [];
        const resolvers: Record<string, () => void> = {};
        mockCoreExecuteToolCall.mockImplementation(
          (_config: unknown, req: { callId: string }) =>
            new Promise((resolve) => {
              startOrder.push(req.callId);
              active += 1;
              maxActive = Math.max(maxActive, active);
              resolvers[req.callId] = () => {
                active -= 1;
                resolve({ responseParts: [{ text: `resp-${req.callId}` }] });
              };
            }),
        );

        mockLlmClient.sendMessageStream
          .mockReturnValueOnce(
            createStreamFromEvents(
              toolCallEvents(['c1', 'c2', 'c3', 'c4'], 'read', 'p-cap'),
            ),
          )
          .mockReturnValueOnce(createStreamFromEvents(finishTurn));

        const run = runNonInteractive(mockConfig, mockSettings, 'go', 'p-cap');

        // Cap = 2: only c1 and c2 start; c3 waits on Promise.race(inFlight).
        // 日本語: 上限 = 2: c1 と c2 だけが開始し、c3 は Promise.race(inFlight)（どれか 1 つの完了）を待つ。
        await vi.waitFor(() => expect(startOrder).toEqual(['c1', 'c2']));
        await new Promise((resolve) => setImmediate(resolve));
        expect(startOrder).toEqual(['c1', 'c2']);
        // Freeing one slot admits the next call, one at a time.
        // 日本語: 枠が 1 つ空くと、次の呼び出しが 1 件ずつ入れる。
        resolvers['c1']();
        await vi.waitFor(() => expect(startOrder).toEqual(['c1', 'c2', 'c3']));
        resolvers['c2']();
        await vi.waitFor(() =>
          expect(startOrder).toEqual(['c1', 'c2', 'c3', 'c4']),
        );
        resolvers['c3']();
        resolvers['c4']();
        await run;

        expect(maxActive).toBe(2);
        expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(4);
      } finally {
        if (prev === undefined) {
          delete process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
        } else {
          process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'] = prev;
        }
      }
    });

    // 【補足】旧名（エイリアス）のツール名も正規名に変換してから分類し、対話モードと同じように並列化されることを確認する。
    it('canonicalizes legacy tool aliases so they partition like the interactive path', async () => {
      setupMetricsMock();
      // `search_file_content` is a legacy alias for `grep_search`
      // (Kind.Search, concurrency-safe). The registry only knows the canonical
      // name, so the partitioner must canonicalize before the kind lookup —
      // otherwise these classify unsafe → sequential here while the TUI runs
      // them in parallel.
      //
      // 日本語
      // `search_file_content` は `grep_search`（Kind.Search、並行実行可）の旧エイリアス。レジストリは正規名しか知らないので、
      // パーティション判定は種類（Kind）を調べる前に名前を正規化しなければならない。そうしないとここでは非安全 → 直列と
      // 分類されるのに、TUI では並列に実行されるという食い違いが起きる。
      vi.mocked(mockToolRegistry.getTool).mockImplementation(
        (name: string) =>
          (name === 'grep_search'
            ? { kind: Kind.Search }
            : undefined) as unknown as ReturnType<
            typeof mockToolRegistry.getTool
          >,
      );

      const total = 2;
      const startOrder: string[] = [];
      let started = 0;
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      mockCoreExecuteToolCall.mockImplementation(
        async (_config: unknown, req: { callId: string }) => {
          startOrder.push(req.callId);
          started += 1;
          if (started === total) openGate();
          await gate;
          return { responseParts: [{ text: `resp-${req.callId}` }] };
        },
      );

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents(
            toolCallEvents(['s1', 's2'], 'search_file_content', 'p-alias'),
          ),
        )
        .mockReturnValueOnce(createStreamFromEvents(finishTurn));

      await runNonInteractive(mockConfig, mockSettings, 'go', 'p-alias');

      // Both alias calls run in parallel (the gate opens only once both have
      // started); a raw-name lookup would classify them sequential and this
      // would deadlock.
      // 日本語: 両方のエイリアス呼び出しが並列に実行される（gate は両方が開始して初めて開く）。生の名前で調べると直列に分類され、
      // デッドロックになる。
      expect(started).toBe(total);
      expect(startOrder).toEqual(['s1', 's2']);
    });
  });

  // 【補足】以下はプロバイダー（LLM API）が返すツール呼び出し ID の重複対策のテスト。同じ呼び出しを二重実行しないため。
  // 【補足】ラウンドをまたいで同じ ID が来た場合は無視することを確認する。
  it('should ignore duplicate provider tool-call ids across rounds', async () => {
    setupMetricsMock();
    vi.mocked(mockConfig.getMaxToolCalls).mockReturnValue(1);
    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        providerCallId: 'tool-1',
        name: 'testTool',
        args: { arg1: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-dup',
      },
    };
    const toolResponse: Part[] = [{ text: 'Tool response' }];
    mockCoreExecuteToolCall.mockResolvedValue({ responseParts: toolResponse });

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Final answer' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 10 },
            },
          },
        ]),
      );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Use a tool',
      'prompt-id-dup',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
    expect(mockLlmClient.recordCompletedToolCall).toHaveBeenCalledTimes(1);

    const duplicateParts = mockLlmClient.sendMessageStream.mock.calls[2][0];
    expect(duplicateParts[0].functionResponse?.response?.['error']).toContain(
      'Duplicate provider tool call id "tool-1"',
    );
    expect(processStdoutSpy).toHaveBeenCalledWith('Final answer\n');
  });

  // 【補足】重複したツール呼び出し応答が繰り返される場合は、実行を停止する（無限ループ防止）ことを確認する。
  it('should stop repeated duplicate provider tool-call responses', async () => {
    setupMetricsMock();
    vi.mocked(mockConfig.getMaxToolCalls).mockReturnValue(1);
    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        providerCallId: 'tool-1',
        name: 'testTool',
        args: { arg1: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-dup-loop',
      },
    };
    const freshToolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-2',
        providerCallId: 'tool-2',
        name: 'testTool',
        args: { arg1: 'value2' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-dup-loop',
      },
    };
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'Tool response' }],
    });

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(
        createStreamFromEvents([toolCallEvent, freshToolCallEvent]),
      );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      'Use a tool',
      'prompt-id-dup-loop',
    );

    expect(exitCode).toBe(1);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
    expect(mockLlmClient.recordCompletedToolCall).toHaveBeenCalledTimes(1);

    const duplicateParts = mockLlmClient.sendMessageStream.mock.calls[2][0];
    expect(duplicateParts[0].functionResponse?.response?.['error']).toContain(
      'Duplicate provider tool call id "tool-1"',
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining(LoopType.GLOBAL_TOOL_CALL_DUPLICATE),
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'the provider replayed a tool call id that had already run',
      ),
    );
  });

  // 【補足】drain 項目由来の重複応答が繰り返される場合も停止することを確認する。
  it('should stop repeated duplicate provider tool-call responses from drain items', async () => {
    setupMetricsMock();
    mockLlmClient.getHistoryToolCallFingerprints.mockReturnValue(
      new Map([
        ['tool-drain', getToolCallFingerprint('testTool', { arg1: 'value1' })],
      ]),
    );

    const notificationXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>running</status>\n' +
      '<summary>Monitor emitted event #1.</summary>\n' +
      '<result>ready</result>\n' +
      '</task-notification>';
    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      if (!cb) return;
      cb('Monitor "logs" event #1: ready', notificationXml, {
        monitorId: 'mon_1',
        toolUseId: 'tool_mon_1',
        status: 'running',
        eventCount: 1,
      });
    });

    const duplicateToolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-drain__qwen_dup_2',
        providerCallId: 'tool-drain',
        name: 'testTool',
        args: { arg1: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-drain-dup-loop',
      },
    };
    const freshToolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-fresh',
        providerCallId: 'tool-fresh',
        name: 'testTool',
        args: { arg1: 'value2' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-drain-dup-loop',
      },
    };

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Monitor launched.' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 2 },
            },
          },
        ]),
      )
      .mockReturnValueOnce(createStreamFromEvents([duplicateToolCallEvent]))
      .mockReturnValueOnce(
        createStreamFromEvents([duplicateToolCallEvent, freshToolCallEvent]),
      );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      'Watch the logs',
      'prompt-id-drain-dup-loop',
    );

    expect(exitCode).toBe(1);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
    expect(mockCoreExecuteToolCall).not.toHaveBeenCalled();
    const drainPromptIds = mockLlmClient.sendMessageStream.mock.calls
      .slice(1)
      .map((call) => call[2]);
    expect(new Set(drainPromptIds)).toEqual(
      new Set(['prompt-id-drain-dup-loop/automatic/2']),
    );

    const duplicateParts = mockLlmClient.sendMessageStream.mock
      .calls[2][0] as Part[];
    expect(duplicateParts[0].functionResponse?.response?.['error']).toContain(
      'Duplicate provider tool call id "tool-drain"',
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining(LoopType.GLOBAL_TOOL_CALL_DUPLICATE),
    );
  });

  // 【補足】既にチャット履歴にある ID と重複するツール呼び出しは無視することを確認する。
  it('should ignore duplicate provider tool-call ids already present in chat history', async () => {
    setupMetricsMock();
    mockLlmClient.getHistoryToolCallFingerprints.mockReturnValue(
      new Map([
        [
          'tool-history',
          getToolCallFingerprint('testTool', { arg1: 'value1' }),
        ],
      ]),
    );
    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-history__qwen_dup_2',
        providerCallId: 'tool-history',
        name: 'testTool',
        args: { arg1: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-history-dup',
      },
    };

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Final answer' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 10 },
            },
          },
        ]),
      );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Use a tool',
      'prompt-id-history-dup',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(mockCoreExecuteToolCall).not.toHaveBeenCalled();
    expect(mockLlmClient.recordCompletedToolCall).not.toHaveBeenCalled();

    const duplicateParts = mockLlmClient.sendMessageStream.mock.calls[1][0];
    expect(duplicateParts[0].functionResponse?.id).toBe(
      'tool-history__qwen_dup_2',
    );
    expect(duplicateParts[0].functionResponse?.response?.['error']).toContain(
      'Duplicate provider tool call id "tool-history"',
    );
    expect(processStdoutSpy).toHaveBeenCalledWith('Final answer\n');
  });

  // 【補足】ID が衝突していても引数が異なる呼び出しは、別物として実行することを確認する。
  it('executes an id-colliding tool call whose args differ from the handled call', async () => {
    setupMetricsMock();
    mockLlmClient.getHistoryToolCallFingerprints.mockReturnValue(
      new Map([
        [
          'tool-history',
          getToolCallFingerprint('testTool', { arg1: 'value1' }),
        ],
      ]),
    );
    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-history__qwen_dup_2',
        providerCallId: 'tool-history',
        name: 'testTool',
        args: { arg1: 'value2' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-collision',
      },
    };
    mockCoreExecuteToolCall.mockResolvedValueOnce({
      callId: 'tool-history__qwen_dup_2',
      responseParts: [
        {
          functionResponse: {
            id: 'tool-history__qwen_dup_2',
            name: 'testTool',
            response: { output: 'fresh result' },
          },
        },
      ],
      resultDisplay: 'fresh result',
      error: undefined,
      errorType: undefined,
    });

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Final answer' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 10 },
            },
          },
        ]),
      );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Use a tool',
      'prompt-id-collision',
    );

    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    const resultParts = mockLlmClient.sendMessageStream.mock.calls[1][0];
    expect(
      JSON.stringify(resultParts[0].functionResponse?.response),
    ).not.toContain('Duplicate provider tool call id');
    expect(processStdoutSpy).toHaveBeenCalledWith('Final answer\n');
  });

  // 【補足】同じバッチ内で ID が重複した場合は、最初の 1 件だけを実行することを確認する。
  it('should execute only the first duplicate provider tool-call id in the same batch', async () => {
    setupMetricsMock();
    const recordToolResult = vi.fn();
    (
      mockConfig as Config & {
        getChatRecordingService: () => {
          recordToolResult: typeof recordToolResult;
          finalize: ReturnType<typeof vi.fn>;
          flush: ReturnType<typeof vi.fn>;
        };
      }
    ).getChatRecordingService = () => ({
      recordToolResult,
      finalize: vi.fn(),
      flush: vi.fn().mockResolvedValue(undefined),
    });
    vi.mocked(mockConfig.getMaxToolCalls).mockReturnValue(1);
    const firstToolCall: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        providerCallId: 'tool-1',
        name: 'testTool',
        args: { arg1: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-same-batch-dup',
      },
    };
    const duplicateToolCall: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        providerCallId: 'tool-1',
        name: 'testTool',
        args: { arg1: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-same-batch-dup',
      },
    };
    mockCoreExecuteToolCall.mockImplementation(
      async (
        _config: unknown,
        request: ToolCallRequestInfo,
        _signal: AbortSignal,
        options: {
          onAllToolCallsComplete?: (
            calls: Array<{
              request: ToolCallRequestInfo;
              response: ToolCallResponseInfo;
              status: 'success';
            }>,
          ) => Promise<void>;
        },
      ) => {
        const response: ToolCallResponseInfo = {
          callId: request.callId,
          responseParts: [{ text: 'Tool response' }],
          resultDisplay: 'Tool response',
          error: undefined,
          errorType: undefined,
          executionStatus: 'success',
        };
        await options.onAllToolCallsComplete?.([
          { request, response, status: 'success' },
        ]);
        return response;
      },
    );

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([firstToolCall, duplicateToolCall]),
      )
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Final answer' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 10 },
            },
          },
        ]),
      );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Use a tool',
      'prompt-id-same-batch-dup',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
    expect(mockLlmClient.recordCompletedToolCall).toHaveBeenCalledTimes(1);

    const toolResultParts = mockLlmClient.sendMessageStream.mock.calls[1][0];
    expect(toolResultParts).toHaveLength(2);
    expect(toolResultParts[0]).toEqual({ text: 'Tool response' });
    expect(toolResultParts[1].functionResponse?.response?.['error']).toContain(
      'Duplicate provider tool call id "tool-1"',
    );
    expect(recordToolResult).toHaveBeenCalledTimes(2);
    expect(recordToolResult.mock.calls.map((call) => call[1].status)).toEqual([
      'success',
      'error',
    ]);
    expect(
      recordToolResult.mock.calls.map((call) => call[1].executionStatus),
    ).toEqual(['success', 'not_started']);
    expect(processStdoutSpy).toHaveBeenCalledWith('Final answer\n');
  });

  // 【補足】ツール実行中のエラーは、実行を止めずにエラー結果としてモデルへ返すことを確認する。
  it('should handle error during tool execution and should send error back to the model', async () => {
    setupMetricsMock();
    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        name: 'errorTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-id-3',
      },
    };
    mockCoreExecuteToolCall.mockResolvedValue({
      error: new Error('Execution failed'),
      errorType: ToolErrorType.EXECUTION_FAILED,
      responseParts: [
        {
          functionResponse: {
            name: 'errorTool',
            response: {
              output: 'Error: Execution failed',
            },
          },
        },
      ],
      resultDisplay: 'Execution failed',
    });
    const finalResponse: ServerLlmStreamEvent[] = [
      {
        type: LlmEventType.Content,
        value: 'Sorry, let me try again.',
      },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 10 } },
      },
    ];
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(createStreamFromEvents(finalResponse));

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Trigger tool error',
      'prompt-id-3',
    );

    expect(mockCoreExecuteToolCall).toHaveBeenCalled();
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
      2,
      [
        {
          functionResponse: {
            name: 'errorTool',
            response: {
              output: 'Error: Execution failed',
            },
          },
        },
      ],
      expect.any(AbortSignal),
      'prompt-id-3',
      { type: SendMessageType.ToolResult, workflowModeEligible: false },
    );
    expect(processStdoutSpy).toHaveBeenCalledWith('Sorry, let me try again.\n');
  });

  // 【補足】ツールが実行されなかった場合（拒否・スキップ等）に、headless ユーザーへ理由を伝えることを確認する。
  it.each([
    {
      label: 'a call denied for approval',
      approvalRequired: true as const,
      reason:
        'Qwen Code requires permission to use "run_shell_command", but that permission was declined (non-interactive mode cannot prompt for confirmation).',
      expected: 'use the -y flag (YOLO mode)',
      unexpected: 'was not run',
    },
    {
      label: 'a call blocked by a hook',
      approvalRequired: undefined,
      reason: 'no shell today',
      expected: 'Warning: Tool "run_shell_command" was not run: no shell today',
      unexpected: 'requires user approval',
    },
  ])(
    'tells the headless user why $label did not run',
    async ({ approvalRequired, reason, expected, unexpected }) => {
      setupMetricsMock();
      const toolCallEvent: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-denied',
          name: 'run_shell_command',
          args: { command: 'ls' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-denied',
        },
      };
      mockCoreExecuteToolCall.mockResolvedValue({
        callId: 'tool-denied',
        error: new Error(reason),
        errorType: ToolErrorType.EXECUTION_DENIED,
        executionStatus: 'not_started',
        responseParts: [
          {
            functionResponse: {
              id: 'tool-denied',
              name: 'run_shell_command',
              response: { error: reason },
            },
          },
        ],
        resultDisplay: reason,
        ...(approvalRequired ? { approvalRequired } : {}),
      });
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Done.' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 10 },
              },
            },
          ]),
        );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Run ls',
        'prompt-id-denied',
      );

      const stderr = processStderrSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      expect(stderr).toContain(expected);
      expect(stderr).not.toContain(unexpected);
    },
  );

  // 【補足】最初の sendMessageStream が例外を投げたらエラー終了することを確認する。
  it('should exit with error if sendMessageStream throws initially', async () => {
    setupMetricsMock();
    const apiError = new Error('API connection failed: token=secret');
    mockLlmClient.sendMessageStream.mockImplementation(() => {
      throw apiError;
    });

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Initial fail',
        'prompt-id-4',
      ),
    ).rejects.toThrow(apiError);

    expect(endInteractionSpanSpy).toHaveBeenCalledWith('error', {
      promptId: 'prompt-id-4',
      errorMessage: 'headless invocation failed',
      errorType: 'Error',
    });
  });

  // 【補足】存在しないツールが呼ばれても終了せず、エラーをモデルへ返して自己修正させることを確認する。
  it('should not exit if a tool is not found, and should send error back to model', async () => {
    setupMetricsMock();
    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        name: 'nonexistentTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-id-5',
      },
    };
    mockCoreExecuteToolCall.mockResolvedValue({
      error: new Error('Tool "nonexistentTool" not found in registry.'),
      resultDisplay: 'Tool "nonexistentTool" not found in registry.',
      responseParts: [],
    });
    const finalResponse: ServerLlmStreamEvent[] = [
      {
        type: LlmEventType.Content,
        value: "Sorry, I can't find that tool.",
      },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 10 } },
      },
    ];

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(createStreamFromEvents(finalResponse));

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Trigger tool not found',
      'prompt-id-5',
    );

    expect(mockCoreExecuteToolCall).toHaveBeenCalled();
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(processStdoutSpy).toHaveBeenCalledWith(
      "Sorry, I can't find that tool.\n",
    );
  });

  // 【補足】最大セッションターン数を超えたら終了することを確認する。
  it('should exit when max session turns are exceeded', async () => {
    setupMetricsMock();
    vi.mocked(mockConfig.getMaxSessionTurns).mockReturnValue(0);
    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Trigger loop',
        'prompt-id-6',
      ),
    ).rejects.toThrow('process.exit(53) called');
  });

  // 【補足】@include（@ファイル参照）をモデル送信前に前処理し、展開後の内容が送られることを確認する。
  it('should preprocess @include commands before sending to the model', async () => {
    setupMetricsMock();
    // 1. Mock the imported atCommandProcessor
    // 日本語: 1. import した atCommandProcessor をモックする
    const { handleAtCommand } = await import(
      './ui/hooks/atCommandProcessor.js'
    );
    const mockHandleAtCommand = vi.mocked(handleAtCommand);

    // 2. Define the raw input and the expected processed output
    // 日本語: 2. 生の入力と、期待する処理後の出力を定義する
    const rawInput = 'Summarize @file.txt';
    const processedParts: Part[] = [
      { text: 'Summarize @file.txt' },
      { text: '\n--- Content from referenced files ---\n' },
      { text: 'This is the content of the file.' },
      { text: '\n--- End of content ---' },
    ];

    // 3. Setup the mock to return the processed parts
    // 日本語: 3. 処理後のパートを返すようにモックを設定する
    mockHandleAtCommand.mockResolvedValue({
      processedQuery: processedParts,
      shouldProceed: true,
    });

    // Mock a simple stream response from the Gemini client
    // 日本語: Gemini クライアントからの単純なストリーム応答をモックする
    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Summary complete.' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 10 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    // 4. Run the non-interactive mode with the raw input
    // 日本語: 4. 生の入力で非対話モードを実行する
    await runNonInteractive(mockConfig, mockSettings, rawInput, 'prompt-id-7');

    // 5. Assert that sendMessageStream was called with the PROCESSED parts, not the raw input
    // 日本語: 5. sendMessageStream に生の入力ではなく「処理後の」パートが渡されたことを確認する
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      processedParts,
      expect.any(AbortSignal),
      'prompt-id-7',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'Summarize @file.txt',
      },
    );

    // 6. Assert the final output is correct
    // 日本語: 6. 最終出力が正しいことを確認する
    expect(processStdoutSpy).toHaveBeenCalledWith('Summary complete.\n');
  });

  // 【補足】以下は headless での画像入力（vision）処理のテスト群。画像対応モデルへのルーティングや、
  // 【補足】非対応モデル向けの vision bridge（画像を別モデルでテキスト化する仕組み）の挙動を検証する。
  // 【補足】エージェント対応の画像ルートが、headless のツール連鎖全体を通して維持されることを確認する。
  it('keeps an agent-capable image route for the full headless tool chain', async () => {
    setupMetricsMock();
    await mockHeadlessImageInput();
    const { resolveForModel, runtimeView } = configureHeadlessVisionModel({
      id: 'vision-agent',
      baseUrl: 'https://vision.example/v1',
      agentCapable: true,
    });
    const selector = 'vision-agent\0https://vision.example/v1\0';
    let acceptedSameSelector = false;
    let rejectedDifferentSelector = false;
    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'vision-tool-1',
        name: 'testTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-vision-route',
      },
    };
    mockCoreExecuteToolCall.mockImplementation(
      async (_config, _request, _signal, options) => {
        acceptedSameSelector =
          options.onToolResultFullTurnModel?.(selector) ?? false;
        rejectedDifferentSelector =
          options.onToolResultFullTurnModel?.(
            'different-model\0https://vision.example/v1\0',
          ) === false;
        return {
          responseParts: [{ text: 'tool response' }],
          modelOverride: 'other-model',
        };
      },
    );
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'done' },
          ...finishedEvents,
        ]),
      );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'inspect @image.png',
      'prompt-vision-route',
    );

    expect(resolveForModel).toHaveBeenCalledWith(selector.slice(0, -1), {
      failClosed: true,
    });
    expect(acceptedSameSelector).toBe(true);
    expect(rejectedDifferentSelector).toBe(true);
    expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
      1,
      headlessImageParts,
      expect.any(AbortSignal),
      'prompt-vision-route',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: selector,
        submittedPrompt: 'inspect @image.png',
      },
    );
    expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
      2,
      [{ text: 'tool response' }],
      expect.any(AbortSignal),
      'prompt-vision-route',
      {
        type: SendMessageType.ToolResult,
        workflowModeEligible: false,
        modelOverride: selector,
      },
    );
    expect(mockCoreExecuteToolCall).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({ callId: 'vision-tool-1' }),
      expect.any(AbortSignal),
      expect.objectContaining({ runtimeView }),
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('Routing this image turn to vision-agent'),
    );
  });

  // 【補足】headless の画像ルートが、通知の drain 処理に漏れ出さないことを確認する。
  it('does not leak a headless image route into a notification drain', async () => {
    setupMetricsMock();
    await mockHeadlessImageInput();
    configureHeadlessVisionModel({
      id: 'vision-agent',
      agentCapable: true,
    });
    mockBackgroundTaskRegistry.setNotificationCallback.mockImplementation(
      (callback) => {
        callback?.('Task finished', 'task result', {
          agentId: 'agent-1',
          toolUseId: 'agent-tool-1',
          status: 'completed',
        });
      },
    );
    const drainToolCall: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'drain-tool-1',
        name: 'testTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-drain-isolation',
      },
    };
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'drain tool response' }],
    });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents(finishedEvents))
      .mockReturnValueOnce(createStreamFromEvents([drainToolCall]))
      .mockReturnValueOnce(createStreamFromEvents(finishedEvents));

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'inspect @image.png',
      'prompt-drain-isolation',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
      2,
      [{ text: 'task result' }],
      expect.any(AbortSignal),
      'prompt-drain-isolation/automatic/2',
      expect.objectContaining({
        type: SendMessageType.Notification,
        modelOverride: undefined,
      }),
    );
    expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
      3,
      [{ text: 'drain tool response' }],
      expect.any(AbortSignal),
      'prompt-drain-isolation/automatic/2',
      { type: SendMessageType.ToolResult, modelOverride: undefined },
    );
    expect(mockCoreExecuteToolCall).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({ callId: 'drain-tool-1' }),
      expect.any(AbortSignal),
      expect.objectContaining({ runtimeView: undefined }),
    );
  });

  // 【補足】エージェント非対応の vision bridge を通して画像を変換することを確認する。
  it('converts headless images through a non-agent vision bridge', async () => {
    setupMetricsMock();
    await mockHeadlessImageInput();
    configureHeadlessVisionModel({ id: 'vision-bridge' });
    runVisionBridgeSpy.mockResolvedValue({
      applied: true,
      status: 'ok',
      parts: [{ text: 'machine transcription' }],
      transcript: 'machine transcription',
      convertedCount: 1,
      omittedCount: 0,
      modelId: 'vision-bridge',
      egressOccurred: true,
    });
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(finishedEvents),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'inspect @image.png',
      'prompt-vision-bridge',
    );

    expect(runVisionBridgeSpy).toHaveBeenCalledWith({
      config: mockConfig,
      parts: headlessImageParts,
      signal: expect.any(AbortSignal),
    });
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: 'machine transcription' }],
      expect.any(AbortSignal),
      'prompt-vision-bridge',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'inspect @image.png',
      },
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('Converted 1 image(s)'),
    );
  });

  // 【補足】vision bridge の通知を stream-json のシステムメッセージとして出力することを確認する。
  it('emits a stream-json system message for headless vision bridge notices', async () => {
    setupMetricsMock();
    await mockHeadlessImageInput();
    (mockConfig.getOutputFormat as Mock).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    configureHeadlessVisionModel({ id: 'vision-bridge' });
    runVisionBridgeSpy.mockResolvedValue({
      applied: true,
      status: 'ok',
      parts: [{ text: 'machine transcription' }],
      transcript: 'machine transcription',
      convertedCount: 1,
      omittedCount: 0,
      modelId: 'vision-bridge',
      egressOccurred: true,
    });
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(finishedEvents),
    );
    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      writes.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      );
      return true;
    });

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'inspect @image.png',
      'prompt-vision-bridge-json',
    );

    const systemMessage = writes
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find(
        (message) =>
          message.type === 'system' && message.subtype === 'vision_bridge',
      );
    expect(systemMessage).toMatchObject({
      subtype: 'vision_bridge',
      data: { notice: expect.stringContaining('Converted 1 image(s)') },
    });
  });

  // 【補足】vision bridge が失敗したら通知を出すことを確認する。
  it('emits a notice when a non-agent vision bridge fails', async () => {
    setupMetricsMock();
    await mockHeadlessImageInput();
    configureHeadlessVisionModel({ id: 'vision-bridge' });
    runVisionBridgeSpy.mockRejectedValue(new Error('bridge unavailable'));
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(finishedEvents),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'inspect @image.png',
      'prompt-vision-bridge-failed',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: 'inspect this image' }],
      expect.any(AbortSignal),
      'prompt-vision-bridge-failed',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'inspect @image.png',
      },
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      'Vision bridge failed; proceeding without the image(s).\n',
    );
  });

  // 【補足】vision bridge がスキップされた場合は画像を取り除いて送ることを確認する。
  it('strips headless images when a non-agent vision bridge is skipped', async () => {
    setupMetricsMock();
    await mockHeadlessImageInput();
    configureHeadlessVisionModel({ id: 'vision-bridge' });
    runVisionBridgeSpy.mockResolvedValue({
      applied: false,
      status: 'skipped',
      convertedCount: 0,
      omittedCount: 0,
      modelId: 'vision-bridge',
      egressOccurred: true,
    });
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(finishedEvents),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'inspect @image.png',
      'prompt-vision-bridge-skipped',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: 'inspect this image' }],
      expect.any(AbortSignal),
      'prompt-vision-bridge-skipped',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'inspect @image.png',
      },
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('Vision bridge cancelled.'),
    );
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('were sent to vision-bridge'),
    );
  });

  // 【補足】クランプ（サイズ制限など）で画像が取り除かれた後は、画像用ルートを選ばないことを確認する。
  it('does not select a headless image route after clamping removes the image', async () => {
    vi.stubEnv('QWEN_CODE_MAX_INLINE_MEDIA_BYTES', '1');
    setupMetricsMock();
    await mockHeadlessImageInput();
    const { resolveForModel } = configureHeadlessVisionModel({
      id: 'vision-agent',
      agentCapable: true,
    });
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(finishedEvents),
    );

    try {
      await runNonInteractive(
        mockConfig,
        mockSettings,
        'inspect @image.png',
        'prompt-oversized-image',
      );
    } finally {
      vi.unstubAllEnvs();
    }

    expect(resolveForModel).not.toHaveBeenCalled();
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [
        { text: 'inspect this image' },
        expect.objectContaining({
          text: expect.stringContaining('Media omitted'),
        }),
      ],
      expect.any(AbortSignal),
      'prompt-oversized-image',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'inspect @image.png',
      },
    );
  });

  // 【補足】画像ルートを解決できない場合は、安全側に倒して失敗（fail closed）することを確認する。
  it('fails closed when the headless image route cannot be resolved', async () => {
    setupMetricsMock();
    await mockHeadlessImageInput();
    const { resolveForModel } = configureHeadlessVisionModel({
      id: 'vision-agent',
      agentCapable: true,
    });
    resolveForModel.mockRejectedValue(new Error('route unavailable'));

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'inspect @image.png',
        'prompt-route-failure',
      ),
    ).rejects.toThrow('route unavailable');

    expect(resolveForModel).toHaveBeenCalledWith('vision-agent', {
      failClosed: true,
    });
    expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
  });

  // 【補足】JSON 出力で、結果と統計情報（stats）が書き出されることを確認する。
  it('should process input and write JSON output with stats', async () => {
    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Hello World' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 10 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );
    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Test input',
      'prompt-id-1',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: 'Test input' }],
      expect.any(AbortSignal),
      'prompt-id-1',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'Test input',
      },
    );

    // JSON adapter emits array of messages, last one is result with stats
    // 日本語: JSON アダプターはメッセージの配列を出力し、最後の要素が統計付きの result になる
    const outputCalls = processStdoutSpy.mock.calls.filter(
      (call) => typeof call[0] === 'string',
    );
    expect(outputCalls.length).toBeGreaterThan(0);
    const lastOutput = outputCalls[outputCalls.length - 1][0];
    const parsed = JSON.parse(lastOutput);
    expect(Array.isArray(parsed)).toBe(true);
    const resultMessage = parsed.find(
      (msg: unknown) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'result',
    );
    expect(resultMessage).toBeTruthy();
    expect(resultMessage?.result).toBe('Hello World');
    // Get the actual metrics that were used
    // 日本語: 実際に使われたメトリクスを取得する
    const actualMetrics = vi.mocked(uiTelemetryService.getMetrics)();
    expect(resultMessage?.stats).toEqual(actualMetrics);
  });

  it('should write JSON output with stats for tool-only commands (no text response)', async () => {
    // Test the scenario where a command completes successfully with only tool calls
    // but no text response - this would have caught the original bug
    // 日本語: ツール呼び出しだけで正常終了し、テキスト応答がないケースを検証する。
    // 元のバグはこのテストがあれば検出できていた。
    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        name: 'testTool',
        args: { arg1: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-tool-only',
      },
    };
    const toolResponse: Part[] = [{ text: 'Tool executed successfully' }];
    mockCoreExecuteToolCall.mockResolvedValue({ responseParts: toolResponse });

    // First call returns only tool call, no content
    // 日本語: 1 回目の呼び出しはツール呼び出しだけを返し、内容はない
    const firstCallEvents: ServerLlmStreamEvent[] = [
      toolCallEvent,
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
      },
    ];

    // Second call returns no content (tool-only completion)
    // 日本語: 2 回目の呼び出しは内容を返さない（ツールだけで完了）
    const secondCallEvents: ServerLlmStreamEvent[] = [
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 3 } },
      },
    ];

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents(firstCallEvents))
      .mockReturnValueOnce(createStreamFromEvents(secondCallEvents));

    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock({
      tools: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        totalDurationMs: 100,
        totalDecisions: {
          accept: 1,
          reject: 0,
          modify: 0,
          auto_accept: 0,
        },
        byName: {
          testTool: {
            count: 1,
            success: 1,
            fail: 0,
            durationMs: 100,
            decisions: {
              accept: 1,
              reject: 0,
              modify: 0,
              auto_accept: 0,
            },
          },
        },
      },
    });

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Execute tool only',
      'prompt-id-tool-only',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(mockCoreExecuteToolCall).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({ name: 'testTool' }),
      expect.any(AbortSignal),
      expect.objectContaining({
        outputUpdateHandler: expect.any(Function),
      }),
    );

    // JSON adapter emits array of messages, last one is result with stats
    // 日本語: JSON アダプターはメッセージの配列を出力し、最後の要素が統計付きの result になる
    const outputCalls = processStdoutSpy.mock.calls.filter(
      (call) => typeof call[0] === 'string',
    );
    expect(outputCalls.length).toBeGreaterThan(0);
    const lastOutput = outputCalls[outputCalls.length - 1][0];
    const parsed = JSON.parse(lastOutput);
    expect(Array.isArray(parsed)).toBe(true);
    const resultMessage = parsed.find(
      (msg: unknown) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'result',
    );
    expect(resultMessage).toBeTruthy();
    expect(resultMessage?.result).toBe('');
    // Note: stats would only be included if passed to emitResult, which current implementation doesn't do
    // This test verifies the structure, but stats inclusion depends on implementation
    // 日本語: 注意: stats が含まれるのは emitResult に渡された場合だけで、現在の実装はそうしていない。
    // このテストは構造を確認するもので、stats が含まれるかどうかは実装次第。
  });

  it('should write JSON output with stats for empty response commands', async () => {
    // Test the scenario where a command completes but produces no content at all
    // 日本語: コマンドが完了したが内容をまったく生成しないケースを検証する
    const events: ServerLlmStreamEvent[] = [
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );
    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Empty response test',
      'prompt-id-empty',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: 'Empty response test' }],
      expect.any(AbortSignal),
      'prompt-id-empty',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'Empty response test',
      },
    );

    // JSON adapter emits array of messages, last one is result with stats
    // 日本語: JSON アダプターはメッセージの配列を出力し、最後の要素が統計付きの result になる
    const outputCalls = processStdoutSpy.mock.calls.filter(
      (call) => typeof call[0] === 'string',
    );
    expect(outputCalls.length).toBeGreaterThan(0);
    const lastOutput = outputCalls[outputCalls.length - 1][0];
    const parsed = JSON.parse(lastOutput);
    expect(Array.isArray(parsed)).toBe(true);
    const resultMessage = parsed.find(
      (msg: unknown) =>
        typeof msg === 'object' &&
        msg !== null &&
        'type' in msg &&
        msg.type === 'result',
    );
    expect(resultMessage).toBeTruthy();
    expect(resultMessage?.result).toBe('');
    // Get the actual metrics that were used
    // 日本語: 実際に使われたメトリクスを取得する
    const actualMetrics = vi.mocked(uiTelemetryService.getMetrics)();
    expect(resultMessage?.stats).toEqual(actualMetrics);
  });

  // 【補足】JSON 形式でのエラー処理を確認する。
  it('should handle errors in JSON format', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    const testError = new Error('Invalid input provided');

    mockLlmClient.sendMessageStream.mockImplementation(() => {
      throw testError;
    });

    let thrownError: Error | null = null;
    try {
      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Test input',
        'prompt-id-error',
      );
      // Should not reach here
      // 日本語: ここには到達しないはず
      expect.fail('Expected process.exit to be called');
    } catch (error) {
      thrownError = error as Error;
    }

    // Should throw because of mocked process.exit
    // 日本語: process.exit がモックされているので例外が投げられるはず
    expect(thrownError?.message).toBe('process.exit(1) called');

    const jsonError = JSON.stringify(
      {
        error: {
          type: 'Error',
          message: 'Invalid input provided',
          code: 1,
        },
      },
      null,
      2,
    );
    expect(processStderrSpy).toHaveBeenCalledWith(`${jsonError}\n`);
  });

  // 【補足】Mod の起動失敗時も、起動ログより先に init メッセージを出力することを確認する（JSON 系の出力順を保証）。
  it.each([OutputFormat.JSON, OutputFormat.STREAM_JSON])(
    'emits init before startup logs when a Mod fails in %s',
    async (format) => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
      setupMetricsMock();
      for (const write of [processStdoutSpy, processStderrSpy]) {
        write.mockImplementation((...args: unknown[]) => {
          const callback = args.at(-1);
          if (typeof callback === 'function') queueMicrotask(() => callback());
          return true;
        });
      }
      const close = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(ModSession, 'create').mockImplementation(
        (_config, _settings, adapter) =>
          ({
            initialize: vi
              .fn()
              .mockRejectedValue(new Error('MOD_START_FAILED')),
            close,
            flushOutput: vi.fn().mockResolvedValue(undefined),
            flushLogs: vi.fn().mockImplementationOnce(() => {
              adapter.emitSystemMessage('ui_log', {
                plugin: 'broken',
                text: 'MOD_START_LOG',
              });
            }),
            takeSubmittedPrompt: () => undefined,
            discardSubmittedPrompts: () => {},
            notePersonPrompt: vi.fn(),
          }) as unknown as ModSession,
      );

      await expect(
        runNonInteractive(mockConfig, mockSettings, '/hello', 'mod-failure'),
      ).rejects.toThrow();

      const stdout = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      const messages =
        format === OutputFormat.JSON
          ? JSON.parse(stdout)
          : stdout
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line));
      expect(messages[0]).toMatchObject({ type: 'system', subtype: 'init' });
      expect(messages[1]).toMatchObject({
        type: 'system',
        subtype: 'ui_log',
        data: { plugin: 'broken', text: 'MOD_START_LOG' },
      });
      expect(messages.at(-1)).toMatchObject({
        type: 'result',
        is_error: true,
        error: { message: expect.stringContaining('MOD_START_FAILED') },
      });
      expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalled();
    },
  );

  // 【補足】イベントバス（LoopEventBus）を使うエージェントループを設定フラグでオプトインする機能のテスト群。
  describe('event-bus agent loop opt-in', () => {
    const answerStream = () =>
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'Answer' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ]);

    // 【補足】フラグがオンのときだけ、共有ループがバス上で動くことを確認する。
    it.each([false, true])(
      'runs the shared loop on the bus only when the flag is on (bus=%s)',
      async (bus) => {
        setupMetricsMock();
        Object.assign(mockConfig, {
          isUnifiedAgentLoopEnabled: vi.fn(() => true),
          isEventBusAgentLoopEnabled: vi.fn(() => bus),
        });
        // Execution marker: the bus path publishes loop events, the
        // procedural shared loop never touches the bus.
        // 日本語: 実行経路の目印: バス経由の経路はループイベントを publish し、手続き的な共有ループはバスに一切触れない。
        const publishSpy = vi.spyOn(LoopEventBus.prototype, 'publish');
        mockLlmClient.sendMessageStream.mockReturnValueOnce(answerStream());

        await expect(
          runNonInteractive(mockConfig, mockSettings, 'Hello', 'prompt-bus'),
        ).resolves.toBe(0);

        expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
        // Headless must resolve both switches for the 'headless' surface.
        // 日本語: headless は 'headless' という surface（実行環境種別）について両方のスイッチを解決しなければならない。
        expect(
          (
            mockConfig as unknown as {
              isUnifiedAgentLoopEnabled: ReturnType<typeof vi.fn>;
            }
          ).isUnifiedAgentLoopEnabled,
        ).toHaveBeenCalledWith('headless');
        expect(
          (
            mockConfig as unknown as {
              isEventBusAgentLoopEnabled: ReturnType<typeof vi.fn>;
            }
          ).isEventBusAgentLoopEnabled,
        ).toHaveBeenCalledWith('headless');
        if (bus) {
          expect(publishSpy).toHaveBeenCalled();
        } else {
          expect(publishSpy).not.toHaveBeenCalled();
        }
        const stdout = processStdoutSpy.mock.calls
          .map(([chunk]) => String(chunk))
          .join('');
        expect(stdout).toContain('Answer');
      },
    );

    // 【補足】バスのフラグだけがオンの場合、従来（legacy）ループには影響しないことを確認する。
    it('leaves the legacy loop untouched when only the bus flag is on', async () => {
      setupMetricsMock();
      Object.assign(mockConfig, {
        isUnifiedAgentLoopEnabled: () => false,
        isEventBusAgentLoopEnabled: () => true,
      });
      const publishSpy = vi.spyOn(LoopEventBus.prototype, 'publish');
      mockLlmClient.sendMessageStream.mockReturnValueOnce(answerStream());

      await expect(
        runNonInteractive(mockConfig, mockSettings, 'Hello', 'prompt-bus-only'),
      ).resolves.toBe(0);

      expect(publishSpy).not.toHaveBeenCalled();
    });
  });

  // 【補足】Mod（ユーザーが追加する拡張スクリプト）がターンのライフサイクル（開始・プロンプト送信・ツール呼び出し・終了）を
  // 【補足】フックで受け取れること、Mod が投稿したプロンプトが独立したターンとして実行されることを、両ループで検証する。
  // 【補足】describe.each は同じテスト群をパラメータごとに丸ごと繰り返す（ここでは shared=false/true）。
  describe.each([false, true])('Mod turns (shared loop: %s)', (shared) => {
    beforeEach(() => {
      Object.assign(mockConfig, { isUnifiedAgentLoopEnabled: () => shared });
    });
    const installModTurn = () => {
      const order: string[] = [];
      let abort = (): boolean => false;
      let ended: Promise<void> | undefined;
      // Like the real turn, only the first report counts.
      // 日本語: 本物のターンと同様、最初の報告だけが有効。
      const turn = {
        id: 'turn-1',
        saw: vi.fn(),
        complete: vi.fn((_ending?: string) => {
          ended ??= Promise.resolve().then(() => void order.push('complete'));
          return ended;
        }),
      };
      const startTurn = vi.fn(
        (
          _text: string,
          _signal: AbortSignal,
          abortTurn: () => boolean,
          _promptId?: string,
        ) => {
          order.push('start');
          abort = abortTurn;
          return turn;
        },
      );
      // The prompts the Mods submitted, taken once the run is idle.
      // 日本語: 実行がアイドルになった時点で取り出した、Mod が投稿したプロンプト。
      const submitted: ModQueuedPrompt[] = [];
      const takeSubmittedPrompt = vi.fn(() => submitted.shift());
      const notePersonPrompt = vi.fn();
      const discardSubmittedPrompts = vi.fn(() => {
        submitted.length = 0;
      });
      const submitPrompt = vi.fn(
        async (
          text: string,
          _signal: AbortSignal,
        ): Promise<
          { text: string; context?: string[] } | { drop: string }
        > => ({
          text,
        }),
      );
      vi.spyOn(ModSession, 'create').mockImplementation(
        () =>
          ({
            initialize: vi.fn().mockResolvedValue(undefined),
            close: vi.fn(async () => {
              order.push('close');
            }),
            flushOutput: vi.fn().mockResolvedValue(undefined),
            flushLogs: vi.fn(),
            syncSession: vi.fn().mockResolvedValue(undefined),
            // With Mod tool hooks the shared loop runs each call through
            // `executeToolCall`, which these tests mock.
            // 日本語: Mod ツールフックがある場合、共有ループは各呼び出しを `executeToolCall` 経由で実行し、それはこのテストでモックされている。
            hasToolHooks: shared,
            toolCall: () => undefined,
            startTurn,
            submitPrompt,
            takeSubmittedPrompt,
            notePersonPrompt,
            discardSubmittedPrompts,
            get hasSubmittedPrompts() {
              return submitted.length > 0;
            },
          }) as unknown as ModSession,
      );
      return {
        order,
        turn,
        startTurn,
        submitPrompt,
        submitted,
        notePersonPrompt,
        abort: () => abort(),
      };
    };
    // Admits the prompt, as core does once UserPromptSubmit lets it through.
    // 日本語: UserPromptSubmit フックが通したときに core が行うのと同様に、プロンプトを受け付ける（admit）。
    const admitting = (events: () => AsyncGenerator<ServerLlmStreamEvent>) =>
      mockLlmClient.sendMessageStream.mockImplementation(
        (...args: unknown[]) => {
          (args[3] as { onPromptAdmitted?: () => void })?.onPromptAdmitted?.();
          return events();
        },
      );

    // 【補足】Mod がプロンプトの受け付けから回答までのターンの流れを受け取ることを確認する。
    it('hears the prompt from its admission to its answer', async () => {
      setupMetricsMock();
      const { order, turn, startTurn } = installModTurn();
      const events: ServerLlmStreamEvent[] = [
        { type: LlmEventType.Content, value: 'Done.' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: undefined },
        },
      ];
      admitting(() => createStreamFromEvents(events));

      await runNonInteractive(mockConfig, mockSettings, 'Fix it', 'mod-turn');

      expect(startTurn).toHaveBeenCalledExactlyOnceWith(
        'Fix it',
        expect.any(AbortSignal),
        expect.any(Function),
        mockLlmClient.sendMessageStream.mock.calls[0][2],
      );
      // The run's own signal, so an interrupt ends the turn.start hooks.
      // 日本語: 実行自身のシグナル。これにより割り込みで turn.start フックが終わる。
      expect(startTurn.mock.calls[0][1]).toBe(
        mockLlmClient.sendMessageStream.mock.calls[0][1],
      );
      expect(turn.saw.mock.calls.map(([event]) => event)).toEqual(events);
      // The answer ends the turn before the run settles and closes.
      // 日本語: 回答によって、実行が確定して閉じる前にターンが終わる。
      expect(turn.complete.mock.calls[0]).toEqual([]);
      expect(order.slice(0, 3)).toEqual(['start', 'complete', 'close']);
    });

    // 【補足】Mod が投稿したプロンプトは、実行がアイドルになってから独立したターンとして実行されることを確認する。
    it('runs a prompt a Mod submitted as a turn of its own once the run is idle', async () => {
      setupMetricsMock();
      const { order, turn, startTurn, submitted, notePersonPrompt } =
        installModTurn();
      const finished: ServerLlmStreamEvent = {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: undefined },
      };
      // The Mod submits while the person's turn ends.
      // 日本語: 人のターンが終わる間に Mod がプロンプトを投稿する。
      turn.complete.mockImplementationOnce(async () => {
        order.push('complete');
        submitted.push(
          { plugin: 'lint', text: 'Run the linter', context: ['note'] },
          { plugin: 'lint', text: 'Say done', asUser: true },
        );
      });
      admitting(() => createStreamFromEvents([finished]));

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Fix it',
        'mod-prompt',
      );

      expect(exitCode).toBe(0);
      expect(notePersonPrompt).toHaveBeenCalledOnce();
      const calls = mockLlmClient.sendMessageStream.mock.calls;
      expect(calls).toHaveLength(3);
      expect(calls[1][0]).toEqual([
        {
          text: frameModPrompt({
            plugin: 'lint',
            text: 'Run the linter',
            context: ['note'],
          }),
        },
      ]);
      expect(calls[1][3]).toMatchObject({
        type: SendMessageType.UserQuery,
        submittedPrompt: 'Run the linter',
        submittedByMod: 'lint',
        promptContext: ['note'],
        memoryRecallQuery: 'Run the linter',
      });
      expect(calls[1][3]).not.toHaveProperty('notificationDisplayText');
      // Submitted as the person's own words, the model reads it bare.
      // 日本語: 人自身の言葉として投稿されたので、モデルはそれをそのまま（枠で囲まずに）読む。
      expect(calls[2][0]).toEqual([{ text: 'Say done' }]);
      expect(calls[2][3]).toMatchObject({ submittedAsUser: true });
      expect(calls[2][3]).not.toHaveProperty('promptContext');
      // The Mods hear each of those turns too.
      // 日本語: Mod はそれらの各ターンも受け取る。
      expect(startTurn.mock.calls.map(([text, , , id]) => [text, id])).toEqual([
        ['Fix it', calls[0][2]],
        ['Run the linter', calls[1][2]],
        ['Say done', calls[2][2]],
      ]);
      // The person's prompt resets the Mods' count before its turn starts, and
      // the person's turn ends before the Mod's prompt starts its own.
      // 日本語: 人のプロンプトはそのターン開始前に Mod のカウントをリセットし、人のターンは Mod のプロンプトが自分のターンを
      // 始める前に終わる。
      expect(notePersonPrompt.mock.invocationCallOrder[0]).toBeLessThan(
        startTurn.mock.invocationCallOrder[0],
      );
      expect(order.slice(0, 3)).toEqual(['start', 'complete', 'start']);
      // Each turn hears what its own request streamed.
      // 日本語: 各ターンは自身のリクエストがストリームした内容を受け取る。
      expect(turn.saw).toHaveBeenCalledTimes(3);
      expect(order.at(-1)).toBe('close');
    });

    // 【補足】Mod が投稿したプロンプトを stream-json クライアントに知らせることを確認する。
    it('tells a stream-json client of a prompt a Mod submitted', async () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      setupMetricsMock();
      const { turn, submitted } = installModTurn();
      turn.complete.mockImplementationOnce(async () => {
        submitted.push({ plugin: 'lint', text: 'Run the linter' });
      });
      admitting(() =>
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Done.' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );

      await runNonInteractive(mockConfig, mockSettings, 'Fix it', 'mod-sdk');

      const messages = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const named = messages.findIndex(
        (message) =>
          message.type === 'system' && message.subtype === 'mod_prompt',
      );
      expect(named).toBeGreaterThan(0);
      expect(messages[named].data).toEqual({ mod: 'lint' });
      expect(messages[named - 1]).toMatchObject({ type: 'user' });
      expect(JSON.stringify(messages[named - 1].message)).toContain(
        'Run the linter',
      );
      // It comes before the turn the prompt starts.
      // 日本語: それはプロンプトが開始するターンより前に来る。
      expect(
        messages.findIndex(
          (message, index) => index > named && message.type === 'assistant',
        ),
      ).toBeGreaterThan(named);
    });

    // 【補足】プロバイダーの重複呼び出しで停止した Mod ターンは、エラーとして終わることを確認する。
    it('ends a Mod turn a duplicate provider call stops as an error', async () => {
      setupMetricsMock();
      mockLlmClient.getHistoryToolCallFingerprints.mockReturnValue(
        new Map([
          [
            'tool-drain',
            getToolCallFingerprint('testTool', { arg1: 'value1' }),
          ],
        ]),
      );
      const { turn, submitted } = installModTurn();
      turn.complete.mockImplementationOnce(async () => {
        submitted.push({ plugin: 'lint', text: 'Run the linter' });
      });
      const toolCall = (callId: string, providerCallId: string, arg1: string) =>
        ({
          type: LlmEventType.ToolCallRequest,
          value: {
            callId,
            providerCallId,
            name: 'testTool',
            args: { arg1 },
            isClientInitiated: false,
            prompt_id: 'mod-dup',
          },
        }) as ServerLlmStreamEvent;
      const duplicate = toolCall(
        'tool-drain__qwen_dup_2',
        'tool-drain',
        'value1',
      );
      const rounds: ServerLlmStreamEvent[][] = [
        [
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ],
        [duplicate],
        [duplicate, toolCall('tool-fresh', 'tool-fresh', 'value2')],
      ];
      admitting(() => createStreamFromEvents(rounds.shift() ?? []));

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Fix it',
        'mod-dup',
      );

      expect(exitCode).toBe(1);
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
      // The person's turn ends with its answer; the Mod's as an error.
      // 日本語: 人のターンは回答で終わり、Mod のターンはエラーで終わる。
      expect(turn.complete.mock.calls[0]).toEqual([]);
      expect(turn.complete.mock.calls[1]).toEqual(['error']);
    });

    // 【補足】実行が早期に止まった場合、Mod が投稿したプロンプトを次の実行に持ち越さないことを確認する。
    it('does not carry a prompt a Mod submitted into the next run once a run stops early', async () => {
      setupMetricsMock();
      const { turn, submitted } = installModTurn();
      // A stream-json session runs every message on the same Mods.
      // 日本語: stream-json セッションはすべてのメッセージを同じ Mod 上で実行する。
      const modSession = ModSession.create(
        mockConfig,
        mockSettings,
        undefined as never,
      );
      turn.complete.mockImplementationOnce(async () => {
        submitted.push({ plugin: 'lint', text: 'Run the linter' });
      });
      admitting(() =>
        createStreamFromEvents([
          {
            type: LlmEventType.Error,
            value: { error: { message: 'boom', status: 500 } },
          },
        ]),
      );
      await runNonInteractive(mockConfig, mockSettings, 'Fix it', 'mod-stop', {
        modSession,
      }).catch(() => undefined);
      expect(submitted).toEqual([]);

      admitting(() =>
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );
      await runNonInteractive(mockConfig, mockSettings, 'Next', 'mod-next', {
        modSession,
      });
      expect(
        mockLlmClient.sendMessageStream.mock.calls.map(([request]) =>
          JSON.stringify(request),
        ),
      ).toEqual([
        expect.stringContaining('Fix it'),
        expect.stringContaining('Next'),
      ]);
    });

    // 【補足】Mod コマンドの返信を、引き継ぐターンより前にテキスト出力することを確認する。
    it('prints a Mod command reply in text output before the turn it hands on', async () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.TEXT);
      setupMetricsMock();
      const { submitted } = installModTurn();
      mockGetCommands.mockReturnValue([
        {
          name: 'review',
          description: 'review',
          kind: CommandKind.FILE,
          action: vi.fn(async () => {
            submitted.push({ plugin: 'lint', text: 'Review the diff' });
            return {
              type: 'message',
              messageType: 'info',
              content: 'Review queued.',
            };
          }),
        },
      ]);
      admitting(() =>
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Reviewed.' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        '/review',
        'mod-command-text',
      );

      expect(exitCode).toBe(0);
      const stdout = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('');
      expect(stdout).toContain('Review queued.\n');
      expect(stdout.indexOf('Review queued.')).toBeLessThan(
        stdout.indexOf('Reviewed.'),
      );
    });

    // 【補足】Mod コマンドの返信が保留していた worktree 通知を、引き継ぐターンに渡すことを確認する。
    it('gives the worktree notice a Mod command reply held to the turn it hands on', async () => {
      setupMetricsMock();
      const { submitted } = installModTurn();
      vi.mocked(mockConfig.consumePendingStartupWorktreeNotice).mockReturnValue(
        'Working in worktree wt-1.',
      );
      mockGetCommands.mockReturnValue([
        {
          name: 'review',
          description: 'review',
          kind: CommandKind.FILE,
          action: vi.fn(async () => {
            submitted.push({ plugin: 'lint', text: 'Review the diff' });
            return {
              type: 'message',
              messageType: 'info',
              content: 'Review queued.',
            };
          }),
        },
      ]);
      admitting(() =>
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        '/review',
        'mod-command-worktree',
      );

      const calls = mockLlmClient.sendMessageStream.mock.calls;
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toEqual([
        {
          text: '<system-reminder>\nWorking in worktree wt-1.\n</system-reminder>\n\n',
        },
        { text: frameModPrompt({ plugin: 'lint', text: 'Review the diff' }) },
      ]);
    });

    // 【補足】Mod コマンドが投稿したプロンプトは、コマンドの返信の後に実行されることを確認する。
    it('runs a prompt a Mod command submitted after the command replies', async () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      setupMetricsMock();
      const { startTurn, submitted } = installModTurn();
      // A Mod command answers with a message once it has handed work on.
      // 日本語: Mod コマンドは作業を引き継いだ後にメッセージで応答する。
      mockGetCommands.mockReturnValue([
        {
          name: 'review',
          description: 'review',
          kind: CommandKind.FILE,
          action: vi.fn(async () => {
            submitted.push({ plugin: 'lint', text: 'Review the diff' });
            return {
              type: 'message',
              messageType: 'info',
              content: 'Review queued.',
            };
          }),
        },
      ]);
      admitting(() =>
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Reviewed.' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        '/review',
        'mod-command',
      );

      expect(exitCode).toBe(0);
      // The command's reply is no turn: the only request is the Mod's prompt.
      // 日本語: コマンドの返信はターンではない。リクエストは Mod のプロンプトの 1 件だけ。
      const calls = mockLlmClient.sendMessageStream.mock.calls;
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toEqual([
        { text: frameModPrompt({ plugin: 'lint', text: 'Review the diff' }) },
      ]);
      expect(calls[0][3]).toMatchObject({
        type: SendMessageType.UserQuery,
        submittedByMod: 'lint',
      });
      expect(startTurn.mock.calls.map(([text]) => text)).toEqual([
        'Review the diff',
      ]);
      expect(submitted).toEqual([]);
      const messages = processStdoutSpy.mock.calls
        .map((call) => String(call[0]))
        .join('')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const reply = messages.findIndex(
        (message) =>
          message.type === 'assistant' &&
          JSON.stringify(message.message).includes('Review queued.'),
      );
      const named = messages.findIndex(
        (message) =>
          message.type === 'system' && message.subtype === 'mod_prompt',
      );
      // The reply comes first, then the Mod's prompt, and one result ends it.
      // 日本語: 最初に返信、次に Mod のプロンプト、そして 1 つの result で終わる。
      expect(reply).toBeGreaterThan(-1);
      expect(named).toBeGreaterThan(reply);
      expect(
        messages.filter((message) => message.type === 'result'),
      ).toHaveLength(1);
      expect(messages.at(-1)).toMatchObject({
        type: 'result',
        is_error: false,
        num_turns: 1,
      });
    });

    // 【補足】prompt.submit フックが渡したプロンプトとコンテキストが送信されることを確認する。
    it('sends the prompt and context the prompt.submit hooks passed on', async () => {
      setupMetricsMock();
      const { order, startTurn, submitPrompt } = installModTurn();
      submitPrompt.mockImplementation(async (text) => {
        order.push('submit');
        return { text: text.toUpperCase(), context: ['note'] };
      });
      admitting(() =>
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );

      await runNonInteractive(mockConfig, mockSettings, 'Fix it', 'rewrite');

      expect(submitPrompt).toHaveBeenCalledExactlyOnceWith(
        'Fix it',
        mockLlmClient.sendMessageStream.mock.calls[0][1],
      );
      const [request, , , options] =
        mockLlmClient.sendMessageStream.mock.calls[0];
      expect(JSON.stringify(request)).toContain('FIX IT');
      expect(JSON.stringify(request)).not.toContain('Fix it');
      expect(options).toMatchObject({
        submittedPrompt: 'FIX IT',
        promptContext: ['note'],
      });
      expect(startTurn.mock.calls[0][0]).toBe('FIX IT');
      expect(order.slice(0, 2)).toEqual(['submit', 'start']);
    });

    // 【補足】テキスト以外のブロック（画像など）を含むメッセージでは、フックはテキスト部分だけを受け取り書き換えられることを確認する。
    it('lets the hooks hear and rewrite only the text of a message with other blocks', async () => {
      setupMetricsMock();
      const { startTurn, submitPrompt } = installModTurn();
      submitPrompt.mockImplementation(async (text) => ({
        text: text.toUpperCase(),
      }));
      admitting(() =>
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );
      const image = '{"type":"image"}';

      await runNonInteractive(
        mockConfig,
        mockSettings,
        `Fix it\n${image}`,
        'blocks',
        {
          humanInput: { text: 'Fix it' },
          promptParts: { text: 'Fix it', blocks: [image] },
        },
      );

      expect(submitPrompt).toHaveBeenCalledExactlyOnceWith(
        'Fix it',
        expect.any(AbortSignal),
      );
      const [request, , , options] =
        mockLlmClient.sendMessageStream.mock.calls[0];
      expect(request).toEqual([{ text: `FIX IT\n${image}` }]);
      expect(options).toMatchObject({
        submittedPrompt: `FIX IT\n${image}`,
        humanInput: { text: 'FIX IT' },
      });
      expect(startTurn.mock.calls[0][0]).toBe('FIX IT');
    });

    // 【補足】フックがプロンプトを破棄した場合、実行が result 付きで終わることを確認する。
    it.each([OutputFormat.JSON, OutputFormat.TEXT])(
      'ends a run whose prompt a hook dropped with a result in %s',
      async (format) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
        setupMetricsMock();
        const { startTurn, submitPrompt } = installModTurn();
        submitPrompt.mockResolvedValue({
          drop: 'Prompt dropped by a hook: no secrets',
        });

        const exitCode = await runNonInteractive(
          mockConfig,
          mockSettings,
          'a secret',
          'dropped',
        );

        expect(exitCode).toBe(1);
        expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
        expect(startTurn).not.toHaveBeenCalled();
        if (format === OutputFormat.JSON) {
          const messages = JSON.parse(
            processStdoutSpy.mock.calls.map((call) => String(call[0])).join(''),
          );
          expect(messages.at(-1)).toMatchObject({
            type: 'result',
            is_error: true,
            error: { message: 'Prompt dropped by a hook: no secrets' },
          });
        } else {
          expect(processStderrSpy).toHaveBeenCalledWith(
            'Prompt dropped by a hook: no secrets\n',
          );
        }
      },
    );

    // 【補足】人が入力していないメッセージやテキストのないメッセージでは prompt.submit を発生させないことを確認する。
    it('raises no prompt.submit for a message no person typed or without text', async () => {
      setupMetricsMock();
      const { submitPrompt, notePersonPrompt } = installModTurn();
      mockLlmClient.sendMessageStream.mockImplementation(() =>
        createStreamFromEvents([]),
      );
      const result = '{"type":"tool_result","tool_use_id":"t1"}';

      await runNonInteractive(mockConfig, mockSettings, result, 'tool', {
        promptParts: { text: '', blocks: [result] },
        fromTool: true,
      });
      await runNonInteractive(
        mockConfig,
        mockSettings,
        `Done\n${result}`,
        'tool-text',
        {
          promptParts: { text: 'Done', blocks: [result] },
          fromTool: true,
        },
      );
      // A client's tool results are not the person's prompts, so they leave
      // the Mods' turn count as it is.
      // 日本語: クライアントのツール結果は人のプロンプトではないので、Mod のターンカウントはそのままにする。
      expect(notePersonPrompt).not.toHaveBeenCalled();
      const image = '{"type":"image"}';
      await runNonInteractive(mockConfig, mockSettings, image, 'image', {
        promptParts: { text: '', blocks: [image] },
      });

      expect(submitPrompt).not.toHaveBeenCalled();
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
    });

    // 【補足】スラッシュコマンドや通知では prompt.submit を発生させないことを確認する。
    it('raises no prompt.submit for a slash command or a notification', async () => {
      setupMetricsMock();
      const { submitPrompt, notePersonPrompt } = installModTurn();
      mockGetCommands.mockReturnValue([
        {
          name: 'review',
          description: 'review',
          kind: CommandKind.FILE,
          action: vi.fn().mockResolvedValue({
            type: 'submit_prompt',
            content: [{ text: 'Review the diff' }],
          }),
        },
      ]);
      mockLlmClient.sendMessageStream.mockImplementation(() =>
        createStreamFromEvents([]),
      );

      await runNonInteractive(mockConfig, mockSettings, '/review', 'slash');
      await runNonInteractive(mockConfig, mockSettings, 'done', 'note', {
        sendMessageType: SendMessageType.Notification,
      });

      expect(submitPrompt).not.toHaveBeenCalled();
      // The person's slash command still lets the Mods' prompts start turns
      // again; a notification does not.
      // 日本語: 人のスラッシュコマンドは Mod のプロンプトが再びターンを開始できるようにするが、通知はそうしない。
      expect(notePersonPrompt).toHaveBeenCalledOnce();
    });

    // 【補足】core が受け付けなかったプロンプトではターンを開始しないことを確認する。
    it('starts no turn for a prompt core never admits', async () => {
      setupMetricsMock();
      const { startTurn } = installModTurn();
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents([
          {
            type: LlmEventType.UserPromptSubmitBlocked,
            value: { reason: 'blocked', originalPrompt: 'Fix it' },
          },
        ]),
      );

      await runNonInteractive(mockConfig, mockSettings, 'Fix it', 'blocked');

      expect(startTurn).not.toHaveBeenCalled();
    });

    // 【補足】Mod が result 付きでターンを終わらせられることを確認する。
    it.each([OutputFormat.JSON, OutputFormat.TEXT])(
      'lets a Mod end the turn with a result in %s',
      async (format) => {
        vi.mocked(mockConfig.getOutputFormat).mockReturnValue(format);
        setupMetricsMock();
        const mod = installModTurn();
        const aborts: boolean[] = [];
        admitting(async function* () {
          yield { type: LlmEventType.Content, value: 'Partial' };
          aborts.push(mod.abort(), mod.abort());
          yield { type: LlmEventType.UserCancelled } as ServerLlmStreamEvent;
        });

        const exitCode = await runNonInteractive(
          mockConfig,
          mockSettings,
          'Fix it',
          'mod-abort',
        );

        expect(exitCode).toBe(130);
        // The run is already ending, so a second call ends nothing.
        // 日本語: 実行は既に終了しつつあるので、2 回目の呼び出しは何も終わらせない。
        expect(aborts).toEqual([true, false]);
        // The run answers with a result rather than exiting as an interrupt.
        // 日本語: 実行は割り込みとして終了するのではなく、result で応答する。
        expect(process.exit).not.toHaveBeenCalled();
        expect(mod.turn.complete.mock.calls[0]).toEqual(['aborted']);
        if (format === OutputFormat.JSON) {
          const messages = JSON.parse(
            processStdoutSpy.mock.calls.map((call) => String(call[0])).join(''),
          );
          expect(messages.at(-1)).toMatchObject({
            type: 'result',
            is_error: true,
            error: { message: 'A Mod ended the turn.' },
          });
        } else {
          expect(processStderrSpy).toHaveBeenCalledWith(
            'A Mod ended the turn.\n',
          );
        }
      },
    );

    // 【補足】構造化出力の実行は「回答」として終わることを確認する。
    it('ends a structured-output run as an answer', async () => {
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
      });
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();
      const { order, turn } = installModTurn();
      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'ok' }],
      });
      admitting(() =>
        createStreamFromEvents([
          {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'tool-structured',
              name: 'structured_output',
              args: { summary: 'done' },
              isClientInitiated: false,
              prompt_id: 'mod-structured',
            },
          },
        ]),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'mod-structured',
      );

      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
      expect(turn.complete.mock.calls[0]).toEqual([]);
      expect(order.slice(0, 3)).toEqual(['start', 'complete', 'close']);
    });

    // 【補足】中断されたターンの継続も Mod が受け取れることを確認する。
    it('hears the continuation of an interrupted turn', async () => {
      setupMetricsMock();
      const { order, turn, startTurn } = installModTurn();
      mockLlmClient.getChat = vi.fn(() => ({
        getDebugResponses: mockGetDebugResponses,
        getHistoryShallow: vi.fn().mockReturnValue([]),
        getHistory: vi
          .fn()
          .mockReturnValue([
            { role: 'user', parts: [{ text: 'do the thing' }] },
          ]),
      }));
      admitting(() =>
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Done.' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: undefined },
          },
        ]),
      );

      await runNonInteractive(mockConfig, mockSettings, '', 'mod-continue', {
        continueInterrupted: true,
      });

      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
        [{ text: 'do the thing' }],
        expect.any(AbortSignal),
        'mod-continue',
        expect.objectContaining({ type: SendMessageType.Retry }),
      );
      // A continuation has no typed prompt.
      // 日本語: 継続には入力されたプロンプトがない。
      expect(startTurn).toHaveBeenCalledExactlyOnceWith(
        '',
        expect.any(AbortSignal),
        expect.any(Function),
        mockLlmClient.sendMessageStream.mock.calls[0][2],
      );
      expect(turn.complete.mock.calls[0]).toEqual([]);
      expect(order.slice(0, 3)).toEqual(['start', 'complete', 'close']);
    });

    // 【補足】実行予算で止まったターンはエラーとして終わることを確認する。
    it('ends a turn the run budget stops as an error', async () => {
      setupMetricsMock();
      vi.mocked(mockConfig.getMaxWallTimeSeconds).mockReturnValue(0.01);
      const mod = installModTurn();
      mockLlmClient.sendMessageStream.mockImplementation(
        (...args: unknown[]) => {
          (args[3] as { onPromptAdmitted?: () => void })?.onPromptAdmitted?.();
          const signal = args[1] as AbortSignal;
          return (async function* () {
            yield { type: LlmEventType.Content, value: 'Partial' };
            await new Promise((_, reject) =>
              signal.addEventListener(
                'abort',
                () => reject(new Error('stream aborted after budget expiry')),
                { once: true },
              ),
            );
          })();
        },
      );

      await expect(
        runNonInteractive(mockConfig, mockSettings, 'Fix it', 'mod-budget'),
      ).rejects.toThrow('process.exit(55) called');

      // The budget aborts the run's controller, yet no one cancelled the turn.
      // 日本語: 予算は実行のコントローラーを中断するが、誰もターンをキャンセルしていない。
      expect(mod.turn.complete.mock.calls[0]).toEqual(['error']);
    });

    // 【補足】Mod が tool.call フックからターンを終わらせられることを確認する。
    it('lets a Mod end the turn from its tool.call hook', async () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();
      const mod = installModTurn();
      // The hook calls $.turn.abort while the call waits on it.
      // 日本語: 呼び出しがフックを待っている間に、フックが $.turn.abort を呼ぶ。
      mockCoreExecuteToolCall.mockImplementation(async () => {
        mod.abort();
        return {
          callId: 'mod-ended-call',
          responseParts: [{ text: 'Tool denied by Mod.' }],
          resultDisplay: 'Tool denied by Mod.',
          error: new Error('Tool denied by Mod.'),
          errorType: undefined,
        };
      });
      admitting(() =>
        createStreamFromEvents([
          {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'mod-ended-call',
              name: 'run_shell_command',
              args: { command: 'echo should-not-run' },
              isClientInitiated: false,
              prompt_id: 'mod-tool-abort',
            },
          },
        ]),
      );

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Fix it',
        'mod-tool-abort',
      );

      expect(exitCode).toBe(130);
      expect(mod.turn.complete.mock.calls[0]).toEqual(['aborted']);
      const messages = JSON.parse(
        processStdoutSpy.mock.calls.map((call) => String(call[0])).join(''),
      );
      expect(messages.at(-1)).toMatchObject({
        type: 'result',
        is_error: true,
        error: { message: 'A Mod ended the turn.' },
      });
    });

    // 【補足】Goal 継続が実行される前に、人の Goal ターンを終わらせることを確認する。
    it('ends the person’s Goal turn before a Goal continuation runs', async () => {
      setupMetricsMock();
      await prepareGoalState('active');
      let host: Parameters<typeof goalRuntime.bindHost>[0] | undefined;
      vi.mocked(mockConfig.bindGoalTurnHost).mockImplementation((bound) => {
        host = bound;
        return goalRuntime.bindHost(bound);
      });
      vi.spyOn(goalRuntime, 'finishTurn').mockResolvedValue(undefined);
      const { order, turn } = installModTurn();
      // update_goal ends the turn while the runtime queues a continuation.
      // 日本語: ランタイムが継続をキューに積む間に、update_goal がターンを終える。
      mockCoreExecuteToolCall.mockImplementation(async () => {
        const goal = goalRuntime.getSnapshot().goal!;
        await host!.startGoalTurn({
          permit: {
            goalId: goal.goalId,
            revision: goal.revision,
            turnId: 'goal-next',
          },
          continuationContext: 'existing goal',
        });
        return {
          callId: 'update-goal-terminal',
          responseParts: [{ text: 'proposal recorded' }],
          resultDisplay: 'proposal recorded',
          error: undefined,
          errorType: undefined,
          terminateTurn: true,
        };
      });
      mockLlmClient.sendMessageStream.mockImplementation(
        (
          _parts: Part[],
          _signal: AbortSignal,
          _promptId: string,
          sendOptions: {
            goalPermit?: GoalTurnPermit;
            onPromptAdmitted?: () => void;
          },
        ) => {
          sendOptions.onPromptAdmitted?.();
          order.push(
            `send ${order.filter((step) => step.startsWith('send')).length + 1}`,
          );
          return createStreamFromEvents(
            order.includes('send 2')
              ? [
                  { type: LlmEventType.Content, value: 'Continued.' },
                  {
                    type: LlmEventType.Finished,
                    value: { reason: undefined, usageMetadata: undefined },
                  },
                ]
              : [
                  {
                    type: LlmEventType.ToolCallRequest,
                    value: {
                      callId: 'update-goal-terminal',
                      name: 'update_goal',
                      args: {},
                      isClientInitiated: false,
                      prompt_id: 'goal-user-turn',
                      goalContext: sendOptions.goalPermit,
                    },
                  },
                ],
          );
        },
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'A real user update',
        'goal-user-turn',
      );

      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      // The continuation is not the person's turn: it ends first.
      // 日本語: 継続は人のターンではないので、人のターンが先に終わる。
      expect(order.slice(0, 4)).toEqual([
        'start',
        'send 1',
        'complete',
        'send 2',
      ]);
      expect(turn.complete.mock.calls[0]).toEqual([]);
    });

    // 【補足】ループ検出されたターンは、Mod が閉じる前にエラーとして終わることを確認する。
    it('ends a loop-detected turn as an error before the Mods close', async () => {
      setupMetricsMock();
      const { order, turn } = installModTurn();
      admitting(() =>
        createStreamFromEvents([
          {
            type: LlmEventType.LoopDetected,
            value: { loopType: LoopType.TURN_TOOL_CALL_CAP },
          },
        ]),
      );

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Fix it',
        'mod-loop',
      );

      expect(exitCode).toBe(1);
      expect(turn.complete.mock.calls[0]).toEqual(['error']);
      // A close first would end the turn as aborted.
      // 日本語: 先に close すると、ターンは中断（aborted）として終わってしまう。
      expect(order.slice(0, 3)).toEqual(['start', 'complete', 'close']);
    });

    // 【補足】リクエストが失敗したターンはエラーとして終わることを確認する。
    it('ends the turn as an error when its request fails', async () => {
      setupMetricsMock();
      const { turn } = installModTurn();
      admitting(() =>
        createStreamFromEvents([
          {
            type: LlmEventType.Error,
            value: { error: { message: 'boom', status: 500 } },
          },
        ]),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Fix it',
        'mod-error',
      ).catch(() => undefined);

      expect(turn.complete.mock.calls[0]).toEqual(['error']);
    });
  });

  // 【補足】テキストモードで API エラーが起きたら、エラーコードで終了することを確認する。
  it('should handle API errors in text mode and exit with error code', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.TEXT);
    setupMetricsMock();

    // Simulate an API error event (like 401 unauthorized)
    // 日本語: API エラーイベント（401 Unauthorized など）を模擬する
    const apiErrorEvent: ServerLlmStreamEvent = {
      type: LlmEventType.Error,
      value: {
        error: {
          message: '401 Incorrect API key provided',
          status: 401,
        },
      },
    };

    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([apiErrorEvent]),
    );

    let thrownError: Error | null = null;
    try {
      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Test input',
        'prompt-id-api-error',
      );
      // Should not reach here
      // 日本語: ここには到達しないはず
      expect.fail('Expected error to be thrown');
    } catch (error) {
      thrownError = error as Error;
    }

    // Should throw with the API error message
    // 日本語: API エラーメッセージ付きで例外が投げられるはず
    expect(thrownError).toBeTruthy();
    expect(thrownError?.message).toContain('401');
    expect(thrownError?.message).toContain('Incorrect API key provided');

    // Verify error was written to stderr
    // 日本語: エラーが stderr に書き込まれたことを確認する
    expect(processStderrSpy).toHaveBeenCalled();
    const stderrCalls = processStderrSpy.mock.calls;
    const errorOutput = stderrCalls.map((call) => call[0]).join('');
    expect(errorOutput).toContain('401');
    expect(errorOutput).toContain('Incorrect API key provided');
  });

  // 【補足】モデルストリームが API エラーを出したら、stream-json の実行を失敗にすることを確認する。
  it('fails stream-json runs when the model stream emits an API error', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    setupMetricsMock();
    const apiErrorEvent: ServerLlmStreamEvent = {
      type: LlmEventType.Error,
      value: {
        error: {
          message: '429 Too Many Requests',
          status: 429,
        },
      },
    };
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([apiErrorEvent]),
    );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Test input',
        'prompt-id-stream-api-error',
      ),
    ).rejects.toBeInstanceOf(AlreadyReportedError);

    const messages = processStdoutSpy.mock.calls
      .map((call) => String(call[0]).trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { [key: string]: unknown });
    const results = messages.filter((message) => message['type'] === 'result');

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      subtype: 'error_during_execution',
      is_error: true,
      error: { message: expect.stringContaining('429 Too Many Requests') },
    });
  });

  it('does not double-wrap or double-format an API error in non-interactive mode', async () => {
    // Regression test for the bug where a 4xx error event flowed through
    // both the stream handler and handleError, each calling
    // parseAndFormatApiError once. The second pass would wrap the
    // already-formatted Error.message a second time, producing
    // "[API Error: [API Error: 402 ...]]" on stderr.
    //
    // We don't assert on the *number* of stderr writes here — JsonOutputAdapter
    // also emits the result message on the error path, which legitimately hits
    // stderr in TEXT mode (separate concern, separate channel). What we
    // strictly forbid is the double-wrap and any handleError-path duplicate.
    //
    // 日本語
    // リグレッションテスト: 4xx エラーイベントがストリームハンドラーと handleError の両方を通り、それぞれが
    // parseAndFormatApiError を 1 回ずつ呼んでいたバグに対するもの。2 回目で整形済みの Error.message がもう一度包まれ、
    // stderr に "[API Error: [API Error: 402 ...]]" と出ていた。
    // stderr への書き込み「回数」はここではアサートしない。JsonOutputAdapter もエラー経路で result メッセージを出力し、
    // それは TEXT モードでは正当に stderr に出る（別の関心事・別のチャネル）。厳密に禁止するのは二重の包みと、
    // handleError 経路での重複。
    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.TEXT);
    setupMetricsMock();
    const finalize = vi.fn();
    const flush = vi.fn().mockResolvedValue(undefined);
    (
      mockConfig as unknown as {
        getChatRecordingService: () => {
          finalize: () => void;
          flush: () => Promise<void>;
        };
      }
    ).getChatRecordingService = () => ({ finalize, flush });

    const apiErrorEvent: ServerLlmStreamEvent = {
      type: LlmEventType.Error,
      value: {
        error: {
          message: '402 Model gpt-oss-120b is not available for billing.',
          status: 402,
          requestId: 'a30a1854-1925-4da8-8803-73fee2865116',
        },
      },
    };

    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([apiErrorEvent]),
    );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Test input',
        'prompt-id-double-wrap',
      ),
    ).rejects.toBeInstanceOf(AlreadyReportedError);

    expect(finalize).toHaveBeenCalledOnce();
    expect(flush).toHaveBeenCalledOnce();

    const stderrOutput = processStderrSpy.mock.calls
      .map((call) => String(call[0]))
      .join('');

    // The "[API Error: [API Error:" double-wrap must never appear.
    // 日本語: "[API Error: [API Error:" という二重の包みは決して現れてはならない。
    if (stderrOutput.includes('[API Error: [API Error:')) {
      // Surface the raw bytes so a regression points at the actual offending
      // line instead of needing a debugger.
      // 日本語: 生のバイト列を表示して、リグレッション時にデバッガなしで問題の行を指し示せるようにする。
      const dump = processStderrSpy.mock.calls
        .map((call, i) => `  [${i}] ${JSON.stringify(call[0])}`)
        .join('\n');
      throw new Error(`unexpected double-wrap on stderr:\n${dump}`);
    }

    // Each formatted line ("[API Error: ...]") must contain the upstream
    // message verbatim — i.e. wrapping happens exactly once per emission.
    // 日本語: 整形された各行（"[API Error: ...]"）は上流のメッセージをそのまま含む。つまり包むのは出力ごとに 1 回だけ。
    for (const call of processStderrSpy.mock.calls) {
      const line = String(call[0]);
      if (line.startsWith('[API Error: ')) {
        // The opening "[API Error: " should appear once; if it appears twice,
        // we have a "[API Error: [API Error: ..." line.
        // 日本語: 先頭の "[API Error: " は 1 回だけ現れるべき。2 回現れたら "[API Error: [API Error: ..." の行になっている。
        expect(line.match(/\[API Error: /g)?.length ?? 0).toBe(1);
      }
    }

    // End-to-end pin for issue #14115: the StructuredError's requestId must
    // survive the whole forwarding chain onto the user-facing stderr line
    // (inside the closing bracket, so the idempotency guard above still
    // recognizes the line as formatted).
    // 日本語: issue #14115 の端から端までの固定: StructuredError の requestId は転送の連鎖全体を通して
    // ユーザー向けの stderr 行まで残らなければならない（閉じ括弧の内側に置くので、上の冪等性ガードは引き続き
    // その行を整形済みと認識できる）。
    expect(stderrOutput).toContain(
      '(request_id: a30a1854-1925-4da8-8803-73fee2865116)',
    );
  });

  // 【補足】JSON 形式で FatalInputError を処理し、独自の終了コードで終わることを確認する。
  it('should handle FatalInputError with custom exit code in JSON format', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
    setupMetricsMock();
    const fatalError = new FatalInputError('Invalid command syntax provided');

    mockLlmClient.sendMessageStream.mockImplementation(() => {
      throw fatalError;
    });

    let thrownError: Error | null = null;
    try {
      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Invalid syntax',
        'prompt-id-fatal',
      );
      // Should not reach here
      // 日本語: ここには到達しないはず
      expect.fail('Expected process.exit to be called');
    } catch (error) {
      thrownError = error as Error;
    }

    // Should throw because of mocked process.exit with custom exit code
    // 日本語: モックされた process.exit が独自の終了コードで呼ばれ、例外が投げられるはず
    expect(thrownError?.message).toBe('process.exit(42) called');

    const jsonError = JSON.stringify(
      {
        error: {
          type: 'FatalInputError',
          message: 'Invalid command syntax provided',
          code: 42,
        },
      },
      null,
      2,
    );
    expect(processStderrSpy).toHaveBeenCalledWith(`${jsonError}\n`);
  });

  // 【補足】プロンプトを返すスラッシュコマンドを実行し、そのプロンプトをモデルに送ることを確認する。
  it.each(bothLoops)(
    'should execute a slash command that returns a prompt ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      setupMetricsMock();
      const mockCommand = {
        name: 'testcommand',
        description: 'a test command',
        kind: CommandKind.FILE,
        action: vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: [{ text: 'Prompt from command' }],
        }),
      };
      mockGetCommands.mockReturnValue([mockCommand]);

      const events: ServerLlmStreamEvent[] = [
        { type: LlmEventType.Content, value: 'Response from command' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
        },
      ];
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents(events),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        '/testcommand',
        'prompt-id-slash',
      );

      // Ensure the prompt sent to the model is from the command, not the raw input
      // 日本語: モデルに送られたプロンプトが生の入力ではなくコマンド由来であることを確認する
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
        [{ text: 'Prompt from command' }],
        expect.any(AbortSignal),
        'prompt-id-slash',
        {
          type: SendMessageType.UserQuery,
          workflowModeEligible: false,
          modelOverride: undefined,
          submittedPrompt: '/testcommand',
          ...(shared ? { onPromptAdmitted: expect.any(Function) } : {}),
        },
      );

      expect(processStdoutSpy).toHaveBeenCalledWith('Response from command\n');
    },
  );

  // 【補足】UserPromptSubmit フック（ユーザーのプロンプト送信時に動くフック）による「受け付け（admission）」判定が、
  // 【補足】カスタムコマンドがプロンプトに展開される前に行われることを検証するテスト群。
  // 【補足】展開後の内容でなく、ユーザーが実際に入力したものに対してフックを適用するのが目的。
  describe('UserPromptSubmit admission before a command expands', () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    const admission = Object.freeze({ blocked: false });
    let deploy: SlashCommand & { action: Mock };
    const finishedStream = () =>
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'done' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ]);

    beforeEach(() => {
      setupMetricsMock();
      deploy = {
        name: 'deploy',
        description: 'deploy',
        kind: CommandKind.FILE,
        action: vi.fn().mockResolvedValue({
          type: 'submit_prompt',
          content: [{ text: 'deploy expanded' }],
        }),
      };
      for (const Loader of [
        McpPromptLoader,
        BuiltinCommandLoader,
        BundledSkillLoader,
        SkillCommandLoader,
        SavedWorkflowLoader,
      ]) {
        spies.push(
          vi
            .spyOn(Loader.prototype as ICommandLoader, 'loadCommands')
            .mockResolvedValue([]),
        );
      }
      spies.push(
        vi
          .spyOn(FileCommandLoader.prototype as ICommandLoader, 'loadCommands')
          .mockImplementation(async () => [deploy]),
      );
      mockCommandServiceCreate.mockImplementation(
        async (loaders: ICommandLoader[], signal: AbortSignal) => {
          const commands = (
            await Promise.all(
              loaders.map((loader) => loader.loadCommands(signal)),
            )
          )
            .flat()
            .map((command) => ({ ...command }));
          return {
            getCommands: () => commands,
            getCommandsForMode: (mode: ExecutionMode) =>
              filterCommandsForMode(commands, mode),
          };
        },
      );
      mockLlmClient.admitUserPrompt.mockResolvedValue(admission);
      mockLlmClient.sendMessageStream.mockImplementation(finishedStream);
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    // 【補足】カスタムコマンドを展開前に受け付け判定し、その判定結果を最初の送信に渡すことを確認する。
    it('admits a custom command before it expands and passes the admission to the first send', async () => {
      await runNonInteractive(
        mockConfig,
        mockSettings,
        '/deploy prod',
        'prompt-id-admit',
      );

      expect(mockLlmClient.admitUserPrompt).toHaveBeenCalledExactlyOnceWith(
        '/deploy prod',
        'prompt-id-admit',
      );
      expect(
        mockLlmClient.admitUserPrompt.mock.invocationCallOrder[0],
      ).toBeLessThan(deploy.action.mock.invocationCallOrder[0]!);
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledExactlyOnceWith(
        [{ text: 'deploy expanded' }],
        expect.any(AbortSignal),
        'prompt-id-admit',
        {
          type: SendMessageType.UserQuery,
          workflowModeEligible: false,
          modelOverride: undefined,
          submittedPrompt: '/deploy prod',
          promptAdmission: admission,
        },
      );
    });

    // 【補足】拒否されたコマンドは展開せずに、拒否を示す判定結果と一緒に送ることを確認する。
    it('sends a refused command unexpanded, with the admission that blocks it', async () => {
      const refused = Object.freeze({ blocked: true });
      mockLlmClient.admitUserPrompt.mockResolvedValue(refused);

      await runNonInteractive(
        mockConfig,
        mockSettings,
        '/deploy prod',
        'prompt-id-refused',
      );

      expect(deploy.action).not.toHaveBeenCalled();
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledExactlyOnceWith(
        [{ text: '/deploy prod' }],
        expect.any(AbortSignal),
        'prompt-id-refused',
        expect.objectContaining({
          type: SendMessageType.UserQuery,
          promptAdmission: refused,
        }),
      );
    });

    // 【補足】判定結果は最初の送信にだけ渡し、ツール結果の後続送信などには渡さないことを確認する。
    it('passes the admission to the first send only', async () => {
      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'Tool response' }],
        executionStatus: 'success',
      });
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'tool-1',
                name: 'testTool',
                args: {},
                isClientInitiated: false,
                prompt_id: 'prompt-id-tool',
              },
            },
          ]),
        )
        .mockImplementationOnce(finishedStream);

      await runNonInteractive(
        mockConfig,
        mockSettings,
        '/deploy prod',
        'prompt-id-tool',
      );

      const sendOptions = mockLlmClient.sendMessageStream.mock.calls.map(
        (call) => call[3],
      );
      expect(sendOptions).toEqual([
        expect.objectContaining({ promptAdmission: admission }),
        expect.not.objectContaining({ promptAdmission: expect.anything() }),
      ]);
      expect(mockLlmClient.admitUserPrompt).toHaveBeenCalledOnce();
    });

    // 【補足】通知のバッチ（ユーザー入力ではないもの）は受け付け判定の対象にしないことを確認する。
    it('does not admit a notification batch', async () => {
      await runNonInteractive(
        mockConfig,
        mockSettings,
        '/deploy prod',
        'prompt-id-notification',
        { sendMessageType: SendMessageType.Notification },
      );

      expect(mockLlmClient.admitUserPrompt).not.toHaveBeenCalled();
      expect(deploy.action).toHaveBeenCalledOnce();
    });

    // 【補足】受け付け判定の前後どちらでターンがキャンセルされても、コマンドを実行しないことを確認する。
    it.each([
      ['before admission', true],
      ['while admission runs', false],
    ])(
      'runs no command when the turn is cancelled %s',
      async (_, abortFirst) => {
        const turnAbortController = new AbortController();
        const cancel = () =>
          turnAbortController.abort(new TurnInterruptedError());
        if (abortFirst) cancel();
        mockLlmClient.admitUserPrompt.mockImplementation(async () => {
          cancel();
          return admission;
        });

        const exitCode = await runNonInteractive(
          mockConfig,
          mockSettings,
          '/deploy prod',
          'prompt-id-cancelled',
          {
            abortController: turnAbortController,
            recoverableCancellation: true,
          },
        );

        expect(exitCode).toBe(130);
        expect(mockLlmClient.admitUserPrompt).toHaveBeenCalledTimes(
          abortFirst ? 0 : 1,
        );
        expect(deploy.action).not.toHaveBeenCalled();
        expect(mockLlmClient.sendMessageStream).not.toHaveBeenCalled();
      },
    );
  });

  // 【補足】確認が必要なコマンド（headless では確認ダイアログを出せない）は早期に終了することを確認する。
  it('should handle command that requires confirmation by returning early', async () => {
    setupMetricsMock();
    const mockCommand = {
      name: 'confirm',
      description: 'a command that needs confirmation',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'confirm_shell_commands',
        commands: ['rm -rf /'],
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/confirm',
      'prompt-id-confirm',
    );

    // Should write error message through adapter to stdout (TEXT mode goes through JsonOutputAdapter)
    // 日本語: エラーメッセージはアダプター経由で stdout に書き出されるはず（TEXT モードも JsonOutputAdapter を通る）
    expect(processStderrSpy).toHaveBeenCalledWith(
      'Shell command confirmation is not supported in non-interactive mode. Use YOLO mode or pre-approve commands.\n',
    );
  });

  // 【補足】未知のスラッシュコマンドは、通常のプロンプトとしてモデルに送ることを確認する。
  it('should treat an unknown slash command as a regular prompt', async () => {
    setupMetricsMock();
    // No commands are mocked, so any slash command is "unknown"
    // 日本語: コマンドを一切モックしていないので、どのスラッシュコマンドも「未知」になる
    mockGetCommands.mockReturnValue([]);

    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Response to unknown' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/unknowncommand',
      'prompt-id-unknown',
    );

    // Ensure the raw input is sent to the model
    // 日本語: 生の入力がそのままモデルに送られることを確認する
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: '/unknowncommand' }],
      expect.any(AbortSignal),
      'prompt-id-unknown',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: false,
        modelOverride: undefined,
        submittedPrompt: '/unknowncommand',
      },
    );

    expect(processStdoutSpy).toHaveBeenCalledWith('Response to unknown\n');
  });

  // 【補足】存在はするが headless で使えないコマンド（/help など）は早期に終了することを確認する。
  it('should handle known but unsupported slash commands like /help by returning early', async () => {
    setupMetricsMock();
    // Mock a built-in command that exists but is not in the allowed list
    // 日本語: 存在するが許可リストにない組み込みコマンドをモックする
    const mockHelpCommand = {
      name: 'help',
      description: 'Show help',
      kind: CommandKind.BUILT_IN,
      action: vi.fn(),
    };
    mockGetCommands.mockReturnValue([mockHelpCommand]);

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/help',
      'prompt-id-help',
    );

    // Should write error message through adapter to stdout (TEXT mode goes through JsonOutputAdapter)
    // 日本語: エラーメッセージはアダプター経由で stdout に書き出されるはず（TEXT モードも JsonOutputAdapter を通る）
    expect(processStderrSpy).toHaveBeenCalledWith(
      'The command "/help" is not supported in this mode.\n',
    );
  });

  // 【補足】想定外のコマンド結果の型は、エラーとして早期に終了することを確認する。
  it('should handle unhandled command result types by returning early with error', async () => {
    setupMetricsMock();
    const mockCommand = {
      name: 'noaction',
      description: 'unhandled type',
      kind: CommandKind.FILE,
      action: vi.fn().mockResolvedValue({
        type: 'unhandled',
      }),
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/noaction',
      'prompt-id-unhandled',
    );

    // Should write error message to stderr
    // 日本語: エラーメッセージが stderr に書き出されるはず
    expect(processStderrSpy).toHaveBeenCalledWith(
      'Unknown command result type: unhandled\n',
    );
  });

  // 【補足】スラッシュコマンドの action に引数が渡されることを確認する。
  it('should pass arguments to the slash command action', async () => {
    setupMetricsMock();
    const mockAction = vi.fn().mockResolvedValue({
      type: 'submit_prompt',
      content: [{ text: 'Prompt from command' }],
    });
    const mockCommand = {
      name: 'testargs',
      description: 'a test command',
      kind: CommandKind.FILE,
      action: mockAction,
    };
    mockGetCommands.mockReturnValue([mockCommand]);

    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Acknowledged' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/testargs arg1 arg2',
      'prompt-id-args',
    );

    expect(mockAction).toHaveBeenCalledWith(expect.any(Object), 'arg1 arg2');

    expect(processStdoutSpy).toHaveBeenCalledWith('Acknowledged\n');
  });

  // 【補足】出力形式が stream-json のとき、JSON の封筒（envelope）を 1 行ずつ出力することを確認する。
  it('should emit stream-json envelopes when output format is stream-json', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Hello stream' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 4 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Stream input',
      'prompt-stream',
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));

    // First envelope should be system message (emitted at session start)
    // 日本語: 最初の封筒は system メッセージのはず（セッション開始時に出力される）
    expect(envelopes[0]).toMatchObject({
      type: 'system',
      subtype: 'init',
    });

    const assistantEnvelope = envelopes.find((env) => env.type === 'assistant');
    expect(assistantEnvelope).toBeTruthy();
    expect(assistantEnvelope?.message?.content?.[0]).toMatchObject({
      type: 'text',
      text: 'Hello stream',
    });
    const resultEnvelope = envelopes.at(-1);
    expect(resultEnvelope).toMatchObject({
      type: 'result',
      is_error: false,
      num_turns: 1,
    });
  });

  // 【補足】回復可能な中断を受けた stream-json のターンは、プロセスを終了せずに戻ることを確認する
  // 【補足】（stream-json は SDK から複数メッセージを受け取る長寿命セッションで使われるため）。
  it('returns from a recoverably interrupted stream-json turn without exiting', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      writes.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      );
      return true;
    });
    const turnAbortController = new AbortController();
    mockLlmClient.sendMessageStream.mockReturnValue(
      (async function* () {
        turnAbortController.abort(new TurnInterruptedError());
        yield {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
        } as ServerLlmStreamEvent;
      })(),
    );

    const exitCode = await runNonInteractive(
      mockConfig,
      mockSettings,
      'interrupt me',
      'prompt-recoverable-interrupt',
      {
        abortController: turnAbortController,
        recoverableCancellation: true,
      },
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    expect(exitCode).toBe(130);
    expect(process.exit).not.toHaveBeenCalled();
    expect(envelopes.at(-1)).toMatchObject({
      type: 'result',
      is_error: true,
      error: { message: 'Operation cancelled.' },
    });
    expect(endInteractionSpanSpy).toHaveBeenCalledWith('cancelled', {
      promptId: 'prompt-recoverable-interrupt',
    });
  });

  // 【補足】headless のタスクイベントに、実際に使われた fork コンテキストモードが含まれることを確認する。
  it('emits the effective fork context mode in headless task events', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      writes.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      );
      return true;
    });
    mockBackgroundTaskRegistry.setRegisterCallback.mockImplementation(
      (callback) => {
        callback?.({
          agentId: 'fork-tool-fork-1',
          toolUseId: 'tool-fork-1',
          description: 'Inherit parent context',
          subagentType: 'fork',
        });
      },
    );
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'Fork launched.' },
        {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 2 },
          },
        },
      ]),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Launch a context-inheriting fork',
      'prompt-headless-fork',
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    expect(envelopes).toContainEqual(
      expect.objectContaining({
        type: 'system',
        subtype: 'task_started',
        data: expect.objectContaining({
          task_id: 'fork-tool-fork-1',
          tool_use_id: 'tool-fork-1',
          subagent_type: 'fork',
        }),
      }),
    );
  });

  // 【補足】モニター（バックグラウンド監視）の終端通知を、headless の最終結果より前に flush することを確認する。
  it('flushes terminal monitor notifications before the final headless result', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const notificationXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>running</status>\n' +
      '<summary>Monitor emitted event #1.</summary>\n' +
      '<result>ready</result>\n' +
      '</task-notification>';
    const cancelledXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>cancelled</status>\n' +
      '<summary>Monitor was cancelled.</summary>\n' +
      '</task-notification>';
    let monitorNotificationCallback:
      | ((
          displayText: string,
          modelText: string,
          meta: {
            monitorId: string;
            toolUseId?: string;
            status: 'running' | 'completed' | 'failed' | 'cancelled';
            eventCount: number;
          },
        ) => void)
      | undefined;

    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      monitorNotificationCallback = cb ?? undefined;
      if (!cb) {
        return;
      }
      cb('Monitor "logs" event #1: ready', notificationXml, {
        monitorId: 'mon_1',
        toolUseId: 'tool_mon_1',
        status: 'running',
        eventCount: 1,
      });
    });
    mockMonitorRegistry.abortAll.mockImplementation(() => {
      monitorNotificationCallback?.(
        'Monitor "logs" was cancelled.',
        cancelledXml,
        {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'cancelled',
          eventCount: 1,
        },
      );
    });

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Monitor launched.' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 2 },
            },
          },
        ]),
      )
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Observed.' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 1 },
            },
          },
        ]),
      );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Watch the logs',
      'prompt-monitor',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
      2,
      [{ text: notificationXml }],
      expect.any(AbortSignal),
      'prompt-monitor/automatic/2',
      {
        type: SendMessageType.Notification,
        modelOverride: undefined,
        notificationDisplayText: 'Monitor "logs" event #1: ready',
      },
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    expect(
      envelopes.some(
        (env) =>
          env.type === 'system' &&
          env.subtype === 'task_notification' &&
          env.data?.task_id === 'mon_1',
      ),
    ).toBe(true);
    const cancelledNotificationIndex = envelopes.findIndex(
      (env) =>
        env.type === 'system' &&
        env.subtype === 'task_notification' &&
        env.data?.task_id === 'mon_1' &&
        env.data?.status === 'cancelled',
    );
    const resultIndex = envelopes.findIndex((env) => env.type === 'result');
    expect(cancelledNotificationIndex).toBeGreaterThanOrEqual(0);
    expect(resultIndex).toBeGreaterThan(cancelledNotificationIndex);
    expect(mockMonitorRegistry.abortAll).toHaveBeenCalledTimes(1);
    expect(envelopes.at(-1)).toMatchObject({
      type: 'result',
      is_error: false,
    });
  });

  // 【補足】異なる Todo 作業の連鎖から来た通知を、別々のバッチに分けることを確認する。
  it.each([false, true])(
    'keeps notifications from different Todo work chains in separate batches (shared loop: %s)',
    async (shared) => {
      setupMetricsMock();
      Object.assign(mockConfig, { isUnifiedAgentLoopEnabled: () => shared });

      const firstNotificationXml =
        '<task-notification>\n' +
        '<task-id>mon_1</task-id>\n' +
        '<kind>monitor</kind>\n' +
        '<status>running</status>\n' +
        '<summary>Monitor emitted event #1.</summary>\n' +
        '<result>ready</result>\n' +
        '</task-notification>';
      const secondNotificationXml =
        '<task-notification>\n' +
        '<task-id>mon_2</task-id>\n' +
        '<kind>monitor</kind>\n' +
        '<status>running</status>\n' +
        '<summary>Monitor emitted event #2.</summary>\n' +
        '<result>also ready</result>\n' +
        '</task-notification>';

      mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
        if (!cb) {
          return;
        }
        cb('Monitor "logs" event #1: ready', firstNotificationXml, {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'running',
          eventCount: 1,
          todoWorkChainId: 'chain-1',
        });
        cb('Monitor "build" event #1: ready', secondNotificationXml, {
          monitorId: 'mon_2',
          toolUseId: 'tool_mon_2',
          status: 'running',
          eventCount: 1,
          todoWorkChainId: 'chain-2',
        });
      });
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Started.' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'First notification.' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        )
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Second notification.' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Watch the logs',
        'prompt-monitor-work-chains',
      );

      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
      expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
        2,
        [{ text: firstNotificationXml }],
        expect.any(AbortSignal),
        'prompt-monitor-work-chains/automatic/2',
        expect.objectContaining({
          todoWorkChainId: 'chain-1',
        }),
      );
      expect(mockLlmClient.sendMessageStream).toHaveBeenNthCalledWith(
        3,
        [{ text: secondNotificationXml }],
        expect.any(AbortSignal),
        'prompt-monitor-work-chains/automatic/3',
        expect.objectContaining({
          todoWorkChainId: 'chain-2',
        }),
      );
    },
  );

  // 【補足】ツール呼び出し中の割り込みに対して、そのツールの結果（キャンセル）で応答することを確認する。
  it.each(bothLoops)(
    'answers an interrupt during a tool call with its result ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();
      // A stream-json session interrupts the running turn this way.
      // 日本語: stream-json セッションは実行中のターンをこの方法で割り込む。
      const abortController = new AbortController();
      mockCoreExecuteToolCall.mockImplementation(async () => {
        abortController.abort(new TurnInterruptedError());
        return {
          callId: 'interrupted-call',
          responseParts: [{ text: 'cancelled' }],
          resultDisplay: 'cancelled',
          error: new Error('cancelled'),
          errorType: undefined,
        };
      });
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents([
          {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'interrupted-call',
              name: 'run_shell_command',
              args: { command: 'sleep 10' },
              isClientInitiated: false,
              prompt_id: 'interrupted-tool',
            },
          },
        ]),
      );

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Run it',
        'interrupted-tool',
        { abortController, recoverableCancellation: true },
      );

      expect(exitCode).toBe(130);
      const messages = JSON.parse(
        processStdoutSpy.mock.calls.map((call) => String(call[0])).join(''),
      );
      expect(messages.at(-1)).toMatchObject({
        type: 'result',
        is_error: true,
        error: { message: 'Operation cancelled.' },
      });
    },
  );

  // 【補足】共有ループでは、クライアント側のセッションターン上限で実行を終えることを確認する（#15325）。
  it('ends the run at the client session turn limit on the shared loop (#15325)', async () => {
    setupMetricsMock();
    Object.assign(mockConfig, { isUnifiedAgentLoopEnabled: () => true });
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents([{ type: LlmEventType.MaxSessionTurns }]),
    );

    await expect(
      runNonInteractive(
        mockConfig,
        mockSettings,
        'Second question',
        'prompt-client-turn-cap',
      ),
    ).rejects.toThrow('process.exit(53) called');
    expect(processStderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('Reached max session turns'),
    );
  });

  // Intended difference: headless charges a drain item one turn, while the
  // client counts each of its rounds, and only the shared loop honours the
  // client's limit.
  // 日本語: 意図的な違い: headless は drain 項目 1 件を 1 ターンと数えるが、クライアントは自分の各ラウンドを数え、
  // クライアントの上限に従うのは共有ループだけ。
  it.each(bothLoops)(
    'handles the client session turn limit inside a drain item ($loop)',
    async ({ shared }) => {
      if (shared) useSharedLoopWithModToolHooks();
      setupMetricsMock();

      const notificationXml =
        '<task-notification>\n' +
        '<task-id>mon_1</task-id>\n' +
        '<kind>monitor</kind>\n' +
        '<status>running</status>\n' +
        '<summary>Monitor emitted event #1.</summary>\n' +
        '<result>ready</result>\n' +
        '</task-notification>';
      mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
        if (!cb) return;
        cb('Monitor "logs" event #1: ready', notificationXml, {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'running',
          eventCount: 1,
        });
      });

      const drainToolCallEvent: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-drain',
          name: 'testTool',
          args: { arg1: 'value1' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-drain-turn-cap',
        },
      };
      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'Tool response' }],
      });

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Monitor launched.' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 2 },
              },
            },
          ]),
        )
        .mockReturnValueOnce(createStreamFromEvents([drainToolCallEvent]))
        .mockReturnValueOnce(
          createStreamFromEvents([{ type: LlmEventType.MaxSessionTurns }]),
        );

      // A drain item runs detached from the run's promise, so a throwing exit
      // would surface as an unhandled rejection; hold the exit open instead,
      // as the real process ends there.
      // 日本語: drain 項目は実行の Promise から切り離されて動くので、例外を投げる exit は未処理の reject として表に出てしまう。
      // 代わりに exit を開いたままにする（本物のプロセスはそこで終わるため）。
      if (shared) {
        vi.mocked(process.exit).mockImplementation(
          () => new Promise<never>(() => {}) as never,
        );
      }
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'Watch the logs',
        'prompt-id-drain-turn-cap',
      );

      if (shared) {
        await vi.waitFor(() => expect(process.exit).toHaveBeenCalledWith(53));
        expect(processStderrSpy).toHaveBeenCalledWith(
          expect.stringContaining('Reached max session turns'),
        );
      } else {
        await expect(run).resolves.toBe(0);
      }
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】it.skip のため現在は実行されないテスト。userEnvelope 指定時に user 封筒を 1 つだけ出力することを確認する予定のもの。
  it.skip('should emit a single user envelope when userEnvelope is provided', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'Handled once' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 2 } },
        },
      ]),
    );

    const userEnvelope = {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '来自 envelope 的消息',
          },
        ],
      },
    } as unknown as CLIUserMessage;

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'ignored input',
      'prompt-envelope',
      {
        userMessage: userEnvelope,
      },
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));

    const userEnvelopes = envelopes.filter((env) => env.type === 'user');
    expect(userEnvelopes).toHaveLength(0);
  });

  // 【補足】キャンセル後にキューに残っていた「実行中」モニターイベントは破棄することを確認する。
  it('drops a queued running monitor event after cancellation', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const notificationXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>running</status>\n' +
      '<summary>Monitor emitted event #1.</summary>\n' +
      '<result>ready</result>\n' +
      '</task-notification>';
    let monitorStatus = 'running';
    mockMonitorRegistry.get.mockImplementation(() => ({
      status: monitorStatus,
    }));
    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      if (!cb) return;
      cb('Monitor "logs" event #1: ready', notificationXml, {
        monitorId: 'mon_1',
        toolUseId: 'tool_mon_1',
        status: 'running',
        eventCount: 1,
      });
      monitorStatus = 'cancelled';
    });
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'Monitor stopped.' },
        {
          type: LlmEventType.Finished,
          value: {
            reason: undefined,
            usageMetadata: { totalTokenCount: 2 },
          },
        },
      ]),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Start then stop a monitor',
      'prompt-monitor-cancel',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(1);
    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    expect(
      envelopes.some(
        (env) =>
          env.type === 'user' &&
          Array.isArray(env.message?.content) &&
          env.message.content.some(
            (block: unknown) =>
              typeof block === 'object' &&
              block !== null &&
              'text' in block &&
              block.text === 'Monitor "logs" event #1: ready',
          ),
      ),
    ).toBe(false);
    expect(
      envelopes.some(
        (env) =>
          env.type === 'system' &&
          env.subtype === 'task_notification' &&
          env.data?.task_id === 'mon_1',
      ),
    ).toBe(false);
  });

  // 【補足】遅れて届くモニター出力が、一回限りの実行をいつまでも生かし続けないことを確認する。
  it('does not let late monitor output keep one-shot runs alive', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const firstNotificationXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>running</status>\n' +
      '<summary>Monitor emitted event #1.</summary>\n' +
      '<result>ready</result>\n' +
      '</task-notification>';
    const secondNotificationXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>running</status>\n' +
      '<summary>Monitor emitted event #2.</summary>\n' +
      '<result>still running</result>\n' +
      '</task-notification>';
    const cancelledXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>cancelled</status>\n' +
      '<summary>Monitor was cancelled.</summary>\n' +
      '</task-notification>';

    let monitorNotificationCallback:
      | ((
          displayText: string,
          modelText: string,
          meta: {
            monitorId: string;
            toolUseId?: string;
            status: 'running' | 'completed' | 'failed' | 'cancelled';
            eventCount: number;
          },
        ) => void)
      | undefined;

    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      monitorNotificationCallback = cb ?? undefined;
      if (!cb) {
        return;
      }
      cb('Monitor "logs" event #1: ready', firstNotificationXml, {
        monitorId: 'mon_1',
        toolUseId: 'tool_mon_1',
        status: 'running',
        eventCount: 1,
      });
    });
    mockMonitorRegistry.abortAll.mockImplementation(() => {
      monitorNotificationCallback?.(
        'Monitor "logs" was cancelled.',
        cancelledXml,
        {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'cancelled',
          eventCount: 2,
        },
      );
    });

    async function* secondTurnStream(): AsyncGenerator<ServerLlmStreamEvent> {
      yield { type: LlmEventType.Content, value: 'Observed.' };
      monitorNotificationCallback?.(
        'Monitor "logs" event #2: still running',
        secondNotificationXml,
        {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'running',
          eventCount: 2,
        },
      );
      yield {
        type: LlmEventType.Finished,
        value: {
          reason: undefined,
          usageMetadata: { totalTokenCount: 1 },
        },
      };
    }

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Monitor launched.' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 2 },
            },
          },
        ]),
      )
      .mockReturnValueOnce(secondTurnStream());

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Watch the logs',
      'prompt-monitor-cutover',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    const monitorNotifications = envelopes.filter(
      (env) =>
        env.type === 'system' &&
        env.subtype === 'task_notification' &&
        env.data?.task_id === 'mon_1',
    );
    expect(
      monitorNotifications.filter((env) => env.data?.status === 'running'),
    ).toHaveLength(2);
    expect(
      monitorNotifications.some((env) => env.data?.status === 'cancelled'),
    ).toBe(true);
    expect(envelopes.at(-1)).toMatchObject({
      type: 'result',
      is_error: false,
    });
  });

  // 【補足】一回限りの実行の完了前に届いたモニター出力は、SDK にストリームすることを確認する。
  it('streams late monitor output to the SDK before one-shot completion', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue(
      OutputFormat.STREAM_JSON,
    );
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    let keepBackgroundTaskOpen = true;
    let lateMonitorEventEmitted = false;
    mockBackgroundTaskRegistry.hasUnfinalizedTasks.mockImplementation(() => {
      if (keepBackgroundTaskOpen && !lateMonitorEventEmitted) {
        lateMonitorEventEmitted = true;
        monitorNotificationCallback?.(
          'Monitor "logs" event #2: still running',
          secondNotificationXml,
          {
            monitorId: 'mon_1',
            toolUseId: 'tool_mon_1',
            status: 'running',
            eventCount: 2,
          },
        );
      }
      return keepBackgroundTaskOpen;
    });

    const firstNotificationXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>running</status>\n' +
      '<summary>Monitor emitted event #1.</summary>\n' +
      '<result>ready</result>\n' +
      '</task-notification>';
    const secondNotificationXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>running</status>\n' +
      '<summary>Monitor emitted event #2.</summary>\n' +
      '<result>still running</result>\n' +
      '</task-notification>';
    const cancelledXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>cancelled</status>\n' +
      '<summary>Monitor was cancelled.</summary>\n' +
      '</task-notification>';

    let monitorNotificationCallback:
      | ((
          displayText: string,
          modelText: string,
          meta: {
            monitorId: string;
            toolUseId?: string;
            status: 'running' | 'completed' | 'failed' | 'cancelled';
            eventCount: number;
          },
        ) => void)
      | undefined;

    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      monitorNotificationCallback = cb ?? undefined;
      if (!cb) {
        return;
      }
      cb('Monitor "logs" event #1: ready', firstNotificationXml, {
        monitorId: 'mon_1',
        toolUseId: 'tool_mon_1',
        status: 'running',
        eventCount: 1,
      });
    });
    mockMonitorRegistry.abortAll.mockImplementation(() => {
      monitorNotificationCallback?.(
        'Monitor "logs" was cancelled.',
        cancelledXml,
        {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'cancelled',
          eventCount: 2,
        },
      );
    });

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Monitor launched.' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 2 },
            },
          },
        ]),
      )
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'Observed.' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 1 },
            },
          },
        ]),
      );

    const runPromise = runNonInteractive(
      mockConfig,
      mockSettings,
      'Watch the logs',
      'prompt-monitor-late-sdk',
    );

    await vi.waitFor(() => {
      const envelopes = writes
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));
      const monitorNotifications = envelopes.filter(
        (env) =>
          env.type === 'system' &&
          env.subtype === 'task_notification' &&
          env.data?.task_id === 'mon_1',
      );

      expect(
        monitorNotifications.filter((env) => env.data?.status === 'running'),
      ).toHaveLength(2);
      expect(envelopes.some((env) => env.type === 'result')).toBe(false);
    });

    keepBackgroundTaskOpen = false;
    await runPromise;

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    expect(envelopes.at(-1)).toMatchObject({
      type: 'result',
      is_error: false,
    });
  });

  // 【補足】stream-json の result に、使用量メタデータ（トークン数）と API 所要時間が含まれることを確認する。
  it('should include usage metadata and API duration in stream-json result', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock({
      models: {
        'test-model': {
          api: {
            totalRequests: 1,
            totalErrors: 0,
            totalLatencyMs: 500,
          },
          tokens: {
            prompt: 11,
            candidates: 5,
            total: 16,
            cached: 3,
            thoughts: 0,
          },
          bySource: {},
        },
      },
    });

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const nowSpy = vi.spyOn(Date, 'now');
    let current = 0;
    nowSpy.mockImplementation(() => {
      current += 500;
      return current;
    });

    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'All done' },
      ]),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'usage test',
      'prompt-usage',
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    const resultEnvelope = envelopes.at(-1);
    expect(resultEnvelope?.type).toBe('result');
    expect(resultEnvelope?.duration_api_ms).toBeGreaterThan(0);
    expect(resultEnvelope?.usage).toEqual({
      input_tokens: 11,
      output_tokens: 5,
      total_tokens: 16,
      cache_read_input_tokens: 3,
    });

    nowSpy.mockRestore();
  });

  // 【補足】userMessage オプション（stream-json 入力側から渡されたメッセージ）がある場合、user メッセージを再出力しないことを確認する。
  it('should not emit user message when userMessage option is provided (stream-json input binding)', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Response from envelope' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    const userMessage: CLIUserMessage = {
      type: 'user',
      uuid: 'test-uuid',
      session_id: 'test-session',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'Message from stream-json input',
          },
        ],
      },
    };

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'ignored input',
      'prompt-envelope',
      {
        userMessage,
      },
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));

    // Should NOT emit user message since it came from userMessage option
    // 日本語: userMessage オプション由来なので user メッセージは出力しないはず
    const userEnvelopes = envelopes.filter((env) => env.type === 'user');
    expect(userEnvelopes).toHaveLength(0);

    // Should emit assistant message
    // 日本語: assistant メッセージは出力するはず
    const assistantEnvelope = envelopes.find((env) => env.type === 'assistant');
    expect(assistantEnvelope).toBeTruthy();

    // Verify the model received the correct parts from userMessage
    // 日本語: モデルが userMessage から正しいパートを受け取ったことを確認する
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: 'Message from stream-json input' }],
      expect.any(AbortSignal),
      'prompt-envelope',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'Message from stream-json input',
      },
    );
  });

  // 【補足】stream-json 形式では、ツール結果を user メッセージとして出力することを確認する（Anthropic API 風の形式）。
  it('should emit tool results as user messages in stream-json format', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        name: 'testTool',
        args: { arg1: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-tool',
      },
    };
    const toolResponse: Part[] = [
      {
        functionResponse: {
          name: 'testTool',
          response: { output: 'Tool executed successfully' },
        },
      },
    ];
    mockCoreExecuteToolCall.mockResolvedValue({ responseParts: toolResponse });

    const firstCallEvents: ServerLlmStreamEvent[] = [toolCallEvent];
    const secondCallEvents: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Final response' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 10 } },
      },
    ];

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents(firstCallEvents))
      .mockReturnValueOnce(createStreamFromEvents(secondCallEvents));

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Use tool',
      'prompt-id-tool',
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));

    // Should have tool use in assistant message
    // 日本語: assistant メッセージに tool_use が含まれるはず
    const assistantEnvelope = envelopes.find((env) => env.type === 'assistant');
    expect(assistantEnvelope).toBeTruthy();
    const toolUseBlock = assistantEnvelope?.message?.content?.find(
      (block: unknown) =>
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'tool_use',
    );
    expect(toolUseBlock).toBeTruthy();
    expect(toolUseBlock?.name).toBe('testTool');

    // Should have tool result as user message
    // 日本語: ツール結果が user メッセージとして含まれるはず
    const toolResultUserMessages = envelopes.filter(
      (env) =>
        env.type === 'user' &&
        Array.isArray(env.message?.content) &&
        env.message.content.some(
          (block: unknown) =>
            typeof block === 'object' &&
            block !== null &&
            'type' in block &&
            block.type === 'tool_result',
        ),
    );
    expect(toolResultUserMessages).toHaveLength(1);
    const toolResultBlock = toolResultUserMessages[0]?.message?.content?.find(
      (block: unknown) =>
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'tool_result',
    );
    expect(toolResultBlock?.tool_use_id).toBe('tool-1');
    expect(toolResultBlock?.is_error).toBe(false);
    expect(toolResultBlock?.content).toBe('Tool executed successfully');
    expect(writes.join('')).not.toContain('executionStatus');
    expect(writes.join('')).not.toContain('execution_status');
  });

  // 【補足】stream-json 形式では、ツールのエラーを tool_result ブロックに入れて出力することを確認する。
  it('should emit tool errors in tool_result blocks in stream-json format', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const toolCallEvent: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-error',
        name: 'errorTool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-id-error',
      },
    };
    mockCoreExecuteToolCall.mockResolvedValue({
      error: new Error('Tool execution failed'),
      errorType: ToolErrorType.EXECUTION_FAILED,
      executionStatus: 'error',
      responseParts: [
        {
          functionResponse: {
            name: 'errorTool',
            response: {
              output: 'Error: Tool execution failed',
            },
          },
        },
      ],
      resultDisplay: 'Tool execution failed',
    });

    const finalResponse: ServerLlmStreamEvent[] = [
      {
        type: LlmEventType.Content,
        value: 'I encountered an error',
      },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 10 } },
      },
    ];
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents([toolCallEvent]))
      .mockReturnValueOnce(createStreamFromEvents(finalResponse));

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Trigger error',
      'prompt-id-error',
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));

    // Tool errors are now captured in tool_result blocks with is_error=true,
    // not as separate system messages (see comment in nonInteractiveCli.ts line 307-309)
    // 日本語: ツールエラーは現在、別の system メッセージではなく is_error=true の tool_result ブロックに入る
    // （nonInteractiveCli.ts の 307〜309 行目のコメントを参照）
    // 【注意: 実装との差異】【推測】参照先の行番号は古い可能性が高い（現在の nonInteractiveCli.ts は 5000 行超で、該当箇所は移動している）。
    const toolResultMessages = envelopes.filter(
      (env) =>
        env.type === 'user' &&
        Array.isArray(env.message?.content) &&
        env.message.content.some(
          (block: unknown) =>
            typeof block === 'object' &&
            block !== null &&
            'type' in block &&
            block.type === 'tool_result',
        ),
    );
    expect(toolResultMessages.length).toBeGreaterThan(0);
    const toolResultBlock = toolResultMessages[0]?.message?.content?.find(
      (block: unknown) =>
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'tool_result',
    );
    expect(toolResultBlock?.tool_use_id).toBe('tool-error');
    expect(toolResultBlock?.is_error).toBe(true);
    expect(writes.join('')).not.toContain('executionStatus');
    expect(writes.join('')).not.toContain('execution_status');
  });

  // 【補足】includePartialMessages が true のとき、部分メッセージ（ストリーミング途中の差分）を出力することを確認する。
  it('should emit partial messages when includePartialMessages is true', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(true);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Hello' },
      { type: LlmEventType.Content, value: ' World' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Stream test',
      'prompt-partial',
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));

    // Should have stream events for partial messages
    // 日本語: 部分メッセージ用の stream イベントがあるはず
    const streamEvents = envelopes.filter((env) => env.type === 'stream_event');
    expect(streamEvents.length).toBeGreaterThan(0);

    // Should have message_start event
    // 日本語: message_start イベントがあるはず
    const messageStart = streamEvents.find(
      (ev) => ev.event?.type === 'message_start',
    );
    expect(messageStart).toBeTruthy();

    // Should have content_block_delta events for incremental text
    // 日本語: テキストを少しずつ送る content_block_delta イベントがあるはず
    const textDeltas = streamEvents.filter(
      (ev) => ev.event?.type === 'content_block_delta',
    );
    expect(textDeltas.length).toBeGreaterThan(0);
  });

  // 【補足】stream-json 形式で thinking（モデルの思考過程）ブロックを扱えることを確認する。
  it('should handle thinking blocks in stream-json format', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const events: ServerLlmStreamEvent[] = [
      {
        type: LlmEventType.Thought,
        value: { subject: 'Analysis', description: 'Processing request' },
      },
      { type: LlmEventType.Content, value: 'Response text' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 8 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Thinking test',
      'prompt-thinking',
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));

    const assistantEnvelope = envelopes.find((env) => env.type === 'assistant');
    expect(assistantEnvelope).toBeTruthy();

    const thinkingBlock = assistantEnvelope?.message?.content?.find(
      (block: unknown) =>
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'thinking',
    );
    expect(thinkingBlock).toBeTruthy();
    expect(thinkingBlock?.signature).toBe('Analysis');
    expect(thinkingBlock?.thinking).toContain('Processing request');
  });

  // 【補足】stream-json 形式で複数のツール呼び出しを扱えることを確認する。
  it('should handle multiple tool calls in stream-json format', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const toolCall1: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-1',
        name: 'firstTool',
        args: { param: 'value1' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-multi',
      },
    };
    const toolCall2: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'tool-2',
        name: 'secondTool',
        args: { param: 'value2' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-multi',
      },
    };

    mockCoreExecuteToolCall
      .mockResolvedValueOnce({
        responseParts: [{ text: 'First tool result' }],
      })
      .mockResolvedValueOnce({
        responseParts: [{ text: 'Second tool result' }],
      });

    const firstCallEvents: ServerLlmStreamEvent[] = [toolCall1, toolCall2];
    const secondCallEvents: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Combined response' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 15 } },
      },
    ];

    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(createStreamFromEvents(firstCallEvents))
      .mockReturnValueOnce(createStreamFromEvents(secondCallEvents));

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Multiple tools',
      'prompt-id-multi',
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));

    // Should have assistant message with both tool uses
    // 日本語: 両方の tool_use を含む assistant メッセージがあるはず
    const assistantEnvelope = envelopes.find((env) => env.type === 'assistant');
    expect(assistantEnvelope).toBeTruthy();
    const toolUseBlocks = assistantEnvelope?.message?.content?.filter(
      (block: unknown) =>
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'tool_use',
    );
    expect(toolUseBlocks?.length).toBe(2);
    const toolNames = (toolUseBlocks ?? []).map((b: unknown) => {
      if (
        typeof b === 'object' &&
        b !== null &&
        'name' in b &&
        typeof (b as { name: unknown }).name === 'string'
      ) {
        return (b as { name: string }).name;
      }
      return '';
    });
    expect(toolNames).toContain('firstTool');
    expect(toolNames).toContain('secondTool');

    // Should have two tool result user messages
    // 日本語: ツール結果の user メッセージが 2 件あるはず
    const toolResultMessages = envelopes.filter(
      (env) =>
        env.type === 'user' &&
        Array.isArray(env.message?.content) &&
        env.message.content.some(
          (block: unknown) =>
            typeof block === 'object' &&
            block !== null &&
            'type' in block &&
            block.type === 'tool_result',
        ),
    );
    expect(toolResultMessages.length).toBe(2);
  });

  // 【補足】stream-json 形式でも、重複したツール呼び出し ID は最初の 1 件だけ実行することを確認する。
  it('should execute only the first duplicate tool call id in stream-json format', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();
    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      writes.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      );
      return true;
    });

    const duplicateToolCall: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'dup_id_0001',
        name: 'read_file',
        args: { file_path: 'a.ts' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-dup',
      },
    };
    const replayedToolCall: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: 'dup_id_0001',
        name: 'read_file',
        args: { file_path: 'b.ts' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-dup',
      },
    };

    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [
        {
          functionResponse: {
            id: 'dup_id_0001',
            name: 'read_file',
            response: { output: 'first' },
          },
        },
      ],
    });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([duplicateToolCall, replayedToolCall]),
      )
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'done' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 1 },
            },
          },
        ]),
      );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Duplicate tool',
      'prompt-id-dup',
    );

    expect(mockCoreExecuteToolCall).toHaveBeenCalledOnce();
    expect(mockCoreExecuteToolCall).toHaveBeenCalledWith(
      mockConfig,
      expect.objectContaining({
        callId: 'dup_id_0001',
        args: { file_path: 'a.ts' },
      }),
      expect.any(AbortSignal),
      expect.any(Object),
    );

    const toolResultParts = mockLlmClient.sendMessageStream.mock.calls[1][0];
    expect(toolResultParts).toHaveLength(2);
    expect(toolResultParts[0].functionResponse?.response?.['output']).toBe(
      'first',
    );
    expect(toolResultParts[1].functionResponse?.id).toBe('dup_id_0001');
    expect(toolResultParts[1].functionResponse?.response?.['error']).toContain(
      'Duplicate provider tool call id "dup_id_0001"',
    );

    const envelopes = writes
      .join('')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
    const toolResultMessages = envelopes.filter(
      (env) =>
        env.type === 'user' &&
        Array.isArray(env.message?.content) &&
        env.message.content.some(
          (block: unknown) =>
            typeof block === 'object' &&
            block !== null &&
            'type' in block &&
            block.type === 'tool_result',
        ),
    );
    expect(toolResultMessages).toHaveLength(2);
  });

  // 【補足】呼び出し ID が空文字のツール呼び出しは、重複扱いせずすべて実行することを確認する。
  it('should execute every tool call with an empty call id in stream-json format', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const firstToolCall: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: '',
        name: 'read_file',
        args: { file_path: 'a.ts' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-empty',
      },
    };
    const secondToolCall: ServerLlmStreamEvent = {
      type: LlmEventType.ToolCallRequest,
      value: {
        callId: '',
        name: 'read_file',
        args: { file_path: 'b.ts' },
        isClientInitiated: false,
        prompt_id: 'prompt-id-empty',
      },
    };

    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [
        {
          functionResponse: {
            id: '',
            name: 'read_file',
            response: { output: 'ok' },
          },
        },
      ],
    });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([firstToolCall, secondToolCall]),
      )
      .mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'done' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 1 },
            },
          },
        ]),
      );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'Empty id tools',
      'prompt-id-empty',
    );

    expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(2);
    expect(mockCoreExecuteToolCall).toHaveBeenNthCalledWith(
      1,
      mockConfig,
      expect.objectContaining({
        callId: '',
        args: { file_path: 'a.ts' },
      }),
      expect.any(AbortSignal),
      expect.any(Object),
    );
    expect(mockCoreExecuteToolCall).toHaveBeenNthCalledWith(
      2,
      mockConfig,
      expect.objectContaining({
        callId: '',
        args: { file_path: 'b.ts' },
      }),
      expect.any(AbortSignal),
      expect.any(Object),
    );
  });

  // 【補足】stream-json 入力モードで、テキストブロックを含む userMessage を扱えることを確認する。
  it('should handle userMessage with text content blocks in stream-json input mode', async () => {
    (mockConfig.getOutputFormat as Mock).mockReturnValue('stream-json');
    (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
    setupMetricsMock();

    const writes: string[] = [];
    processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
      if (typeof chunk === 'string') {
        writes.push(chunk);
      } else {
        writes.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    });

    const events: ServerLlmStreamEvent[] = [
      { type: LlmEventType.Content, value: 'Response' },
      {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: { totalTokenCount: 3 } },
      },
    ];
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents(events),
    );

    // UserMessage with string content
    // 日本語: content が文字列の UserMessage
    const userMessageString: CLIUserMessage = {
      type: 'user',
      uuid: 'test-uuid-1',
      session_id: 'test-session',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: 'Simple string content',
      },
    };

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'ignored',
      'prompt-string-content',
      {
        userMessage: userMessageString,
      },
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: 'Simple string content' }],
      expect.any(AbortSignal),
      'prompt-string-content',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'Simple string content',
      },
    );

    // UserMessage with array of text blocks
    // 日本語: content がテキストブロックの配列の UserMessage
    mockLlmClient.sendMessageStream.mockClear();
    const userMessageBlocks: CLIUserMessage = {
      type: 'user',
      uuid: 'test-uuid-2',
      session_id: 'test-session',
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'First part' },
          { type: 'text', text: 'Second part' },
        ],
      },
    };

    await runNonInteractive(
      mockConfig,
      mockSettings,
      'ignored',
      'prompt-blocks-content',
      {
        userMessage: userMessageBlocks,
      },
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledWith(
      [{ text: 'First part' }, { text: 'Second part' }],
      expect.any(AbortSignal),
      'prompt-blocks-content',
      {
        type: SendMessageType.UserQuery,
        workflowModeEligible: true,
        modelOverride: undefined,
        submittedPrompt: 'First part Second part',
      },
    );
  });

  it('installs a skipDurableFire predicate that classifies loop.md sentinels in headless mode', async () => {
    // Locks the wiring at the scheduler-enable site: runNonInteractive must
    // hand the scheduler a predicate that skips durable loop.md sentinels
    // (which a headless run can't expand), while still letting non-sentinel
    // durable jobs fire. Both halves are covered alone — detectLoopSentinel via
    // skipHeadlessLoopSentinel above, the filter via cronScheduler tests — but
    // nothing pins that runNonInteractive actually connects them. A refactor
    // dropping or rewriting this call would otherwise silently fire raw
    // `<<loop.md>>` sentinels at the model (or skip real durable jobs), uncaught.
    //
    // 日本語
    // スケジューラを有効化する箇所の配線を固定するテスト。runNonInteractive はスケジューラに、永続（durable）の
    // loop.md 番兵（headless 実行では展開できない）をスキップし、番兵以外の永続ジョブは発火させる判定関数を渡さなければならない。
    // 両半分は単体では検証済み（detectLoopSentinel は上の skipHeadlessLoopSentinel 経由、フィルターは cronScheduler のテスト）だが、
    // runNonInteractive が実際にそれらを接続していることは誰も固定していない。この呼び出しを消したり書き換えたりする
    // リファクタリングがあると、生の `<<loop.md>>` 番兵がモデルに送られる（または本物の永続ジョブがスキップされる）のに、検出されない。
    setupMetricsMock();
    // Real scheduler with no projectRoot: enableDurable() short-circuits (no
    // filesystem/lock work) and, with no jobs, the headless cron hold-open
    // resolves immediately, so runNonInteractive returns without hanging.
    // 日本語: projectRoot なしの本物のスケジューラ: enableDurable() はすぐ戻り（ファイルシステムやロックの処理なし）、
    // ジョブもないので headless の cron 待機は即座に解決し、runNonInteractive はハングせずに戻る。
    const scheduler = new CronScheduler();
    const skipSpy = vi.spyOn(scheduler, 'setSkipDurableFire');
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'ok' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ]),
    );

    await runNonInteractive(mockConfig, mockSettings, 'test', 'p-cron-wiring');

    expect(skipSpy).toHaveBeenCalledOnce();
    const predicate = skipSpy.mock.calls[0][0];
    expect(predicate({ prompt: LOOP_SENTINEL_CRON } as CronJob)).toBe(true);
    expect(predicate({ prompt: LOOP_SENTINEL_DYNAMIC } as CronJob)).toBe(true);
    expect(predicate({ prompt: AUTONOMOUS_SENTINEL_CRON } as CronJob)).toBe(
      true,
    );
    expect(predicate({ prompt: AUTONOMOUS_SENTINEL_DYNAMIC } as CronJob)).toBe(
      true,
    );
    expect(predicate({ prompt: 'regular cron job' } as CronJob)).toBe(false);
  });

  // 【補足】ゲート（実行可否を判定する関門）付きセッションジョブの最後の発火が静かに確定したら、実行が終了することを確認する。
  it('exits once the final fire of a gated session job settles quietly', async () => {
    // An expiring recurring job (like a one-shot) leaves the scheduler before
    // its gate runs; a quiet gate then reaches no consumer, so the hold-open
    // must be re-checked from the gate's settlement or the run pins forever.
    // 日本語: 期限切れになる繰り返しジョブは（一回限りジョブと同様に）ゲートが動く前にスケジューラから外れる。
    // 静かなゲートはどの消費者にも届かないので、ゲートの確定時点から待機状態を再確認しないと、実行が永遠に止まる。
    setupMetricsMock();
    let settleGate:
      | ((result: { kind: 'quiet'; durationMs: number }) => void)
      | undefined;
    const scheduler = new CronScheduler(null, 60_000, {
      runGate: () =>
        new Promise((resolve) => {
          settleGate = resolve;
        }),
    });
    const job = scheduler.create('* * * * *', 'gated', true, 'true');
    job.gateApproved = true;
    // Park the job past the wall clock so the scheduler's own 1 s tick never
    // fires it; the test ticks it explicitly, past its expiry.
    // 日本語: ジョブを現在時刻より先に置き、スケジューラ自身の 1 秒ごとのティックで発火しないようにする。
    // テストが期限を過ぎた時点で明示的にティックさせる。
    job.lastFiredAt = Date.now() + 10 * 60_000;
    const startSpy = vi.spyOn(scheduler, 'start');
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    mockLlmClient.sendMessageStream.mockReturnValue(
      createStreamFromEvents([
        { type: LlmEventType.Content, value: 'ok' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ]),
    );

    let finished = false;
    const run = runNonInteractive(
      mockConfig,
      mockSettings,
      'test',
      'p-cron-gate-final',
    ).then(() => {
      finished = true;
    });
    await vi.waitFor(() => expect(startSpy).toHaveBeenCalled());
    expect(scheduler.sessionSize).toBe(1);

    const slot = job.lastFiredAt + 120_000;
    scheduler.tick(new Date(slot - (slot % 60_000) + 59_000));
    await vi.waitFor(() => expect(settleGate).toBeDefined());
    // Final fire: gone from the map, still counted while its gate runs.
    // 日本語: 最後の発火: マップからは消えているが、ゲートが動いている間はまだカウントされる。
    expect(scheduler.list()).toHaveLength(0);
    expect(scheduler.sessionSize).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finished).toBe(false);

    settleGate!({ kind: 'quiet', durationMs: 1 });
    await run;
    expect(scheduler.sessionSize).toBe(0);
    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(1);
  });

  // 【補足】永続ジョブの遅延分の追いつき実行（catch-up）は、そのゲートが配信するまで実行を開いたままにすることを確認する。
  it('holds open for a durable gated catch-up until its gate delivers', async () => {
    // Durable jobs never pin the headless run, but start() flushes an
    // overdue catch-up whose stamp lands before its gate decides: stopping
    // the scheduler there would abort the gate and lose the slot for good.
    // 日本語: 永続ジョブは本来 headless 実行を引き止めないが、start() は期限切れの追いつき実行を flush し、
    // その刻印はゲートが判定する前に記録される。そこでスケジューラを止めるとゲートが中断され、その枠が永久に失われる。
    setupMetricsMock();
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'headless-gated-catch-up-'),
    );
    Storage.setRuntimeBaseDir(tmpDir);
    const createdAt = Date.now() - 3 * 60 * 60_000;
    await updateCronTasks(tmpDir, () => [
      withTaskGate(
        {
          id: 'cu1',
          cron: '0 * * * *',
          prompt: 'overdue',
          recurring: true,
          createdAt,
          lastFiredAt: createdAt,
        },
        './probe.sh',
      ),
    ]);
    let settleGate:
      | ((result: {
          kind: 'output';
          stdout: string;
          truncated: boolean;
          durationMs: number;
        }) => void)
      | undefined;
    const scheduler = new CronScheduler(tmpDir, undefined, {
      runGate: () =>
        new Promise((resolve) => {
          settleGate = resolve;
        }),
    });
    try {
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
      mockLlmClient.sendMessageStream.mockImplementation(() =>
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'ok' },
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
          },
        ]),
      );

      let finished = false;
      const run = runNonInteractive(
        mockConfig,
        mockSettings,
        'test',
        'p-cron-gate-catch-up',
      ).then(() => {
        finished = true;
      });
      await vi.waitFor(() => expect(settleGate).toBeDefined());
      expect(scheduler.sessionSize).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(finished).toBe(false);

      settleGate!({
        kind: 'output',
        stdout: 'event: comment\n',
        truncated: false,
        durationMs: 1,
      });
      await run;
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(
        JSON.stringify(mockLlmClient.sendMessageStream.mock.calls[1]![0]),
      ).toContain('<gate-output>\\nevent: comment\\n</gate-output>');
      await (scheduler as unknown as { pendingPersist: Promise<unknown> })
        .pendingPersist;
      const [task] = await readCronTasks(tmpDir);
      expect(task?.runs).toEqual([
        expect.objectContaining({ kind: 'catch-up', gate: 'delivered' }),
      ]);
    } finally {
      scheduler.destroy();
      await (scheduler as unknown as { pendingRelease: Promise<unknown> })
        .pendingRelease;
      Storage.setRuntimeBaseDir(null);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it.each<[string, (scheduler: CronScheduler, root: string) => Promise<void>]>([
    [
      'deleted',
      async (scheduler) => {
        await scheduler.delete('cu1');
      },
    ],
    [
      'disabled on disk',
      async (scheduler, root) => {
        await updateCronTasks(root, (tasks) =>
          tasks.map((t) => ({ ...t, enabled: false })),
        );
        // The reload the tasks-file watcher runs after its debounce.
        // 日本語: タスクファイルの監視（watcher）がデバウンス後に行う再読み込み。
        await (
          scheduler as unknown as {
            loadFileTasks(handleMissed: boolean): Promise<void>;
          }
        ).loadFileTasks(false);
      },
    ],
  ])(
    'exits when the durable catch-up it holds open for is %s mid-gate',
    async (_what, cancel) => {
      // The hold-open waits on the running gate; cancelling it leaves nothing
      // to wait for, and its settlement delivers nothing, so the run must
      // re-check from there instead of pinning with an idle scheduler.
      // 日本語: 待機は実行中のゲートを待っている。それをキャンセルすると待つものがなくなり、その確定も何も配信しないので、
      // 実行はアイドルなスケジューラで止まり続けるのではなく、そこから再確認しなければならない。
      setupMetricsMock();
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'headless-gated-cancel-'),
      );
      Storage.setRuntimeBaseDir(tmpDir);
      const createdAt = Date.now() - 3 * 60 * 60_000;
      await updateCronTasks(tmpDir, () => [
        withTaskGate(
          {
            id: 'cu1',
            cron: '0 * * * *',
            prompt: 'overdue',
            recurring: true,
            createdAt,
            lastFiredAt: createdAt,
          },
          './probe.sh',
        ),
      ]);
      let gateSignal: AbortSignal | undefined;
      // Like the real runner: a cancelled command settles as failed.
      // 日本語: 本物のランナーと同様、キャンセルされたコマンドは失敗として確定する。
      const scheduler = new CronScheduler(tmpDir, undefined, {
        runGate: (_gate, { signal }) =>
          new Promise((resolve) => {
            gateSignal = signal;
            signal.addEventListener('abort', () =>
              resolve({
                kind: 'failed',
                detail: 'was cancelled',
                stderr: '',
                durationMs: 1,
              }),
            );
          }),
      });
      try {
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockLlmClient.sendMessageStream.mockImplementation(() =>
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'ok' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 1 },
              },
            },
          ]),
        );

        let finished = false;
        const run = runNonInteractive(
          mockConfig,
          mockSettings,
          'test',
          'p-cron-gate-cancel',
        ).then(() => {
          finished = true;
        });
        await vi.waitFor(() => expect(gateSignal).toBeDefined());
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(finished).toBe(false);

        await cancel(scheduler, tmpDir);
        expect(gateSignal!.aborted).toBe(true);
        await vi.waitFor(() => expect(finished).toBe(true), { timeout: 1000 });
        await run;
        expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(1);
      } finally {
        scheduler.destroy();
        await (scheduler as unknown as { pendingRelease: Promise<unknown> })
          .pendingRelease;
        Storage.setRuntimeBaseDir(null);
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】--json-schema（構造化出力）モードのテスト群。このモードではモデルに structured_output という合成ツールを
  // 【補足】呼ばせ、その引数（スキーマ検証済み）を最終結果として返す。検証成功で即終了し、同じターンの他ツールは実行しない、
  // 【補足】検証失敗ならモデルに再試行させる、などの「終端契約」を検証する。
  describe('--json-schema structured output', () => {
    // Helper: walk an emitted event and extract the first tool_use_id when
    // it represents a tool_result block. Returns undefined for any other
    // event shape.
    // 日本語: ヘルパー: 出力されたイベントを調べ、tool_result ブロックであれば最初の tool_use_id を取り出す。
    // それ以外の形のイベントでは undefined を返す。
    const extractToolResultId = (event: unknown): string | undefined => {
      if (typeof event !== 'object' || event === null) return undefined;
      const e = event as {
        type?: unknown;
        message?: { content?: unknown };
      };
      if (e.type !== 'user') return undefined;
      const content = e.message?.content;
      if (!Array.isArray(content) || content.length === 0) return undefined;
      const block = content[0] as { type?: unknown; tool_use_id?: unknown };
      if (block?.type !== 'tool_result') return undefined;
      return typeof block.tool_use_id === 'string'
        ? block.tool_use_id
        : undefined;
    };

    // 【補足】structured_output が成功したら、同じターンの残りのツール呼び出しは実行しないことを確認する。
    it('stops executing remaining tool calls from the same turn once structured_output succeeds', async () => {
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();

      // Spy on the registry returned by getBackgroundTaskRegistry so we can
      // assert abortAll() is called as part of the deterministic shutdown
      // contract for structured-output mode.
      // 日本語: getBackgroundTaskRegistry が返すレジストリを監視（spy）し、構造化出力モードの確定的な終了処理の一部として
      // abortAll() が呼ばれることを確認できるようにする。
      const abortAllSpy = vi.fn();
      (mockConfig.getBackgroundTaskRegistry as Mock).mockReturnValue({
        setNotificationCallback: vi.fn(),
        setRegisterCallback: vi.fn(),
        getAll: vi.fn().mockReturnValue([]),
        hasUnfinalizedTasks: vi.fn().mockReturnValue(false),
        abortAll: abortAllSpy,
      });

      const writes: string[] = [];
      processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
        writes.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8'),
        );
        return true;
      });

      // Same turn: the model emits structured_output FIRST, then a second
      // (hypothetical side-effecting) tool. The break must prevent the
      // second tool from running.
      // 日本語: 同じターンで、モデルは最初に structured_output、次に（副作用があると仮定した）2 つ目のツールを出す。
      // ループの break で 2 つ目のツールの実行を防がなければならない。
      const structuredArgs = { summary: 'done' };
      const structuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured',
          name: 'structured_output',
          args: structuredArgs,
          isClientInitiated: false,
          prompt_id: 'prompt-id-structured',
        },
      };
      const trailingCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-trailing',
          name: 'side_effect_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-id-structured',
        },
      };

      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'ok' }],
      });

      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([structuredCall, trailingCall]),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-id-structured',
      );

      // Only structured_output should have been executed. The trailing tool
      // should have been skipped because structured output ended the session.
      // 日本語: 実行されたのは structured_output だけのはず。構造化出力でセッションが終わったので、後続のツールはスキップされているはず。
      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
      const firstCallArg = mockCoreExecuteToolCall.mock.calls[0][1] as {
        name: string;
      };
      expect(firstCallArg.name).toBe('structured_output');

      // And we should not have sent a second follow-up turn.
      // 日本語: さらに、2 回目の後続ターンも送っていないはず。
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(1);

      // abortAll() must be called so any in-flight background agents are
      // torn down before we emit the terminal result.
      // 日本語: 終端の result を出力する前に実行中のバックグラウンドエージェントを停止するため、abortAll() が呼ばれなければならない。
      expect(abortAllSpy).toHaveBeenCalledTimes(1);
      expect(endInteractionSpanSpy).toHaveBeenCalledWith('ok', {
        promptId: 'prompt-id-structured',
      });
      expect(addAgentOutputMessageAttributesSpy).toHaveBeenCalledWith(
        mockConfig,
        interactionSpan,
        JSON.stringify(structuredArgs),
        'tool_call',
      );
      expect(
        addAgentOutputMessageAttributesSpy.mock.invocationCallOrder[0],
      ).toBeLessThan(endInteractionSpanSpy.mock.invocationCallOrder[0]!);

      const events = writes
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line))
        .flat();

      // The emitted result must carry the submitted args under `result` as
      // the JSON-stringified payload (the headless JSON formatter encodes
      // the structured submission so SDK consumers always see a string here,
      // matching how text-mode `result` is also a string).
      //
      // 日本語
      // 出力される result は、送信された引数を JSON 文字列化したものを `result` に持たなければならない
      // （headless の JSON フォーマッターは構造化された送信内容をエンコードするので、SDK 利用者はここで常に文字列を受け取る。
      // テキストモードの `result` も文字列であることと揃えている）。
      const result = events.find(
        (m: unknown) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string }).type === 'result',
      );
      expect(result).toBeDefined();
      expect(result.is_error).toBe(false);
      expect(typeof result.result).toBe('string');
      expect(JSON.parse(result.result)).toEqual(structuredArgs);
      // The raw object is also exposed under `structured_result` for SDK
      // consumers that don't want to re-parse the stringified payload.
      // 日本語: 文字列化されたものを再パースしたくない SDK 利用者向けに、元のオブジェクトも `structured_result` で公開される。
      expect(result.structured_result).toEqual(structuredArgs);

      // The suppressed trailing tool_use must have a synthesised
      // tool_result so the event log pairs every tool_use with a
      // tool_result, even on the success path.
      // 日本語: 抑止された後続の tool_use には合成した tool_result が必要。成功経路でも、イベントログで
      // すべての tool_use が tool_result と対になるようにするため。
      const trailingToolResult = events.find(
        (m: unknown) => extractToolResultId(m) === 'tool-trailing',
      );
      expect(trailingToolResult).toBeDefined();
    });

    // 【補足】同じターンで structured_output より前にある副作用ツールもスキップすることを確認する。
    it('skips side-effecting tool calls that precede structured_output in the same turn', async () => {
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();

      const abortAllSpy = vi.fn();
      (mockConfig.getBackgroundTaskRegistry as Mock).mockReturnValue({
        setNotificationCallback: vi.fn(),
        setRegisterCallback: vi.fn(),
        getAll: vi.fn().mockReturnValue([]),
        hasUnfinalizedTasks: vi.fn().mockReturnValue(false),
        abortAll: abortAllSpy,
      });

      const writes: string[] = [];
      processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
        writes.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8'),
        );
        return true;
      });

      // Same turn, reverse order: a side-effecting tool comes BEFORE
      // structured_output. The pre-scan must drop the leading call so the
      // side effect never runs — accepting the structured result while
      // having already executed write_file would violate the "structured
      // output is the terminal contract" guarantee.
      //
      // 日本語
      // 同じターンで逆順: 副作用のあるツールが structured_output より「前」に来る。事前走査（pre-scan）で先頭の呼び出しを
      // 落とし、副作用が実行されないようにしなければならない。write_file を実行済みのまま構造化結果を受け入れると、
      // 「構造化出力が終端の契約である」という保証に反する。
      const structuredArgs = { summary: 'done' };
      const leadingCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured',
          name: 'side_effect_tool',
          args: { path: '/tmp/should-not-write' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-leading',
        },
      };
      const structuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured',
          name: 'structured_output',
          args: structuredArgs,
          isClientInitiated: false,
          prompt_id: 'prompt-id-leading',
        },
      };

      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'ok' }],
      });

      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([leadingCall, structuredCall]),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-id-leading',
      );

      // Only the structured_output call should have been executed; the
      // leading side-effect tool must have been suppressed by the pre-scan.
      // 日本語: 実行されたのは structured_output だけのはず。先頭の副作用ツールは事前走査で抑止されているはず。
      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
      const onlyCallArg = mockCoreExecuteToolCall.mock.calls[0][1] as {
        name: string;
      };
      expect(onlyCallArg.name).toBe('structured_output');
      // No follow-up turn should have been issued.
      // 日本語: 後続ターンは発行されていないはず。
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(1);
      expect(abortAllSpy).toHaveBeenCalledTimes(1);

      const events = writes
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line))
        .flat();
      const result = events.find(
        (m: unknown) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string }).type === 'result',
      );
      expect(result).toBeDefined();
      expect(result.is_error).toBe(false);
      expect(result.structured_result).toEqual(structuredArgs);

      // The suppressed leading tool_use must have a synthesised
      // tool_result event so the event log pairs every tool_use with a
      // tool_result on the success path.
      // 日本語: 抑止された先頭の tool_use にも合成した tool_result イベントが必要。成功経路でもイベントログで
      // すべての tool_use が tool_result と対になるようにするため。
      const leadingToolResult = events.find((m: unknown) => {
        if (extractToolResultId(m) !== 'tool-structured') {
          return false;
        }
        const content = (
          m as {
            message?: { content?: Array<{ content?: string }> };
          }
        )?.message?.content?.[0]?.content;
        return typeof content === 'string' && content.includes('Skipped:');
      });
      expect(leadingToolResult).toBeDefined();
      // On the success path, the synthesised "Skipped" message must NOT
      // include the trailing "Re-issue this call in a separate turn"
      // advice — the session terminates immediately so neither the model
      // nor any SDK consumer can act on it. Keeps the success-path event
      // stream clean and avoids contradictory guidance ("re-issue" + the
      // run already exited).
      //
      // 日本語
      // 成功経路では、合成された "Skipped" メッセージに末尾の "Re-issue this call in a separate turn"（別ターンで再発行せよ）
      // という助言を含めてはならない。セッションは即座に終わるので、モデルも SDK 利用者もそれに従えない。
      // 成功経路のイベントストリームをきれいに保ち、矛盾する指示（「再発行せよ」+ 実行は既に終了）を避ける。
      const leadingContent = (
        leadingToolResult as {
          message?: { content?: Array<{ content?: string }> };
        }
      )?.message?.content?.[0]?.content;
      expect(leadingContent).toMatch(/Skipped:/);
      expect(leadingContent).not.toMatch(/Re-issue this call/);
    });

    // 【補足】同じターン内に複数の structured_output がある場合、成功するまで順に試すことを確認する。
    it('tries multiple structured_output calls in the same turn until one succeeds', async () => {
      // Same-turn batch: [structured_output(bad), structured_output(good)].
      // The first fails validation; the second has valid args and should
      // be tried in-order, ending the session without an extra turn —
      // rather than the older behaviour of only attempting the first
      // structured_output and forcing a retry.
      //
      // 日本語
      // 同一ターンのバッチ: [structured_output(不正), structured_output(正常)]。1 つ目は検証に失敗し、2 つ目は正しい引数なので
      // 順番どおりに試され、追加のターンなしでセッションが終わるべき。以前は最初の structured_output だけを試して
      // 再試行を強いていた。
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();

      const abortAllSpy = vi.fn();
      (mockConfig.getBackgroundTaskRegistry as Mock).mockReturnValue({
        setNotificationCallback: vi.fn(),
        setRegisterCallback: vi.fn(),
        getAll: vi.fn().mockReturnValue([]),
        hasUnfinalizedTasks: vi.fn().mockReturnValue(false),
        abortAll: abortAllSpy,
      });

      const writes: string[] = [];
      processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
        writes.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8'),
        );
        return true;
      });

      const goodArgs = { summary: 'ok' };
      const badStructured: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured-bad',
          name: 'structured_output',
          args: { wrong: 'shape' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-multi-struct',
        },
      };
      const goodStructured: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured-good',
          name: 'structured_output',
          args: goodArgs,
          isClientInitiated: false,
          prompt_id: 'prompt-id-multi-struct',
        },
      };

      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([badStructured, goodStructured]),
      );

      // First structured_output returns a tool-execution error (bad args);
      // second one returns clean responseParts so the session can capture.
      // 日本語: 1 つ目の structured_output はツール実行エラー（不正な引数）を返し、2 つ目は正常な responseParts を返すので
      // セッションが結果を取り込める。
      mockCoreExecuteToolCall
        .mockResolvedValueOnce({
          error: new Error('args invalid'),
          errorType: 'TOOL_INVALID_ARGUMENTS',
          responseParts: [
            {
              functionResponse: {
                id: 'tool-structured-bad',
                name: 'structured_output',
                response: { error: 'args invalid' },
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          responseParts: [{ text: 'ok' }],
        });

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-id-multi-struct',
      );

      // Both structured_output calls must have been attempted in original
      // order; the loop stops at the first success so no third execution.
      // 日本語: 両方の structured_output が元の順番で試されているはず。ループは最初の成功で止まるので 3 回目の実行はない。
      const executedNames = mockCoreExecuteToolCall.mock.calls.map(
        (call) => (call[1] as { name: string; callId: string }).name,
      );
      const executedIds = mockCoreExecuteToolCall.mock.calls.map(
        (call) => (call[1] as { name: string; callId: string }).callId,
      );
      expect(executedNames).toEqual(['structured_output', 'structured_output']);
      expect(executedIds).toEqual([
        'tool-structured-bad',
        'tool-structured-good',
      ]);

      // No retry turn was needed.
      // 日本語: 再試行のターンは不要だった。
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(1);
      expect(abortAllSpy).toHaveBeenCalledTimes(1);

      // Result must reflect the second (successful) structured_output's
      // submitted args, not a retry payload.
      // 日本語: 結果は再試行の内容ではなく、2 つ目（成功した）structured_output の送信引数を反映しているはず。
      const events = writes
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line))
        .flat();
      const result = events.find(
        (m: unknown) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string }).type === 'result',
      );
      expect(result).toBeDefined();
      expect(result.is_error).toBe(false);
      expect(result.structured_result).toEqual(goodArgs);
    });

    // 【補足】structured_output の引数が検証に失敗した場合、セッションを続けてモデルに再試行させることを確認する。
    it('keeps the session running when structured_output args fail validation so the model can retry', async () => {
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();

      // First turn: model calls structured_output with invalid args (the
      // tool returns a tool-execution error). The session must NOT terminate
      // — `!toolResponse.error` keeps `structuredSubmission` undefined and
      // we feed the validation failure back so the model can retry.
      //
      // 日本語
      // 1 ターン目: モデルが不正な引数で structured_output を呼ぶ（ツールはツール実行エラーを返す）。セッションは終了してはならない。
      // `!toolResponse.error` の条件で `structuredSubmission` は undefined のままとなり、検証失敗をモデルに返して再試行させる。
      const invalidStructured: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured-invalid',
          name: 'structured_output',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-id-retry',
        },
      };
      // Second turn: model retries with valid args.
      // 日本語: 2 ターン目: モデルが正しい引数で再試行する。
      const validStructured: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured-valid',
          name: 'structured_output',
          args: { summary: 'second try' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-retry',
        },
      };

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(createStreamFromEvents([invalidStructured]))
        .mockReturnValueOnce(createStreamFromEvents([validStructured]));

      mockCoreExecuteToolCall
        .mockResolvedValueOnce({
          error: new Error('args failed schema validation'),
          errorType: 'TOOL_INVALID_ARGUMENTS',
          resultDisplay: 'missing required field: summary',
          responseParts: [
            { text: 'Tool error: args failed schema validation' },
          ],
        })
        .mockResolvedValueOnce({
          responseParts: [{ text: 'ok' }],
        });

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-id-retry',
      );

      // Both attempts must have been executed (no early termination on the
      // first call's error).
      // 日本語: 両方の試行が実行されているはず（1 回目のエラーで早期終了していない）。
      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(2);
      const firstName = (
        mockCoreExecuteToolCall.mock.calls[0][1] as { name: string }
      ).name;
      const secondName = (
        mockCoreExecuteToolCall.mock.calls[1][1] as { name: string }
      ).name;
      expect(firstName).toBe('structured_output');
      expect(secondName).toBe('structured_output');

      // A second sendMessageStream call confirms the retry turn was issued
      // — the failed first attempt did not short-circuit the run.
      // 日本語: 2 回目の sendMessageStream 呼び出しは、再試行ターンが発行されたことを示す（失敗した 1 回目で実行が打ち切られていない）。
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    });

    // Intended difference: the shared loop keys structured_output by its call
    // id like any other call, so a resubmission under a reused id is a replay.
    // 日本語: 意図的な違い: 共有ループは structured_output も他の呼び出しと同じく呼び出し ID で識別するので、
    // 再利用された ID での再送信はリプレイ（重複）として扱われる。
    it.each(bothLoops)(
      'handles a structured_output resubmitted under a reused call id ($loop)',
      async ({ shared }) => {
        if (shared) useSharedLoopWithModToolHooks();
        (mockConfig.getJsonSchema as Mock).mockReturnValue({
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
        });
        (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
        setupMetricsMock();

        const reusedStructured: ServerLlmStreamEvent = {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'tool-structured-reused',
            name: 'structured_output',
            args: {},
            isClientInitiated: false,
            prompt_id: 'prompt-id-reused',
          },
        };
        const validStructured: ServerLlmStreamEvent = {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'tool-structured-valid',
            name: 'structured_output',
            args: { summary: 'fourth try' },
            isClientInitiated: false,
            prompt_id: 'prompt-id-reused',
          },
        };

        mockLlmClient.sendMessageStream
          .mockReturnValueOnce(createStreamFromEvents([reusedStructured]))
          .mockReturnValueOnce(createStreamFromEvents([reusedStructured]))
          .mockReturnValueOnce(createStreamFromEvents([reusedStructured]))
          .mockReturnValueOnce(createStreamFromEvents([validStructured]));

        const invalid = {
          error: new Error('args failed schema validation'),
          errorType: 'TOOL_INVALID_ARGUMENTS',
          responseParts: [
            { text: 'Tool error: args failed schema validation' },
          ],
        };
        mockCoreExecuteToolCall
          .mockResolvedValueOnce(invalid)
          .mockResolvedValueOnce(invalid)
          .mockResolvedValueOnce(invalid)
          .mockResolvedValueOnce({ responseParts: [{ text: 'ok' }] });

        const exitCode = await runNonInteractive(
          mockConfig,
          mockSettings,
          'Emit structured output',
          'prompt-id-reused',
        );

        if (shared) {
          // Round 2 is answered as a duplicate; round 3 repeats it and ends
          // the run as a provider duplicate loop.
          // 日本語: ラウンド 2 は重複として応答され、ラウンド 3 がそれを繰り返すと、プロバイダー重複ループとして実行が終わる。
          expect(exitCode).toBe(1);
          expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
          expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
          const duplicateParts = mockLlmClient.sendMessageStream.mock
            .calls[2][0] as Part[];
          expect(
            duplicateParts[0].functionResponse?.response?.['error'],
          ).toContain(
            'Duplicate provider tool call id "tool-structured-reused"',
          );
        } else {
          // Today every resubmission runs again until a valid one lands.
          // 日本語: 現状では、有効なものが来るまで再送信のたびに毎回実行し直す。
          expect(exitCode).toBe(0);
          expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(4);
          expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(4);
        }
      },
    );

    // 【補足】モデルが structured_output を呼ばずにプレーンテキストを返したら、非ゼロ終了のエラーにすることを確認する。
    it('errors with non-zero exit when model emits plain text instead of structured_output', async () => {
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();

      const writes: string[] = [];
      processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
        writes.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8'),
        );
        return true;
      });

      const plainTextTurn: ServerLlmStreamEvent[] = [
        { type: LlmEventType.Content, value: 'Here is my answer as text.' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 5 } },
        },
      ];
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents(plainTextTurn),
      );

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Should call structured_output',
        'prompt-id-plaintext',
      );
      expect(exitCode).toBe(1);

      const result = writes
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line))
        .flat()
        .find(
          (m: unknown) =>
            typeof m === 'object' &&
            m !== null &&
            (m as { type?: string }).type === 'result',
        );
      expect(result?.is_error).toBe(true);
      expect(result?.error?.message).toMatch(/structured_output/);
      expect(endInteractionSpanSpy).toHaveBeenCalledWith('error', {
        promptId: 'prompt-id-plaintext',
        errorMessage: 'model did not produce structured output',
        errorType: 'structured_output_missing',
      });
    });

    // 【補足】構造化出力のプレビューには、採用された試行だけを報告することを確認する。
    it('reports only the accepted attempt in the structured-output preview', async () => {
      (mockConfig.getJsonSchema as Mock).mockReturnValue({ type: 'object' });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([
          { type: LlmEventType.Content, value: 'abandoned prose' },
          { type: LlmEventType.Retry },
          { type: LlmEventType.Content, value: 'accepted prose' },
          {
            type: LlmEventType.Finished,
            value: {
              reason: undefined,
              usageMetadata: { totalTokenCount: 1 },
            },
          },
        ]),
      );

      await expect(
        runNonInteractive(
          mockConfig,
          mockSettings,
          'Should call structured_output',
          'prompt-id-preview-retry',
        ),
      ).resolves.toBe(1);

      const messages = JSON.parse(
        processStdoutSpy.mock.calls.map((call) => String(call[0])).join(''),
      );
      const result = messages.find(
        (message: { type?: string }) => message.type === 'result',
      );
      expect(result.error.message).toContain('accepted prose');
      expect(result.error.message).not.toContain('abandoned prose');
    });

    // 【補足】structured_output が検証に失敗した場合でも、抑止した兄弟の呼び出しには tool_result を合成することを確認する。
    it('synthesises tool_result for suppressed sibling calls when structured_output fails validation', async () => {
      // Same-turn batch: [side_effect_tool, structured_output(bad)]. The
      // pre-scan suppresses the side_effect_tool; structured_output then
      // fails validation. The retry turn must still pair both tool_use
      // blocks from the prior assistant message with tool_result blocks,
      // or providers like Anthropic reject the request. We synthesise a
      // "skipped" functionResponse for every suppressed call.
      //
      // 日本語
      // 同一ターンのバッチ: [side_effect_tool, structured_output(不正)]。事前走査で side_effect_tool が抑止され、
      // その後 structured_output が検証に失敗する。再試行ターンでも、直前の assistant メッセージの tool_use ブロック 2 つを
      // tool_result ブロックと対にしなければならない。さもないと Anthropic などのプロバイダーがリクエストを拒否する。
      // そのため抑止したすべての呼び出しに "skipped" の functionResponse を合成する。
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();

      const leadingCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-leading',
          name: 'side_effect_tool',
          args: { path: '/tmp/should-not-write' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-suppress-pair',
        },
      };
      const badStructuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured-bad',
          name: 'structured_output',
          args: { wrong: 'shape' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-suppress-pair',
        },
      };
      const goodStructuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured-good',
          name: 'structured_output',
          args: { summary: 'retry ok' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-suppress-pair',
        },
      };

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([leadingCall, badStructuredCall]),
        )
        .mockReturnValueOnce(createStreamFromEvents([goodStructuredCall]));

      // First call (the bad structured_output) returns an error response;
      // second call (the retry's good structured_output) succeeds.
      // 日本語: 1 回目の呼び出し（不正な structured_output）はエラー応答を返し、2 回目（再試行の正常な structured_output）は成功する。
      mockCoreExecuteToolCall
        .mockResolvedValueOnce({
          error: new Error('args invalid'),
          errorType: 'TOOL_INVALID_ARGUMENTS',
          responseParts: [
            {
              functionResponse: {
                id: 'tool-structured-bad',
                name: 'structured_output',
                response: { error: 'args invalid' },
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          responseParts: [{ text: 'ok' }],
        });

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-id-suppress-pair',
      );

      // The side-effect tool must NEVER have been executed.
      // 日本語: 副作用ツールは決して実行されてはならない。
      const executedNames = mockCoreExecuteToolCall.mock.calls.map(
        (call) => (call[1] as { name: string }).name,
      );
      expect(executedNames).toEqual(['structured_output', 'structured_output']);

      // The retry message sent to the model must contain BOTH a tool_result
      // for the suppressed side_effect_tool and one for the failed
      // structured_output, so every prior tool_use is paired.
      // 日本語: モデルに送られる再試行メッセージには、抑止された side_effect_tool 用と、失敗した structured_output 用の
      // 両方の tool_result が含まれ、以前のすべての tool_use が対になっていなければならない。
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      const retryParts = mockLlmClient.sendMessageStream.mock.calls[1][0] as
        | Array<{
            functionResponse?: { id?: string; name?: string };
          }>
        | undefined;
      const retryPartsTyped = (retryParts || []) as Array<{
        functionResponse?: {
          id?: string;
          name?: string;
          response?: unknown;
        };
      }>;
      const responseIds = retryPartsTyped
        .map((p) => p.functionResponse?.id)
        .filter(Boolean);
      expect(responseIds).toContain('tool-leading');
      expect(responseIds).toContain('tool-structured-bad');
      const suppressed = retryPartsTyped.find(
        (p) => p.functionResponse?.id === 'tool-leading',
      );
      expect(suppressed?.functionResponse?.name).toBe('side_effect_tool');
      // On the retry path the suppressed call's synthesised body must keep
      // the "Re-issue this call" guidance: the model is about to receive
      // these parts and may legitimately want to retry the suppressed call
      // in the next turn (the structured contract didn't terminate yet).
      // 日本語: 再試行経路では、抑止された呼び出しの合成本文に "Re-issue this call" の案内を残さなければならない。
      // モデルはこれらのパートを受け取り、次のターンで抑止された呼び出しを再試行したい場合があるため（構造化の契約はまだ終わっていない）。
      const suppressedOutput = JSON.stringify(
        suppressed?.functionResponse?.response,
      );
      expect(suppressedOutput).toMatch(/Skipped:/);
      expect(suppressedOutput).toMatch(/Re-issue this call/);

      // The failed structured_output's tool_result must carry the actual
      // validation error from `executeToolCall` so the model has signal
      // to correct itself on the retry — a regression that overwrote it
      // with the synthesised "Skipped" message would leave the model
      // blind. Assert the shape: the bad call's response carries the
      // validation error string, not the suppressed-output prose.
      //
      // 日本語
      // 失敗した structured_output の tool_result には `executeToolCall` からの実際の検証エラーを入れ、モデルが再試行で
      // 自己修正する手がかりを持てるようにしなければならない。合成の "Skipped" メッセージで上書きしてしまうリグレッションが
      // あるとモデルは手探りになる。形をアサートする: 不正な呼び出しの応答は、抑止用の文章ではなく検証エラー文字列を持つ。
      const failedStructured = retryPartsTyped.find(
        (p) => p.functionResponse?.id === 'tool-structured-bad',
      );
      expect(failedStructured?.functionResponse?.name).toBe(
        'structured_output',
      );
      expect(
        JSON.stringify(failedStructured?.functionResponse?.response),
      ).toContain('args invalid');
      expect(
        JSON.stringify(failedStructured?.functionResponse?.response),
      ).not.toMatch(/Skipped:/);
    });

    // 【補足】structured_output が検証に失敗した場合でも、プロバイダーの重複応答を保持することを確認する。
    it('keeps duplicate provider responses when structured_output fails validation', async () => {
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.JSON);
      setupMetricsMock();

      const firstSideEffectCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-side',
          providerCallId: 'tool-side',
          name: 'side_effect_tool',
          args: { path: '/tmp/first' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-dup-structured',
        },
      };
      const duplicateSideEffectCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-side',
          providerCallId: 'tool-side',
          name: 'side_effect_tool',
          // Same args as the first call: an exact replay of the handled
          // provider id. A different-args collision would be a fresh call
          // and no longer receives a duplicate response.
          // 日本語: 1 回目と同じ引数: 処理済みのプロバイダー ID の完全なリプレイ。引数が異なる衝突なら新しい呼び出しになり、
          // 重複応答は受け取らない。
          args: { path: '/tmp/first' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-dup-structured',
        },
      };
      const badStructuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured-bad',
          name: 'structured_output',
          args: { wrong: 'shape' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-dup-structured',
        },
      };
      const goodStructuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured-good',
          name: 'structured_output',
          args: { summary: 'retry ok' },
          isClientInitiated: false,
          prompt_id: 'prompt-id-dup-structured',
        },
      };

      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(createStreamFromEvents([firstSideEffectCall]))
        .mockReturnValueOnce(
          createStreamFromEvents([duplicateSideEffectCall, badStructuredCall]),
        )
        .mockReturnValueOnce(createStreamFromEvents([goodStructuredCall]));

      mockCoreExecuteToolCall
        .mockResolvedValueOnce({
          responseParts: [
            {
              functionResponse: {
                id: 'tool-side',
                name: 'side_effect_tool',
                response: { output: 'first side effect' },
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          error: new Error('args invalid'),
          errorType: 'TOOL_INVALID_ARGUMENTS',
          responseParts: [
            {
              functionResponse: {
                id: 'tool-structured-bad',
                name: 'structured_output',
                response: { error: 'args invalid' },
              },
            },
          ],
        })
        .mockResolvedValueOnce({
          responseParts: [{ text: 'ok' }],
        });

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-id-dup-structured',
      );

      const executedNames = mockCoreExecuteToolCall.mock.calls.map(
        (call) => (call[1] as { name: string }).name,
      );
      expect(executedNames).toEqual([
        'side_effect_tool',
        'structured_output',
        'structured_output',
      ]);

      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(3);
      const retryParts = mockLlmClient.sendMessageStream.mock.calls[2][0] as
        | Array<{
            functionResponse?: {
              id?: string;
              name?: string;
              response?: unknown;
            };
          }>
        | undefined;
      const retryPartsTyped = retryParts || [];
      const duplicateResponse = retryPartsTyped.find((part) =>
        String(
          (part.functionResponse?.response as { error?: unknown } | undefined)
            ?.error,
        ).includes('Duplicate provider tool call id "tool-side"'),
      );
      const failedStructured = retryPartsTyped.find(
        (part) => part.functionResponse?.id === 'tool-structured-bad',
      );
      expect(duplicateResponse?.functionResponse?.id).toBe('tool-side');
      expect(duplicateResponse?.functionResponse?.name).toBe(
        'side_effect_tool',
      );
      expect(failedStructured?.functionResponse?.name).toBe(
        'structured_output',
      );
      expect(
        JSON.stringify(failedStructured?.functionResponse?.response),
      ).toContain('args invalid');
    });

    // 【補足】drain ターン（キューに積まれた通知への応答ターン）で出された structured_output も取り込むことを確認する。
    it('captures structured_output emitted from a drain-turn (queued notification)', async () => {
      // Main turn ends with plain text → control falls into the drain
      // block. A monitor notification then arrives and the model's reply
      // to it calls structured_output. The synthetic tool is registered
      // for the whole session, so the drain turn must apply the same
      // terminal handling as the main loop — capture the args, abort
      // background work, and emit the structured success envelope.
      // Without this fix the drain treated structured_output as a regular
      // tool, sent its response back to the model, and the run exited
      // with the "Model produced plain text..." failure even though a
      // valid structured payload had already been accepted.
      //
      // 日本語
      // メインのターンがプレーンテキストで終わると、制御は drain ブロックに入る。そこにモニター通知が届き、それに対する
      // モデルの応答が structured_output を呼ぶ。合成ツールはセッション全体に登録されているので、drain ターンでもメインループと
      // 同じ終端処理（引数の取り込み、バックグラウンド作業の中断、構造化成功の封筒の出力）を行わなければならない。
      // この修正前は、drain が structured_output を通常のツールとして扱って応答をモデルに返し、有効な構造化データを
      // 既に受け入れていたにもかかわらず「Model produced plain text...」の失敗で実行が終わっていた。
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
        required: ['summary'],
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      (mockConfig.getIncludePartialMessages as Mock).mockReturnValue(false);
      setupMetricsMock();

      const writes: string[] = [];
      processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
        writes.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8'),
        );
        return true;
      });

      // Inject a monitor notification synchronously when the registry
      // wires up — same trick the existing notification tests use to
      // enqueue a drain item before the first turn runs.
      // 日本語: レジストリが接続された時点で同期的にモニター通知を注入する。既存の通知テストと同じ手法で、
      // 最初のターンが動く前に drain 項目をキューに積む。
      const notificationXml =
        '<task-notification>\n' +
        '<task-id>mon_1</task-id>\n' +
        '<kind>monitor</kind>\n' +
        '<status>running</status>\n' +
        '<summary>Monitor emitted event #1.</summary>\n' +
        '<result>ready</result>\n' +
        '</task-notification>';
      mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
        if (!cb) return;
        cb('Monitor "logs" event #1: ready', notificationXml, {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'running',
          eventCount: 1,
        });
      });

      const drainStructuredArgs = { summary: 'drain-captured' };
      const drainStructuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-drain-structured',
          name: 'structured_output',
          args: drainStructuredArgs,
          isClientInitiated: false,
          prompt_id: 'prompt-drain-struct',
        },
      };

      // First turn: plain text, no tool calls — drains into the queue.
      // Drain turn: model invokes structured_output as the reply to the
      // notification.
      // 日本語: 1 ターン目: プレーンテキストでツール呼び出しなし → キューの drain へ進む。
      // drain ターン: モデルが通知への返信として structured_output を呼ぶ。
      mockLlmClient.sendMessageStream
        .mockReturnValueOnce(
          createStreamFromEvents([
            { type: LlmEventType.Content, value: 'Monitor launched.' },
            {
              type: LlmEventType.Finished,
              value: {
                reason: undefined,
                usageMetadata: { totalTokenCount: 2 },
              },
            },
          ]),
        )
        .mockReturnValueOnce(createStreamFromEvents([drainStructuredCall]));

      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'ok' }],
      });

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Watch the logs',
        'prompt-drain-struct',
      );

      // The drain turn captured structured_output → success exit, not the
      // "Model produced plain text..." failure path.
      // 日本語: drain ターンが structured_output を取り込んだ → 「Model produced plain text...」の失敗経路ではなく成功で終了。
      expect(exitCode).toBe(0);

      // Two stream calls: main + drain reply. structured_output executed
      // exactly once (during drain).
      // 日本語: ストリーム呼び出しは 2 回（メイン + drain の返信）。structured_output は（drain 中に）ちょうど 1 回実行された。
      expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(mockCoreExecuteToolCall).toHaveBeenCalledTimes(1);
      const drainCallArg = mockCoreExecuteToolCall.mock.calls[0][1] as {
        name: string;
      };
      expect(drainCallArg.name).toBe('structured_output');

      // The terminating result event must carry the drain-captured args
      // under structured_result, not be flagged as an error.
      // 日本語: 終端の result イベントは、drain で取り込んだ引数を structured_result に持ち、エラー扱いされていてはならない。
      const events = writes
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));
      const result = events.find(
        (m: unknown) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string }).type === 'result',
      );
      expect(result).toBeDefined();
      expect(result.is_error).toBe(false);
      expect(result.structured_result).toEqual(drainStructuredArgs);
    });

    // 【補足】構造化成功を出力する前に、実行中のバックグラウンドタスクを一定時間だけ待つ（holdback）ことを確認する。
    it('holds back for in-flight background tasks before emitting structured success', async () => {
      // The structured-success terminal block has a bounded holdback:
      // `while (Date.now() < holdbackDeadline && registry.hasUnfinalizedTasks())`
      // sleeping 50 ms between polls. All other success-path tests pin
      // `hasUnfinalizedTasks: () => false`, so the loop body never
      // enters and the cap, polling, and ordering of flush + finalize
      // are unverified. This test flips `hasUnfinalizedTasks` true →
      // false mid-run so the body executes at least once, and asserts
      // (a) the structured success result still emits, (b) the
      // suppressed in-flight task's `task_notification` is flushed
      // BEFORE the result event in the SDK output stream.
      //
      // 日本語
      // 構造化成功の終端ブロックには上限付きの待ち合わせ（holdback）がある:
      // `while (Date.now() < holdbackDeadline && registry.hasUnfinalizedTasks())` で、ポーリングの間に 50 ms 眠る。
      // 他の成功経路のテストはすべて `hasUnfinalizedTasks: () => false` に固定しているので、ループ本体に入らず、
      // 上限・ポーリング・flush と finalize の順序が検証されていない。このテストは実行途中で `hasUnfinalizedTasks` を
      // true → false に切り替えて本体を最低 1 回実行させ、(a) 構造化成功の結果がやはり出力されること、
      // (b) 抑止された実行中タスクの `task_notification` が SDK 出力ストリームで result イベントより「前に」flush されることを確認する。
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(
        OutputFormat.STREAM_JSON,
      );
      setupMetricsMock();

      const abortAllSpy = vi.fn();
      // Returns true once, then false. After abortAll() is called the
      // holdback's `while` body executes one iteration of `setTimeout(50)`
      // and re-checks; on the second call we report tasks finalized.
      // 日本語: 1 回だけ true を返し、その後は false。abortAll() 呼び出し後、holdback の `while` 本体が `setTimeout(50)` を
      // 1 回実行して再確認し、2 回目の呼び出しでタスクが確定したと報告する。
      let unfinalizedCalls = 0;
      const hasUnfinalizedTasksSpy = vi.fn(() => {
        unfinalizedCalls++;
        return unfinalizedCalls === 1;
      });
      // Capture the notification callback so we can fire a
      // `task_notification` from "the agent's natural handler" during
      // the holdback. Without flushing localQueue before emitResult,
      // this notification would be silently dropped.
      // 日本語: 通知コールバックを捕捉して、holdback 中に「エージェント本来のハンドラー」から `task_notification` を発火できるようにする。
      // emitResult の前に localQueue を flush しなければ、この通知は黙って失われる。
      let notificationCallback:
        | ((
            displayText: string,
            modelText: string,
            meta: {
              agentId: string;
              toolUseId?: string;
              status: string;
              stats?: unknown;
            },
          ) => void)
        | null = null;
      (mockConfig.getBackgroundTaskRegistry as Mock).mockReturnValue({
        setNotificationCallback: vi.fn((cb) => {
          notificationCallback = cb;
        }),
        setRegisterCallback: vi.fn(),
        getAll: vi.fn().mockReturnValue([]),
        hasUnfinalizedTasks: hasUnfinalizedTasksSpy,
        abortAll: vi.fn(() => {
          abortAllSpy();
          // The natural cancel-handler enqueues the terminal
          // task_notification synchronously when abortAll is invoked.
          // Fire the captured callback immediately so it lands in
          // localQueue before the holdback flush runs.
          // 日本語: 本来のキャンセルハンドラーは、abortAll が呼ばれると同期的に終端の task_notification をキューに積む。
          // 捕捉したコールバックをすぐ発火させ、holdback の flush が動く前に localQueue に入るようにする。
          notificationCallback?.(
            'Agent cancelled: bg-task-1',
            'Agent bg-task-1 was cancelled',
            {
              agentId: 'bg-task-1',
              toolUseId: 'tool-bg-1',
              status: 'cancelled' as never,
            },
          );
        }),
      });

      const writes: string[] = [];
      processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
        writes.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8'),
        );
        return true;
      });

      const structuredArgs = { summary: 'done' };
      const structuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured',
          name: 'structured_output',
          args: structuredArgs,
          isClientInitiated: false,
          prompt_id: 'prompt-id-holdback',
        },
      };
      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'ok' }],
      });
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([structuredCall]),
      );

      const startedAt = Date.now();
      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output',
        'prompt-id-holdback',
      );
      const elapsed = Date.now() - startedAt;

      expect(exitCode).toBe(0);
      expect(abortAllSpy).toHaveBeenCalledTimes(1);
      // The holdback while-body must have executed at least one poll.
      // 日本語: holdback の while 本体は少なくとも 1 回ポーリングしているはず。
      expect(unfinalizedCalls).toBeGreaterThanOrEqual(2);
      // …but it must NOT exceed the 500 ms cap by a meaningful margin.
      // 1000 ms is generous (test env CI noise) while still proving the
      // cap exists; without the cap, an infinitely-true
      // hasUnfinalizedTasks would never return.
      // 日本語: …ただし 500 ms の上限を大きく超えてはならない。1000 ms は（CI 環境のぶれを考慮して）余裕を持たせた値だが、
      // 上限が存在することは証明できる。上限がなければ、ずっと true を返す hasUnfinalizedTasks で永遠に戻らない。
      expectWithinLatencyBudget(elapsed, 1000);

      // Find the result event and the simulated cancellation
      // task_notification. The notification must appear BEFORE the
      // result event in the JSONL output, proving
      // flushQueuedNotificationsToSdk(localQueue) ran before emitResult.
      // 日本語: result イベントと、模擬したキャンセルの task_notification を探す。JSONL 出力で通知が result イベントより前に
      // 現れることが、emitResult の前に flushQueuedNotificationsToSdk(localQueue) が動いた証明になる。
      const lines = writes
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0);
      const events = lines.map((line) => JSON.parse(line));
      const resultIdx = events.findIndex(
        (m: unknown) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string }).type === 'result',
      );
      const taskNotificationIdx = events.findIndex(
        (m: unknown) =>
          typeof m === 'object' &&
          m !== null &&
          (m as { type?: string; subtype?: string }).type === 'system' &&
          (m as { subtype?: string }).subtype === 'task_notification',
      );
      expect(resultIdx).toBeGreaterThan(-1);
      expect(taskNotificationIdx).toBeGreaterThan(-1);
      expect(taskNotificationIdx).toBeLessThan(resultIdx);
    });

    // 【補足】TEXT 出力モードでも structuredResult を stdout に出力することを確認する。
    it('emits structuredResult to stdout in OutputFormat.TEXT mode', async () => {
      // The other --json-schema tests pin OutputFormat.JSON /
      // OutputFormat.STREAM_JSON. TEXT is the default for headless runs
      // (`qwen -p "..."` without --output-format), so it needs its own
      // pin: a regression that diverged the TEXT adapter's
      // structuredResult handling from the JSON / stream-json paths
      // would only surface to users running plain `qwen -p`.
      //
      // 日本語
      // 他の --json-schema テストは OutputFormat.JSON / OutputFormat.STREAM_JSON に固定している。TEXT は headless 実行の
      // デフォルト（--output-format なしの `qwen -p "..."`）なので専用の固定が必要。TEXT アダプターの structuredResult の扱いが
      // JSON / stream-json 経路と食い違うリグレッションは、素の `qwen -p` を使うユーザーにしか表面化しないため。
      (mockConfig.getJsonSchema as Mock).mockReturnValue({
        type: 'object',
        properties: { summary: { type: 'string' } },
      });
      (mockConfig.getOutputFormat as Mock).mockReturnValue(OutputFormat.TEXT);
      setupMetricsMock();

      (mockConfig.getBackgroundTaskRegistry as Mock).mockReturnValue({
        setNotificationCallback: vi.fn(),
        setRegisterCallback: vi.fn(),
        getAll: vi.fn().mockReturnValue([]),
        hasUnfinalizedTasks: vi.fn().mockReturnValue(false),
        abortAll: vi.fn(),
      });

      const writes: string[] = [];
      processStdoutSpy.mockImplementation((chunk: string | Uint8Array) => {
        writes.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk).toString('utf8'),
        );
        return true;
      });

      const structuredArgs = { summary: 'text-mode-ok' };
      const structuredCall: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-structured-text',
          name: 'structured_output',
          args: structuredArgs,
          isClientInitiated: false,
          prompt_id: 'prompt-id-text',
        },
      };
      mockCoreExecuteToolCall.mockResolvedValue({
        responseParts: [{ text: 'ok' }],
      });
      mockLlmClient.sendMessageStream.mockReturnValueOnce(
        createStreamFromEvents([structuredCall]),
      );

      const exitCode = await runNonInteractive(
        mockConfig,
        mockSettings,
        'Emit structured output (text mode)',
        'prompt-id-text',
      );

      expect(exitCode).toBe(0);
      // TEXT mode writes the JSON-stringified structured payload as the
      // result on stdout (BaseJsonOutputAdapter.buildResultMessage forces
      // `result = JSON.stringify(structuredResult)` when the field is
      // set; JsonOutputAdapter writes `result` directly to stdout in
      // TEXT mode). The line should be exactly the stringified args plus
      // a trailing newline — no JSON envelope, no extra event log.
      //
      // 日本語
      // TEXT モードは JSON 文字列化した構造化データを result として stdout に書く（BaseJsonOutputAdapter.buildResultMessage は
      // このフィールドが設定されていると `result = JSON.stringify(structuredResult)` を強制し、JsonOutputAdapter は TEXT モードで
      // `result` を直接 stdout に書く）。出力行は文字列化した引数と末尾の改行だけで、JSON の封筒や追加のイベントログはない。
      const stdout = writes.join('');
      expect(stdout).toBe(`${JSON.stringify(structuredArgs)}\n`);
    });
  });

  // PR #4174 Phase C: `--resume` headless restore.
  // Covers reviewer #4174 follow-up — "nonInteractiveCli.ts:375-408
  // headless --resume worktree restore is stubbed out". Verifies the
  // <system-reminder> injection + worktree_restored adapter event.
  //
  // 日本語
  // PR #4174 Phase C: `--resume` での headless 復元。
  // レビュアーの #4174 フォローアップ指摘「nonInteractiveCli.ts:375-408 の headless --resume worktree 復元がスタブのままだ」への対応。
  // <system-reminder> の注入と worktree_restored アダプターイベントを検証する。
  // 【補足】worktree は git worktree（同じリポジトリの別作業ディレクトリ）。前回セッションが worktree 内で作業していた場合、
  // 【補足】再開時にその情報をサイドカーファイルから読み、モデルへ「今どの worktree にいるか」を伝える。
  describe('--resume with active worktree (Phase C)', () => {
    it('injects a <system-reminder> block into the user prompt when sidecar names a live worktree', async () => {
      // Write a real sidecar pointing at a real directory so the
      // restoreWorktreeContext helper (which fs.stat's the worktree
      // path) reports it as alive.
      // 日本語: 本物のディレクトリを指す本物のサイドカーを書き込み、restoreWorktreeContext ヘルパー（worktree のパスを fs.stat する）が
      // それを生存中と報告するようにする。
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wt-headless-resume-'),
      );
      const realTmpDir = await fs.realpath(tmpDir);
      // restoreWorktreeContext enforces a structural invariant:
      // worktreePath MUST live under `<originalCwd>/.qwen/worktrees/`
      // (PR #4174 review #3256839787). The test fixture mirrors that
      // shape so the restore path isn't rejected as tampered.
      // 日本語: restoreWorktreeContext は構造上の不変条件を課す: worktreePath は必ず `<originalCwd>/.qwen/worktrees/` 配下に
      // なければならない（PR #4174 レビュー #3256839787）。テストのフィクスチャもその形に合わせ、復元経路が改ざんとして拒否されないようにする。
      const worktreeDir = path.join(
        realTmpDir,
        '.qwen',
        'worktrees',
        'worktree-real',
      );
      await fs.mkdir(worktreeDir, { recursive: true });
      await fs.writeFile(
        path.join(worktreeDir, '.qwen-session'),
        'test-session-id',
        'utf8',
      );
      const sidecarPath = path.join(realTmpDir, 'sidecar.worktree.json');
      const sidecar = {
        slug: 'resume-test',
        worktreePath: worktreeDir,
        worktreeBranch: 'worktree-resume-test',
        originalCwd: realTmpDir,
        originalBranch: 'main',
        originalHeadCommit: 'a'.repeat(40),
      };
      await fs.writeFile(sidecarPath, JSON.stringify(sidecar), 'utf-8');

      // Wire mockConfig to indicate a resumed session + return a service
      // whose getWorktreeSessionPath points at our real sidecar.
      // 日本語: mockConfig を、再開済みセッションであることを示し、getWorktreeSessionPath が本物のサイドカーを指すサービスを返すよう設定する。
      (mockConfig.getResumedSessionData as Mock).mockReturnValue({
        sessionId: 'resume-session',
        conversation: { messages: [] },
      });
      const sessionService = {
        getWorktreeSessionPath: vi.fn().mockReturnValue(sidecarPath),
      };
      (mockConfig as { getSessionService?: () => unknown }).getSessionService =
        vi.fn().mockReturnValue(sessionService);

      setupMetricsMock();
      const events: ServerLlmStreamEvent[] = [
        { type: LlmEventType.Content, value: 'ok' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ];
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents(events),
      );

      try {
        await runNonInteractive(
          mockConfig,
          mockSettings,
          'continue work',
          'prompt-id-resume',
        );

        // The user message sent to the model should now begin with a
        // <system-reminder> block carrying the restore notice.
        // 日本語: モデルに送られる user メッセージは、復元通知を含む <system-reminder> ブロックで始まっているはず。
        const [parts] = mockLlmClient.sendMessageStream.mock.calls[0] as [
          Array<{ text?: string }>,
        ];
        expect(parts.length).toBeGreaterThanOrEqual(2);
        expect(parts[0].text).toContain('<system-reminder>');
        expect(parts[0].text).toContain('Active worktree: "resume-test"');
        expect(parts[0].text).toContain(worktreeDir);
        // User's actual prompt is preserved as the next part.
        // 日本語: ユーザーの実際のプロンプトは次のパートとして保持される。
        expect(parts[parts.length - 1].text).toBe('continue work');
      } finally {
        await fs.rm(realTmpDir, { recursive: true, force: true });
      }
    });

    // 【補足】サイドカーがなければ何も注入しないことを確認する。
    it('does not inject anything when sidecar is absent', async () => {
      // No sidecar set up — getResumedSessionData also returns undefined
      // by default, so the entire restore block is short-circuited.
      // 日本語: サイドカーを用意していない。getResumedSessionData もデフォルトで undefined を返すので、復元ブロック全体が省略される。
      (mockConfig.getResumedSessionData as Mock).mockReturnValue(undefined);

      setupMetricsMock();
      const events: ServerLlmStreamEvent[] = [
        { type: LlmEventType.Content, value: 'ok' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ];
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents(events),
      );

      await runNonInteractive(
        mockConfig,
        mockSettings,
        'plain prompt',
        'prompt-id-no-resume',
      );

      const [parts] = mockLlmClient.sendMessageStream.mock.calls[0] as [
        Array<{ text?: string }>,
      ];
      // Exactly one part — the user prompt, no reminder prefix.
      // 日本語: パートはちょうど 1 つ（ユーザープロンプトのみで、リマインダーの前置きはない）。
      expect(parts.length).toBe(1);
      expect(parts[0].text).toBe('plain prompt');
    });

    // 【補足】worktree のディレクトリが消えている（古い --resume）場合、サイドカーを掃除することを確認する。
    it('cleans up the sidecar when the worktree dir is gone (stale --resume)', async () => {
      const tmpDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wt-headless-stale-'),
      );
      const realTmpDir = await fs.realpath(tmpDir);
      const sidecarPath = path.join(realTmpDir, 'stale.worktree.json');
      const sidecar = {
        slug: 'stale-test',
        // Points at a dir that does NOT exist on disk → restoreWorktreeContext
        // treats it as stale and clears the sidecar.
        // 日本語: ディスク上に存在しないディレクトリを指す → restoreWorktreeContext はそれを古いものとみなしてサイドカーを消す。
        worktreePath: path.join(realTmpDir, 'never-created'),
        worktreeBranch: 'worktree-stale-test',
        originalCwd: realTmpDir,
        originalBranch: 'main',
        originalHeadCommit: 'b'.repeat(40),
      };
      await fs.writeFile(sidecarPath, JSON.stringify(sidecar), 'utf-8');

      (mockConfig.getResumedSessionData as Mock).mockReturnValue({
        sessionId: 'resume-session',
        conversation: { messages: [] },
      });
      const sessionService = {
        getWorktreeSessionPath: vi.fn().mockReturnValue(sidecarPath),
      };
      (mockConfig as { getSessionService?: () => unknown }).getSessionService =
        vi.fn().mockReturnValue(sessionService);

      setupMetricsMock();
      const events: ServerLlmStreamEvent[] = [
        { type: LlmEventType.Content, value: 'ok' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 1 } },
        },
      ];
      mockLlmClient.sendMessageStream.mockReturnValue(
        createStreamFromEvents(events),
      );

      try {
        await runNonInteractive(
          mockConfig,
          mockSettings,
          'hello',
          'prompt-id-stale',
        );

        // Sidecar should be cleared.
        // 日本語: サイドカーは消されているはず。
        await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        // No <system-reminder> injected — the user prompt is the only part.
        // 日本語: <system-reminder> は注入されない。ユーザープロンプトだけがパートになる。
        const [parts] = mockLlmClient.sendMessageStream.mock.calls[0] as [
          Array<{ text?: string }>,
        ];
        expect(parts.length).toBe(1);
        expect(parts[0].text).toBe('hello');
      } finally {
        await fs.rm(realTmpDir, { recursive: true, force: true });
      }
    });
  });
});

// 【補足】formatGoalState(): Goal の状態（状態・目的・使用量・予算・停止理由）を人が読めるテキストに整形する関数。
// 【補足】headless の `/goal` 出力などで使われる。ここでは表示内容と表示順、端末制御文字の除去を検証する。
describe('formatGoalState', () => {
  const goalSnapshot = (
    overrides: Partial<NonNullable<GoalSnapshotV2['goal']>> = {},
  ): GoalSnapshotV2 => ({
    v: 2,
    activity: 'idle',
    goal: {
      goalId: 'goal-1',
      revision: 1,
      objective: 'ship the release notes',
      status: 'active',
      evidenceCursor: { recordId: null },
      turnCount: 0,
      activeTimeMs: 0,
      tokensUsed: 0,
      createdAt: 0,
      updatedAt: 0,
      ...overrides,
    },
  });

  // 【補足】停止した Goal では、予算を使用量と同じ順序で表示することを確認する。
  it('shows budgets on a stopped Goal in the usage order', () => {
    expect(
      formatGoalState(
        goalSnapshot({
          status: 'paused',
          turnCount: 3,
          turnBudget: 20,
          activeTimeMs: 723_000,
          activeTimeBudgetMs: 1_800_000,
          tokensUsed: 1234,
        }),
        'status',
      ),
    ).toBe(
      'Goal paused: ship the release notes\nUsage: 3 of 20 turns · 12m 3s of 30m active · 1,234 tokens',
    );
  });

  // 【補足】予算がなければアクティブ時間を追加しないことを確認する。
  it('does not add active time without a budget', () => {
    expect(
      formatGoalState(
        goalSnapshot({ turnCount: 1, activeTimeMs: 723_000 }),
        'status',
      ),
    ).toBe('Goal active: ship the release notes\nUsage: 1 turn');
  });

  // 【補足】使用実績がまだない段階では予算を表示しないことを確認する。
  it('hides budgets before any usage', () => {
    expect(
      formatGoalState(
        goalSnapshot({ turnBudget: 20, activeTimeBudgetMs: 1_800_000 }),
        'status',
      ),
    ).toBe('Goal active: ship the release notes');
  });

  // 【補足】ターン数と消費量を予算と並べて報告することを確認する。
  it('reports turns and spend against the budget', () => {
    // Spelled out rather than abbreviated: this output is read in a terminal
    // and piped into scripts, neither of which is helped by `1.2k`.
    // 日本語: 省略形ではなく正確な数値で表記する。この出力は端末で読まれたりスクリプトにパイプされたりするが、
    // どちらにとっても `1.2k` のような表記は役に立たない。
    expect(
      formatGoalState(
        goalSnapshot({
          turnCount: 3,
          tokensUsed: 1_234,
          tokenBudget: 30_000_000,
        }),
        'status',
      ),
    ).toBe(
      'Goal active: ship the release notes\nUsage: 3 turns · 1,234 of 30,000,000 tokens',
    );
  });

  // 【補足】予算のない Goal では、消費量だけを報告することを確認する。
  it('reports spend alone when the Goal has no budget', () => {
    expect(
      formatGoalState(
        goalSnapshot({ turnCount: 1, tokensUsed: 900 }),
        'status',
      ),
    ).toBe('Goal active: ship the release notes\nUsage: 1 turn · 900 tokens');
  });

  // 【補足】記録のない消費項目は表示しないことを確認する。
  it('omits the spend it has none of', () => {
    expect(
      formatGoalState(
        goalSnapshot({ turnCount: 2, tokenBudget: 30_000_000 }),
        'status',
      ),
    ).toBe('Goal active: ship the release notes\nUsage: 2 turns');
  });

  // 【補足】まだ実行されていない Goal では、使用量について何も表示しないことを確認する。
  it('says nothing about usage for a Goal that has not run', () => {
    expect(formatGoalState(goalSnapshot(), 'status')).toBe(
      'Goal active: ship the release notes',
    );
  });

  // 【補足】停止理由は使用量の行の下に表示することを確認する。
  it('keeps the stop reason below the usage line', () => {
    // The reason is why the Goal is where it is; the figures are context for
    // it, so they read first.
    // 日本語: 理由は Goal が今の状態にある「なぜ」であり、数値はそのための前提情報なので、数値を先に読ませる。
    expect(
      formatGoalState(
        goalSnapshot({
          status: 'paused',
          turnCount: 3,
          tokensUsed: 1_234,
          tokenBudget: 30_000_000,
          lastReason: 'Paused with /goal pause.',
        }),
        'status',
      ),
    ).toBe(
      'Goal paused: ship the release notes\nUsage: 3 turns · 1,234 of 30,000,000 tokens\nReason: Paused with /goal pause.',
    );
  });

  // 【補足】停止理由に含まれる制御シーケンスを stdout に書き出さないことを確認する（端末エスケープ注入の防止）。
  it('writes no control sequence from a stop reason to stdout', () => {
    // A pause reason can embed a raw provider error.
    // 日本語: 一時停止理由にはプロバイダーの生のエラーが埋め込まれている場合がある。
    const output = formatGoalState(
      goalSnapshot({
        status: 'paused',
        lastReason: 'paused\r\u001b]52;c;ZXh0cmFjdGVk\u0007 by user',
      }),
      'status',
    );

    expect(output).toContain('Reason: paused');
    expect(output).not.toContain('\r');
    expect(output).not.toContain('\u001b');
    expect(output).not.toContain('\u0007');
  });

  // 【補足】クリアされた Goal には報告すべき使用量がないことを確認する。
  it('has no usage to report for a cleared Goal', () => {
    expect(
      formatGoalState({ v: 2, activity: 'idle', goal: null }, 'clear'),
    ).toBe('Goal cleared.');
  });
});

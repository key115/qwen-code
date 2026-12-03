/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: loggers.ts の log*() 関数群（テレメトリイベントの振り分け）の単体テスト。
// loggers.ts の各関数は 1 つのイベントを複数の出力先（シンク, sink）へ送る:
//   - OpenTelemetry のログレコード（logs.getLogger().emit()）… ここでは mockLogger.emit で捕捉
//   - metrics.ts のメトリクス記録 … vi.spyOn(metrics, ...) で捕捉
//   - QwenLogger（利用統計（usage statistics）の RUM 送信）… QwenLogger.prototype や getInstance をスパイ
//   - uiTelemetryService（/stats などセッション内統計）… mockUiEvent.addEvent で捕捉
//   - ChatRecordingService（セッション記録ファイル。再開時に統計を復元）… withRecording() 等で捕捉
// 各テストは「どのシンクに・どの属性で届くか」「機密情報（プロンプト本文・パス等）を出さないか」
// 「テレメトリ無効時や内部用プロンプトでは送らないか」を検証する。
import { logs } from '@opentelemetry/api-logs';
import { SemanticAttributes } from '@opentelemetry/semantic-conventions';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type { Config } from '../config/config.js';
import type {
  AnyToolInvocation,
  CompletedToolCall,
  ContentGeneratorConfig,
} from '../index.js';
import {
  AuthType,
  LlmClient,
  ToolConfirmationOutcome,
  ToolErrorType,
  ToolRegistry,
} from '../index.js';
import type {
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  ToolExecutionStatus,
} from '../core/turn.js';
import { EditTool } from '../tools/edit.js';
import { OutputFormat } from '../output/types.js';
import { RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV } from '../memory/recall-experiment.js';
import {
  EVENT_API_REQUEST,
  EVENT_API_RESPONSE,
  EVENT_CLI_CONFIG,
  EVENT_FLASH_FALLBACK,
  EVENT_GOAL_STATE,
  EVENT_TOOL_CALL,
  EVENT_USER_PROMPT,
  EVENT_MALFORMED_JSON_RESPONSE,
  EVENT_FILE_OPERATION,
  EVENT_RIPGREP_FALLBACK,
  EVENT_RIPGREP_RUNTIME_RECOVERY,
  EVENT_SESSION_END,
  EVENT_SESSION_START,
  EVENT_SKILL_LAUNCH,
  EVENT_EXTENSION_ENABLE,
  EVENT_EXTENSION_DISABLE,
  EVENT_EXTENSION_INSTALL,
  EVENT_EXTENSION_UNINSTALL,
  EVENT_TOOL_OUTPUT_TRUNCATED,
  EVENT_PROTOCOL_TAG_SANITIZED,
  EVENT_MEMORY_RECALL_DELIVERY,
  EVENT_MEMORY_SEARCH,
  EVENT_MEMORY_MIGRATION,
  EVENT_MEMORY_RECALL_MODE_TRANSITION,
  EVENT_WORKFLOW_RUN,
} from './constants.js';
import {
  logApiRequest,
  logApiResponse,
  logStartSession,
  logSessionEnd,
  logUserPrompt,
  logToolCall,
  logLoopDetected,
  logFlashFallback,
  logGoalState,
  logChatCompression,
  logMalformedJsonResponse,
  logFileOperation,
  logRipgrepFallback,
  logRipgrepRuntimeRecovery,
  logSkillLaunch,
  logToolOutputTruncated,
  logExtensionEnable,
  logExtensionDisable,
  logExtensionInstallEvent,
  logExtensionUninstall,
  logHookCall,
  logApiError,
  logApiRetry,
  logProtocolTagSanitized,
  logMemoryRecall,
  logMemoryRecallDelivery,
  logMemorySearch,
  logMemoryMigration,
  logMemoryRecallModeTransition,
  logWorkflowRun,
  normalizeToolCallEvent,
} from './loggers.js';
import * as metrics from './metrics.js';
import { apiActivityTracker } from './api-activity-tracker.js';
import { QwenLogger } from './qwen-logger/qwen-logger.js';
import * as sdk from './sdk.js';
import * as tokenUsageService from '../services/tokenUsageService.js';
import { ToolCallDecision } from './tool-call-decision.js';
import {
  ApiRequestEvent,
  ApiResponseEvent,
  FlashFallbackEvent,
  makeGoalStateEvent,
  StartSessionEvent,
  ToolCallEvent,
  UserPromptEvent,
  RipgrepFallbackEvent,
  RipgrepRuntimeRecoveryEvent,
  SkillLaunchEvent,
  MalformedJsonResponseEvent,
  makeChatCompressionEvent,
  FileOperationEvent,
  ToolOutputTruncatedEvent,
  ExtensionEnableEvent,
  ExtensionDisableEvent,
  ExtensionInstallEvent,
  ExtensionUninstallEvent,
  HookCallEvent,
  ApiErrorEvent,
  ApiRetryEvent,
  ProtocolTagSanitizedEvent,
  MemoryRecallDeliveryEvent,
  MemoryRecallEvent,
  MemorySearchEvent,
  MemoryMigrationEvent,
  MemoryRecallModeTransitionEvent,
  LoopDetectedEvent,
  LoopType,
  WorkflowRunEvent,
} from './types.js';
import { FileOperation } from './metrics.js';
import type {
  CallableTool,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import * as uiTelemetry from './uiTelemetry.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { runWithChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';

// 【補足】呼ぶと例外を投げる関数を返すヘルパー。シンクの失敗を模擬するのに使う。
const throwing = (message: string) => () => {
  throw new Error(message);
};

describe('loggers', () => {
  // 【補足】OTel の Logger のモック。logs.getLogger() がこれを返すようにし、emit() に渡されたログレコードを検証する。
  const mockLogger = {
    emit: vi.fn(),
    enabled: vi.fn().mockReturnValue(true),
  };
  const mockUiEvent = {
    addEvent: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // 【補足】既定では「OTel SDK 初期化済み」とみなす。個別テストで false に差し替えて SDK 無効時の挙動を見る。
    vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(true);
    vi.spyOn(logs, 'getLogger').mockReturnValue(mockLogger);
    vi.spyOn(uiTelemetry.uiTelemetryService, 'addEvent').mockImplementation(
      mockUiEvent.addEvent,
    );
    // 【補足】時刻を固定し、event.timestamp を常に TS にして属性を完全一致で比較できるようにする。
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const TS = '2025-01-01T00:00:00.000Z';
  // 【補足】emit() が「共通属性（session.id / event.name / event.timestamp）＋ 指定属性」で過不足なく呼ばれたことを確認するヘルパー。
  const expectEmitted = (
    body: string,
    eventName: string,
    attributes: Record<string, unknown>,
    sessionId = 'test-session-id',
  ) =>
    expect(mockLogger.emit).toHaveBeenCalledWith({
      body,
      attributes: {
        'session.id': sessionId,
        'event.name': eventName,
        'event.timestamp': TS,
        ...attributes,
      },
    });
  // 【補足】リクエスト時点のセッション ID スナップショット（'request-session-id'）が session.id に使われたことを確認する。
  const expectRequestSessionId = () =>
    expect(mockLogger.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        attributes: expect.objectContaining({
          'session.id': 'request-session-id',
        }),
      }),
    );
  // A hand-rolled config exposing exactly these getters.
  // 指定した getter だけを持つ手作りの Config を返す。
  const cfg = (getters: Record<string, () => unknown> = {}) =>
    ({
      getSessionId: () => 'test-session-id',
      getUsageStatisticsEnabled: () => true,
      ...getters,
    }) as unknown as Config;
  // 【補足】テレメトリ有効・プロンプト記録有効の共通 getter 群。
  const TELEMETRY_GETTERS = {
    getTargetDir: () => 'target-dir',
    getTelemetryEnabled: () => true,
    getTelemetryLogPromptsEnabled: () => true,
  };
  // Usage statistics off; the chat recording service is the returned spy.
  // 利用統計はオフ。返り値の record スパイがチャット記録サービス（ChatRecordingService）の recordUiTelemetryEvent になる。
  const withRecording = (record = vi.fn()) => ({
    record,
    config: cfg({
      getUsageStatisticsEnabled: () => false,
      getChatRecordingService: () => ({ recordUiTelemetryEvent: record }),
    }),
  });
  // 【補足】ApiErrorEvent を作るヘルパー。promptId によって内部用プロンプトかどうかが変わる。
  const apiError = (promptId: string, errorMessage = 'test error') =>
    new ApiErrorEvent({
      model: 'test-model',
      durationMs: 100,
      promptId,
      errorMessage,
    });

  // 【補足】ワークフロー実行（複数エージェントを並行実行する仕組み）の結果イベントに、
  // 起動・完了・失敗・キャッシュ利用・再起動（respawn）の各エージェント数が属性として載ること。
  it('publishes the workflow outcome and resume counters', () => {
    const config = makeFakeConfig({ sessionId: 'test-session-id' });
    logWorkflowRun(
      config,
      new WorkflowRunEvent({
        status: 'completed',
        agents_dispatched: 5,
        agents_completed: 5,
        agents_failed: 2,
        agents_cached: 1,
        agents_respawned: 3,
        phase_count: 2,
        tokens_spent: 900,
        duration_ms: 1_200,
      }),
    );

    expect(mockLogger.emit).toHaveBeenCalledWith({
      body: 'Workflow run completed.',
      attributes: expect.objectContaining({
        'event.name': EVENT_WORKFLOW_RUN,
        agents_dispatched: 5,
        agents_completed: 5,
        agents_failed: 2,
        agents_cached: 1,
        agents_respawned: 3,
      }),
    });
  });

  // 【補足】会話履歴の圧縮イベント。QwenLogger と OTel メトリクスの両方に送られる。
  describe('logChatCompression', () => {
    beforeEach(() => {
      vi.spyOn(metrics, 'recordChatCompressionMetrics');
      vi.spyOn(QwenLogger.prototype, 'logChatCompressionEvent');
    });

    // 【補足】イベントオブジェクトがそのまま QwenLogger に渡される。
    it('logs the chat compression event to QwenLogger', () => {
      const mockConfig = makeFakeConfig({ sessionId: 'test-session-id' });

      const event = makeChatCompressionEvent({
        tokens_before: 9001,
        tokens_after: 9000,
        cache_sharing_attempted: true,
        cache_sharing_used: false,
      });

      logChatCompression(mockConfig, event);

      expect(QwenLogger.prototype.logChatCompressionEvent).toHaveBeenCalledWith(
        event,
      );
    });

    // 【補足】OTel メトリクスにはトークン数（圧縮前後）だけを渡す。
    it('records the chat compression event to OTEL', () => {
      const mockConfig = makeFakeConfig({ sessionId: 'test-session-id' });

      logChatCompression(
        mockConfig,
        makeChatCompressionEvent({
          tokens_before: 9001,
          tokens_after: 9000,
        }),
      );

      expect(metrics.recordChatCompressionMetrics).toHaveBeenCalledWith(
        mockConfig,
        { tokens_before: 9001, tokens_after: 9000 },
      );
    });
  });

  // 【補足】モデル出力から単独の閉じタグ（例: </think>）を除去したことを記録するイベント。
  // 応答本文・推論内容・ツール名・引数のような機密になりうる情報を含めないことを確認する。
  describe('logProtocolTagSanitized', () => {
    it('emits a privacy-safe handled event to QwenLogger and OpenTelemetry', () => {
      const config = makeFakeConfig({ sessionId: 'test-session-id' });
      vi.spyOn(QwenLogger.prototype, 'logProtocolTagSanitizedEvent');
      const event = new ProtocolTagSanitizedEvent({
        model: 'test-model',
        promptId: 'prompt-id',
        responseId: 'response-id',
        tagName: 'think',
        toolCallCount: 2,
      });

      logProtocolTagSanitized(config, event);

      expect(
        QwenLogger.prototype.logProtocolTagSanitizedEvent,
      ).toHaveBeenCalledWith(event);
      expectEmitted(
        'Suppressed a standalone closing think tag and preserved 2 tool call(s).',
        EVENT_PROTOCOL_TAG_SANITIZED,
        {
          model: 'test-model',
          prompt_id: 'prompt-id',
          response_id: 'response-id',
          tag_name: 'think',
          tool_call_count: 2,
        },
      );
      expect(JSON.stringify(mockLogger.emit.mock.calls[0])).not.toMatch(
        /response_text|reasoning|tool_name|arguments/,
      );
    });
  });

  // 【補足】メモリー想起（memory recall）イベント。#13003 実験（一意で強いヒットがあればセレクターを省略する）の
  // 有効/無効で、メトリクスに selector_skipped 次元を付けるかが変わる。実験フラグは環境変数で切り替える。
  describe('logMemoryRecall', () => {
    const SKIP_SELECTOR_EXPERIMENT_ENV =
      RECALL_SKIP_SELECTOR_ON_UNIQUE_STRONG_HIT_ENV;

    const makeRecallEvent = (selectorSkipped: boolean) =>
      new MemoryRecallEvent({
        query_length: 12,
        docs_scanned: 3,
        docs_selected: 1,
        strategy: 'heuristic',
        duration_ms: 42,
        selector_skipped: selectorSkipped,
      });

    beforeEach(() => {
      vi.spyOn(metrics, 'recordMemoryRecallMetrics');
    });

    // 【補足】環境変数はプロセス全体で共有されるので、テスト後に必ず消して他テストへ漏らさない。
    afterEach(() => {
      delete process.env[SKIP_SELECTOR_EXPERIMENT_ENV];
    });

    // 【補足】実験無効時はメトリクスに selector_skipped を付けない（既存の時系列を分裂させないため）。
    // ログレコードの属性には残る。
    it('keeps selector_skipped off the recall metrics while the #13003 experiment is disabled', () => {
      delete process.env[SKIP_SELECTOR_EXPERIMENT_ENV];
      const config = makeFakeConfig({ sessionId: 'test-session-id' });

      logMemoryRecall(config, makeRecallEvent(false));

      expect(metrics.recordMemoryRecallMetrics).toHaveBeenCalledWith(
        config,
        42,
        {
          strategy: 'heuristic',
          docs_selected: 1,
        },
      );
      // Only the metric dimensions are gated on the experiment.
      // 実験フラグで制御されるのはメトリクスの次元だけ（ログ属性は対象外）。
      expect(mockLogger.emit).toHaveBeenCalledWith({
        body: 'Memory recall: strategy=heuristic. Selected 1/3 docs.',
        attributes: expect.objectContaining({ selector_skipped: false }),
      });
    });

    // 【補足】実験有効時は true / false のどちらもメトリクスとログの両方に残す（false は対照群として必要）。
    it.each([true, false])(
      'preserves selector_skipped=%s while enabled',
      (skipped) => {
        process.env[SKIP_SELECTOR_EXPERIMENT_ENV] = '1';
        const config = makeFakeConfig({ sessionId: 'test-session-id' });

        logMemoryRecall(config, makeRecallEvent(skipped));

        expect(metrics.recordMemoryRecallMetrics).toHaveBeenCalledWith(
          config,
          42,
          {
            strategy: 'heuristic',
            docs_selected: 1,
            selector_skipped: skipped,
          },
        );
        expect(mockLogger.emit.mock.lastCall?.[0].attributes).toHaveProperty(
          'selector_skipped',
          skipped,
        );
      },
    );

    // 【補足】判定自体が無かった想起（レガシーモード）では、実験有効時でも selector_skipped を付けない。
    it('omits selector_skipped when the recall had no skip decision', () => {
      // Legacy-mode recalls never reach the skip guard; stamping a constant
      // `false` there would mix a no-decision series into the experiment's
      // control arm.
      // レガシーモードの想起はスキップ判定に到達しない。そこで定数の `false` を付けると、
      // 「判定なし」の系列が実験の対照群に混ざってしまう。
      process.env[SKIP_SELECTOR_EXPERIMENT_ENV] = '1';
      const config = makeFakeConfig({ sessionId: 'test-session-id' });
      const event = makeRecallEvent(false);
      // The producer leaves the field unset for a legacy recall.
      // 生成側はレガシーの想起ではこのフィールドを未設定のままにする。
      event.selector_skipped = undefined;

      logMemoryRecall(config, event);

      expect(metrics.recordMemoryRecallMetrics).toHaveBeenCalledWith(
        config,
        42,
        {
          strategy: 'heuristic',
          docs_selected: 1,
        },
      );
      expect(mockLogger.emit.mock.lastCall?.[0].attributes).not.toHaveProperty(
        'selector_skipped',
      );
    });
  });

  // 【補足】メモリー想起結果の配送（delivery）イベント。どの経路で届いたか／破棄されたかを記録する。
  describe('logMemoryRecallDelivery', () => {
    beforeEach(() => {
      vi.spyOn(metrics, 'recordMemoryRecallDeliveryMetrics');
    });

    // 【補足】ログには集計用の属性だけを載せ、メモリー本文・クエリ・ファイルパス等を含めないこと（正規表現で否定検証）。
    // メトリクスには docs_selected 等を除いた低カーディナリティの属性だけを渡す。
    it('emits low-cardinality delivery telemetry without memory content or paths', () => {
      const config = makeFakeConfig({ sessionId: 'test-session-id' });
      const event = new MemoryRecallDeliveryEvent({
        phase: 'refined',
        delivery_point: 'discarded',
        discard_reason: 'reset',
        strategy: 'model',
        docs_selected: 2,
        latency_ms: 123,
      });

      logMemoryRecallDelivery(config, event);

      expectEmitted(
        'Memory recall delivery: phase=refined. delivery_point=discarded. Selected 2 doc(s).',
        EVENT_MEMORY_RECALL_DELIVERY,
        {
          phase: 'refined',
          delivery_point: 'discarded',
          discard_reason: 'reset',
          strategy: 'model',
          docs_selected: 2,
          latency_ms: 123,
          router_delivered: false,
        },
      );
      expect(mockLogger.emit.mock.calls[0][0].attributes).toHaveProperty(
        'session.id',
        'test-session-id',
      );
      expect(metrics.recordMemoryRecallDeliveryMetrics).toHaveBeenCalledWith(
        config,
        123,
        {
          phase: 'refined',
          delivery_point: 'discarded',
          discard_reason: 'reset',
          strategy: 'model',
        },
      );
      expect(JSON.stringify(mockLogger.emit.mock.calls[0])).not.toMatch(
        /query|hash|content|filePath|projectPath|message|raw_error|secret/i,
      );
    });

    // 【補足】実際に配送された（破棄されていない）場合は discard_reason をメトリクス属性に含めない。
    it('omits discard_reason from metrics payload for delivered memory', () => {
      const config = makeFakeConfig({ sessionId: 'test-session-id' });
      const event = new MemoryRecallDeliveryEvent({
        phase: 'refined',
        delivery_point: 'tool_result',
        strategy: 'model',
        docs_selected: 2,
        latency_ms: 123,
      });

      logMemoryRecallDelivery(config, event);

      expect(metrics.recordMemoryRecallDeliveryMetrics).toHaveBeenCalledWith(
        config,
        123,
        {
          phase: 'refined',
          delivery_point: 'tool_result',
          strategy: 'model',
        },
      );
    });
  });

  // 【補足】メモリー検索・メタデータ移行・想起モード切り替えのイベント。いずれも件数や所要時間などの集計値だけを記録する。
  describe('memory migration telemetry', () => {
    // 【補足】検索クエリやキーワード、ファイルパスがログに含まれないこと。
    it('records aggregate memory search telemetry without query content', () => {
      const config = makeFakeConfig({ sessionId: 'test-session-id' });

      logMemorySearch(
        config,
        new MemorySearchEvent({
          mode: 'search',
          docs_scanned: 12,
          results_returned: 3,
          duration_ms: 45,
        }),
      );

      expect(mockLogger.emit).toHaveBeenCalledWith({
        body: 'Memory search: mode=search. Returned 3/12 docs.',
        attributes: expect.objectContaining({
          'session.id': 'test-session-id',
          'event.name': EVENT_MEMORY_SEARCH,
          mode: 'search',
          docs_scanned: 12,
          results_returned: 3,
          duration_ms: 45,
        }),
      });
      expect(JSON.stringify(mockLogger.emit.mock.calls[0])).not.toMatch(
        /query|keyword|content|filePath|relativePath|sourceHash|secret/i,
      );
    });

    // 【補足】移行処理の件数・トークン消費などを記録し、メモリーファイル名やハッシュは含めないこと。
    it('records aggregate migration cost without memory content', () => {
      const config = makeFakeConfig({ sessionId: 'test-session-id' });
      logMemoryMigration(
        config,
        new MemoryMigrationEvent({
          scope: 'project',
          status: 'completed',
          files_scanned: 12,
          legacy_files: 3,
          remaining_legacy_files: 1,
          batch_files: 3,
          committed: 2,
          conflicts: 1,
          failed: 0,
          agent_duration_ms: 400,
          input_tokens: 100,
          output_tokens: 20,
          total_tokens: 120,
          duration_ms: 450,
        }),
      );

      expect(mockLogger.emit).toHaveBeenCalledWith({
        body: 'Memory metadata migration: scope=project. status=completed. Committed 2/3.',
        attributes: expect.objectContaining({
          'session.id': 'test-session-id',
          'event.name': EVENT_MEMORY_MIGRATION,
          files_scanned: 12,
          legacy_files: 3,
          total_tokens: 120,
        }),
      });
      expect(
        JSON.stringify(mockLogger.emit.mock.calls[0]?.[0].attributes),
      ).not.toMatch(/keyword|memory-file|sourceHash|relativePath|content/i);
    });

    // 【補足】モード遷移（legacy → structured）の結果だけを記録し、リビジョンやパスなどの識別子は含めないこと。
    it('records recall mode transition outcomes without corpus identifiers', () => {
      const config = makeFakeConfig({ sessionId: 'test-session-id' });
      logMemoryRecallModeTransition(
        config,
        new MemoryRecallModeTransitionEvent({
          from_mode: 'legacy',
          to_mode: 'structured',
          status: 'committed',
          duration_ms: 12,
        }),
      );

      expect(mockLogger.emit).toHaveBeenCalledWith({
        body: 'Memory recall mode transition: legacy -> structured. status=committed.',
        attributes: expect.objectContaining({
          'event.name': EVENT_MEMORY_RECALL_MODE_TRANSITION,
          from_mode: 'legacy',
          to_mode: 'structured',
          status: 'committed',
          duration_ms: 12,
        }),
      });
      expect(JSON.stringify(mockLogger.emit.mock.calls[0])).not.toMatch(
        /revision|hash|path|keyword|content/i,
      );
    });
  });

  // 【補足】セッション開始時の CLI 設定イベント。logStartSession() は session.start とは別に CLI 設定のレコードも出す。
  // 設定値（モデル、サンドボックス、承認モード、MCP サーバー名など）が属性に変換されることを確認する。
  describe('logCliConfiguration', () => {
    it('should log the cli configuration', () => {
      const mockConfig = {
        getSessionId: () => 'test-session-id',
        getModel: () => 'test-model',
        getSandbox: () => true,
        getCoreTools: () => ['ls', 'read-file'],
        getApprovalMode: () => 'default',
        getTruncateToolOutputThreshold: () => 25000,
        getTruncateToolOutputLines: () => 1000,
        getTelemetryEnabled: () => true,
        getUsageStatisticsEnabled: () => true,
        getTelemetryLogPromptsEnabled: () => true,
        getFileFilteringRespectGitIgnore: () => true,
        getFileFilteringAllowBuildArtifacts: () => false,
        getDebugMode: () => true,
        getMcpServers: () => ({
          'test-server': {
            command: 'test-command',
          },
        }),
        getQuestion: () => 'test-question',
        getTargetDir: () => 'target-dir',
        getProxy: () => 'http://test.proxy.com:8080',
        getOutputFormat: () => OutputFormat.JSON,
        getToolRegistry: () => undefined,
        getChatRecordingService: () => undefined,
        getHookSystem: () => undefined,
        getIdeMode: () => false,
        getShouldUseNodePtyShell: () => true,
      } as unknown as Config;

      const startSessionEvent = new StartSessionEvent(mockConfig);
      logStartSession(mockConfig, startSessionEvent);

      expectEmitted('CLI configuration loaded.', EVENT_CLI_CONFIG, {
        model: 'test-model',
        sandbox_enabled: true,
        core_tools_enabled: 'ls,read-file',
        approval_mode: 'default',
        truncate_tool_output_threshold: 25000,
        truncate_tool_output_lines: 1000,
        file_filtering_respect_git_ignore: true,
        debug_mode: true,
        mcp_servers: 'test-server',
        mcp_servers_count: 1,
        mcp_tools: undefined,
        mcp_tools_count: undefined,
        hooks: undefined,
        ide_enabled: false,
        interactive_shell_enabled: true,
        output_format: 'json',
        skills: undefined,
        subagents: undefined,
      });
    });
  });

  // 【補足】セッション開始・終了の標準レコード（session.start / session.end）の検証。
  describe('session lifecycle wiring', () => {
    // Distinct session ids per case: emitSessionStart is idempotent per id,
    // and the module-level guard persists across tests in this file.
    // ケースごとに異なるセッション ID を使う: emitSessionStart は ID ごとに冪等（1 回しか出さない）で、
    // そのモジュールレベルのガードはこのファイル内のテスト間で持続するため。
    // 【補足】session.start には直前のセッション ID（session.previous_id）が系譜（lineage）として付く（/resume 等での引き継ぎ）。
    it('logStartSession emits the standard session.start record with lineage', () => {
      const mockConfig = makeFakeConfig({
        sessionId: 'lifecycle-start-session',
      });

      logStartSession(
        mockConfig,
        new StartSessionEvent(mockConfig),
        'previous-session-id',
      );

      expectEmitted(
        'Session started.',
        EVENT_SESSION_START,
        { 'session.previous_id': 'previous-session-id' },
        'lifecycle-start-session',
      );
    });

    it('logSessionEnd emits the standard session.end record', () => {
      logSessionEnd(makeFakeConfig({ sessionId: 'lifecycle-end-session' }));

      expectEmitted(
        'Session ended.',
        EVENT_SESSION_END,
        {},
        'lifecycle-end-session',
      );
    });

    // 【補足】SDK 未初期化時は何も出さず、さらに「1 回だけ出す」ためのトークンも消費しないこと。
    // 消費してしまうと、SDK 初期化後に session.start が二度と出なくなる。
    it('does not emit or consume the session.start idempotency token while the SDK is uninitialized', () => {
      vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(false);
      const mockConfig = makeFakeConfig({ sessionId: 'suppressed-session' });

      logStartSession(mockConfig, new StartSessionEvent(mockConfig));
      logSessionEnd(mockConfig);

      expect(mockLogger.emit).not.toHaveBeenCalled();

      // The suppressed start must not consume the one-shot token: once the
      // SDK settles, the settle-time catch-up still emits the record.
      // 抑止された開始イベントで一回限りのトークンを消費してはならない: SDK の初期化が落ち着けば、
      // その時点の追いつき処理（catch-up）で引き続きレコードを出す。
      vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(true);
      logStartSession(mockConfig, new StartSessionEvent(mockConfig));

      expectEmitted(
        'Session started.',
        EVENT_SESSION_START,
        {},
        'suppressed-session',
      );
    });
  });

  // 【補足】ループ検出（同じツール呼び出しの繰り返し等）イベント。
  describe('logLoopDetected', () => {
    // Runs `check` with QwenLogger.getInstance stubbed, restoring it after.
    // QwenLogger.getInstance をスタブ化した状態で `check` を実行し、終了後に元へ戻す。
    const withLoopSink = (
      check: (sink: Mock, event: LoopDetectedEvent, config: Config) => void,
    ) => {
      const config = makeFakeConfig({ sessionId: 'test-session-id' });
      const logLoopDetectedEvent = vi.fn();
      const getInstanceSpy = vi
        .spyOn(QwenLogger, 'getInstance')
        .mockReturnValue({ logLoopDetectedEvent } as unknown as QwenLogger);
      const event = new LoopDetectedEvent(
        LoopType.TURN_TOOL_CALL_CAP,
        'prompt-id',
      );
      try {
        check(logLoopDetectedEvent, event, config);
      } finally {
        getInstanceSpy.mockRestore();
      }
    };

    it('sends the event to QwenLogger and the log exporter', () =>
      withLoopSink((sink, event, config) => {
        logLoopDetected(config, event);

        expect(sink).toHaveBeenCalledWith(event);
        expect(mockLogger.emit).toHaveBeenCalledWith({
          body: `Loop detected. Type: ${LoopType.TURN_TOOL_CALL_CAP}.`,
          attributes: { 'session.id': 'test-session-id', ...event },
        });
      }));
  });

  // 【補足】ユーザープロンプトのイベント。プロンプト本文はプロンプト記録が有効な場合だけ属性に含める。
  describe('logUserPrompt', () => {
    const mockConfig = cfg({
      getTelemetryEnabled: () => true,
      getTelemetryLogPromptsEnabled: () => true,
    });
    const expectPromptLogged = (
      config: Config,
      event: UserPromptEvent,
      attributes: Record<string, unknown>,
    ) => {
      logUserPrompt(config, event);
      expectEmitted('User prompt. Length: 11.', EVENT_USER_PROMPT, {
        prompt_length: 11,
        ...attributes,
      });
    };

    it('should log a user prompt', () =>
      expectPromptLogged(
        mockConfig,
        new UserPromptEvent(
          11,
          'prompt-id-8',
          AuthType.USE_VERTEX_AI,
          'test-prompt',
        ),
        {
          prompt: 'test-prompt',
          prompt_id: 'prompt-id-8',
          auth_type: 'vertex-ai',
        },
      ));

    // 【補足】モデルが指定されていれば（例: 入力内でのモデル上書き）model 属性が付く。
    it('should include the model attribute when set (e.g. inline override)', () =>
      expectPromptLogged(
        mockConfig,
        new UserPromptEvent(
          11,
          'prompt-id-model',
          AuthType.USE_OPENAI,
          'test-prompt',
          'qwen-max',
        ),
        {
          prompt: 'test-prompt',
          prompt_id: 'prompt-id-model',
          auth_type: 'openai',
          model: 'qwen-max',
        },
      ));

    // 【補足】getTelemetryLogPromptsEnabled() が false なら prompt 属性を含めない（プライバシー保護）。
    it('should not log prompt if disabled', () =>
      expectPromptLogged(
        cfg({
          ...TELEMETRY_GETTERS,
          getTelemetryLogPromptsEnabled: () => false,
        }),
        new UserPromptEvent(
          11,
          'prompt-id-9',
          AuthType.USE_GEMINI,
          'test-prompt',
        ),
        { prompt_id: 'prompt-id-9', auth_type: 'gemini' },
      ));
  });

  // 【補足】API 応答イベント。OTel ログ・メトリクス（応答時間・トークン数）・UI 統計・トークン使用量サービスへ送られる。
  // tokenUsageService はトークン使用量の永続記録で、ここではモックして呼び出しの有無だけを確認する。
  describe('logApiResponse', () => {
    const mockConfig = cfg({
      ...TELEMETRY_GETTERS,
      getChatRecordingService: () => undefined,
    });

    const mockMetrics = {
      recordApiResponseMetrics: vi.fn(),
      recordTokenUsageMetrics: vi.fn(),
    };

    beforeEach(() => {
      vi.spyOn(metrics, 'recordApiResponseMetrics').mockImplementation(
        mockMetrics.recordApiResponseMetrics,
      );
      vi.spyOn(metrics, 'recordTokenUsageMetrics').mockImplementation(
        mockMetrics.recordTokenUsageMetrics,
      );
      vi.spyOn(
        tokenUsageService,
        'recordTokenUsageFromApiResponseBestEffort',
      ).mockImplementation(() => undefined);
    });

    // 【補足】すべてのフィールドが OTel 属性に変換され、出力トークン数がメトリクスに、イベント全体が UI 統計に渡ること。
    it('should log an API response with all fields', () => {
      const usageData: GenerateContentResponseUsageMetadata = {
        promptTokenCount: 17,
        candidatesTokenCount: 50,
        cachedContentTokenCount: 10,
        thoughtsTokenCount: 5,
      };
      const event = new ApiResponseEvent(
        'test-response-id',
        'test-model',
        100,
        'prompt-id-1',
        AuthType.USE_GEMINI,
        usageData,
        'test-response',
      );

      logApiResponse(mockConfig, event);

      expectEmitted(
        'API response from test-model. Status: 200. Duration: 100ms.',
        EVENT_API_RESPONSE,
        {
          [SemanticAttributes.HTTP_STATUS_CODE]: 200,
          response_id: 'test-response-id',
          model: 'test-model',
          status_code: 200,
          duration_ms: 100,
          input_token_count: 17,
          output_token_count: 50,
          cached_content_token_count: 10,
          thoughts_token_count: 5,
          total_token_count: 0,
          response_text: 'test-response',
          prompt_id: 'prompt-id-1',
          auth_type: 'gemini',
        },
      );

      expect(mockMetrics.recordApiResponseMetrics).toHaveBeenCalledWith(
        mockConfig,
        100,
        { model: 'test-model', status_code: 200 },
      );

      expect(mockMetrics.recordTokenUsageMetrics).toHaveBeenCalledWith(
        mockConfig,
        50,
        { model: 'test-model', type: 'output' },
      );

      expect(mockUiEvent.addEvent).toHaveBeenCalledWith(
        {
          ...event,
          'event.name': EVENT_API_RESPONSE,
          'event.timestamp': TS,
        },
        'test-session-id',
      );
      expect(
        tokenUsageService.recordTokenUsageFromApiResponseBestEffort,
      ).toHaveBeenCalledWith(mockConfig, event);
    });

    // 【補足】第 3 引数でリクエスト時点のセッション ID を渡すと、現在のセッション ID ではなくそれが使われる（途中でセッションが切り替わっても正しく紐づける）。
    it('uses the request session snapshot when provided', () => {
      logApiResponse(
        mockConfig,
        new ApiResponseEvent(
          'test-response-id',
          'test-model',
          100,
          'prompt-id',
        ),
        'request-session-id',
      );

      expectRequestSessionId();
    });

    // 【補足】サブエージェントのタスク ID・タスク名・最初の可視出力までの時間は UI 統計にだけ渡し、外部に送る OTel 属性には含めない。
    // タスク名には利用者の作業内容が含まれうるため（subagent_name のような種類名は OTel にも残る）。
    it('keeps task identity and the first visible offset local to UI telemetry', () => {
      const event = new ApiResponseEvent(
        'test-response-id',
        'test-model',
        100,
        'prompt-id',
        undefined,
        undefined,
        undefined,
        'general-purpose',
      );
      event.first_visible_offset_ms = 80;

      logApiResponse(mockConfig, event, undefined, {
        id: 'general-purpose-12345678',
        type: 'general-purpose',
        taskName: 'inspect customer records',
      });

      expect(mockUiEvent.addEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          subagent_name: 'general-purpose',
          subagent_id: 'general-purpose-12345678',
          subagent_task_name: 'inspect customer records',
          first_visible_offset_ms: 80,
        }),
        'test-session-id',
      );
      const attributes = mockLogger.emit.mock.calls[0]![0].attributes;
      expect(attributes.subagent_name).toBe('general-purpose');
      expect(attributes).not.toHaveProperty('subagent_id');
      expect(attributes).not.toHaveProperty('subagent_task_name');
      expect(attributes).not.toHaveProperty('first_visible_offset_ms');
    });

    const responseWithUsage = (promptId: string) =>
      new ApiResponseEvent(
        'test-response-id',
        'test-model',
        100,
        promptId,
        AuthType.USE_GEMINI,
        { promptTokenCount: 1, candidatesTokenCount: 2 },
      );

    // 【補足】内部用プロンプト（候補提案・フォーク・投機実行・セッションタイトル生成など）でも、実際に消費したトークンは記録する。
    it.each([
      'prompt_suggestion',
      'forked_query',
      'speculation',
      'side-query:session-title',
    ])('records actual token usage for internal prompt_id %s', (promptId) => {
      const event = responseWithUsage(promptId);
      logApiResponse(mockConfig, event);

      expect(
        tokenUsageService.recordTokenUsageFromApiResponseBestEffort,
      ).toHaveBeenCalledWith(mockConfig, event);
    });

    // 【補足】ただし利用統計が無効なら内部用プロンプトでもトークン使用量を記録しない。
    it.each([
      'prompt_suggestion',
      'forked_query',
      'speculation',
      'side-query:session-title',
    ])('does not record disabled internal token usage: %s', (promptId) => {
      const configWithUsageStatsDisabled = {
        ...mockConfig,
        getUsageStatisticsEnabled: () => false,
      } as unknown as Config;
      logApiResponse(configWithUsageStatsDisabled, responseWithUsage(promptId));
      expect(
        tokenUsageService.recordTokenUsageFromApiResponseBestEffort,
      ).not.toHaveBeenCalled();
    });

    // 【補足】通常のプロンプトでも利用統計が無効なら記録しない。
    it('does not record token usage when usage statistics are disabled', () => {
      const configWithUsageStatsDisabled = {
        ...mockConfig,
        getUsageStatisticsEnabled: () => false,
      } as unknown as Config;

      logApiResponse(
        configWithUsageStatsDisabled,
        responseWithUsage('prompt-id-1'),
      );

      expect(
        tokenUsageService.recordTokenUsageFromApiResponseBestEffort,
      ).not.toHaveBeenCalled();
    });
  });

  // 【補足】内部用プロンプト ID の API 応答はチャット記録（セッション履歴ファイル）に書かない。
  // 利用者が送ったものではないので、再開時の統計に混ぜないため。UI 統計には送る。
  describe('logApiResponse skips chatRecordingService for internal prompt IDs', () => {
    // Logs a response through a recording config; returns the recording spy.
    // 記録用 Config 経由で応答をログに出し、記録スパイを返す。
    const logResponse = (promptId: string, run = (fn: () => void) => fn()) => {
      const { record, config } = withRecording();
      run(() =>
        logApiResponse(
          config,
          new ApiResponseEvent('resp-id', 'test-model', 50, promptId),
        ),
      );
      return record;
    };

    it.each([
      'prompt_suggestion',
      'forked_query',
      'speculation',
      'side-query:session-title',
    ])(
      'should not record to chatRecordingService when prompt_id is %s',
      (promptId) => {
        expect(logResponse(promptId)).not.toHaveBeenCalled();
        expect(mockUiEvent.addEvent).toHaveBeenCalled();
      },
    );

    it('should record to chatRecordingService for normal prompt IDs', () => {
      expect(logResponse('user_query')).toHaveBeenCalled();
    });

    // 【補足】logApiError でもリクエスト時点のセッション ID スナップショットが使われること。
    it('uses the request session snapshot when provided', () => {
      logApiError(
        makeFakeConfig({ sessionId: 'current-session-id' }),
        apiError('user_query'),
        'request-session-id',
      );

      expectRequestSessionId();
    });

    // 【補足】runWithChatRecordingSuppressed() の中（利用者に見せない隠れた実行）では通常のプロンプトでもチャット記録に書かない。
    it('suppresses chatRecordingService writes inside hidden runs', () => {
      expect(
        logResponse('user_query', runWithChatRecordingSuppressed),
      ).not.toHaveBeenCalled();
      expect(mockUiEvent.addEvent).toHaveBeenCalled();
    });
  });

  // 【補足】API エラーでも同様に、内部用プロンプトはチャット記録に書かない。
  describe('logApiError skips chatRecordingService for internal prompt IDs', () => {
    const logError = (promptId: string) => {
      const { record, config } = withRecording();
      logApiError(config, apiError(promptId));
      return record;
    };

    it.each(['prompt_suggestion', 'forked_query', 'speculation'])(
      'should not record to chatRecordingService when prompt_id is %s',
      (promptId) => {
        expect(logError(promptId)).not.toHaveBeenCalled();
      },
    );

    it('should record to chatRecordingService for normal prompt IDs', () => {
      expect(logError('user_query')).toHaveBeenCalled();
    });

    // 【補足】API エラーは apiActivityTracker（デーモンのヘルス表示用のグローバルなカウンター）にも数えられる。
    it('increments the api-activity error counter for the daemon health chart', () => {
      apiActivityTracker.drain(); // isolate from other cases (global singleton) （グローバルなシングルトンなので、他のケースと切り離すため先に空にする）
      logApiError(
        makeFakeConfig({ sessionId: 'test-session-id' }),
        apiError('user_query', 'boom'),
      );
      expect(apiActivityTracker.peek()).toEqual({ errors: 1, retries: 0 });
    });

    it('counts the error even when the OTel SDK is not initialized', () => {
      vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(false);
      apiActivityTracker.drain();
      logApiError(
        makeFakeConfig({ sessionId: 's' }),
        apiError('user_query', 'boom'),
      );
      // The daemon health chart is independent of OTel export state — the
      // counter is bumped before the SDK guard, mirroring logApiRetry.
      // デーモンのヘルス表示は OTel のエクスポート状態とは独立している — logApiRetry と同様に、カウンターは SDK のガードより前で加算される。
      expect(apiActivityTracker.peek().errors).toBe(1);
    });
  });

  // 【補足】API リクエストイベント。request_text（リクエスト本文）は渡された場合だけ属性に含める。
  describe('logApiRequest', () => {
    const mockConfig = cfg(TELEMETRY_GETTERS);

    it('should log an API request with request_text', () => {
      logApiRequest(
        mockConfig,
        new ApiRequestEvent(
          'test-model',
          'prompt-id-7',
          'This is a test request',
        ),
      );

      expectEmitted('API request to test-model.', EVENT_API_REQUEST, {
        model: 'test-model',
        request_text: 'This is a test request',
        prompt_id: 'prompt-id-7',
      });
    });

    it('should log an API request without request_text', () => {
      logApiRequest(
        mockConfig,
        new ApiRequestEvent('test-model', 'prompt-id-6'),
      );

      expectEmitted('API request to test-model.', EVENT_API_REQUEST, {
        model: 'test-model',
        prompt_id: 'prompt-id-6',
      });
    });

    it('uses the request session snapshot when provided', () => {
      logApiRequest(
        mockConfig,
        new ApiRequestEvent('test-model', 'prompt-id'),
        'request-session-id',
      );

      expectRequestSessionId();
    });
  });

  // 【補足】フォールバックモデル（flash）への切り替えイベント。
  describe('logFlashFallback', () => {
    it('should log flash fallback event', () => {
      logFlashFallback(cfg(), new FlashFallbackEvent(AuthType.USE_VERTEX_AI));

      expectEmitted('Switching to flash as Fallback.', EVENT_FLASH_FALLBACK, {
        auth_type: 'vertex-ai',
      });
    });
  });

  // 【補足】Goal（長時間タスクの目標）の状態遷移イベント。OTel ログ・QwenLogger・メトリクスに送られる。
  describe('logGoalState', () => {
    const mockConfig = cfg({
      getTelemetryMetricsIncludeSessionId: () => false,
    });

    beforeEach(() => {
      vi.spyOn(QwenLogger.prototype, 'logGoalStateEvent');
      vi.spyOn(metrics, 'recordGoalStateMetrics');
    });

    it('emits the transition with its figures and records its metrics', () => {
      const event = makeGoalStateEvent({
        cause: 'usage_limited',
        goal_id: 'g-1',
        revision: 2,
        status: 'usage_limited',
        limit_kind: 'turn_budget',
        turn_count: 20,
        tokens_used: 1_234,
      });

      logGoalState(mockConfig, event);

      expectEmitted('Goal usage_limited.', EVENT_GOAL_STATE, {
        cause: 'usage_limited',
        goal_id: 'g-1',
        revision: 2,
        status: 'usage_limited',
        limit_kind: 'turn_budget',
        turn_count: 20,
        tokens_used: 1_234,
      });
      expect(QwenLogger.prototype.logGoalStateEvent).toHaveBeenCalledWith(
        event,
      );
      expect(metrics.recordGoalStateMetrics).toHaveBeenCalledWith(
        mockConfig,
        event,
      );
    });

    // 【補足】OTel SDK が無効でも分析用シンク（QwenLogger）には届く。OTel への emit だけが止まる。
    it('still reaches the analytics sink when the OpenTelemetry SDK is off', () => {
      vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(false);
      const event = makeGoalStateEvent({
        cause: 'create',
        goal_id: 'g-1',
        revision: 1,
      });

      logGoalState(mockConfig, event);

      expect(QwenLogger.prototype.logGoalStateEvent).toHaveBeenCalledWith(
        event,
      );
      expect(mockLogger.emit).not.toHaveBeenCalled();
    });
  });

  // 【補足】ripgrep（高速 grep ツール）が使えず通常の grep にフォールバックしたイベント。
  describe('logRipgrepFallback', () => {
    beforeEach(() => {
      vi.spyOn(QwenLogger.prototype, 'logRipgrepFallbackEvent');
    });

    const expectFallbackLogged = (error: string) => {
      logRipgrepFallback(cfg(), new RipgrepFallbackEvent(false, false, error));

      expect(QwenLogger.prototype.logRipgrepFallbackEvent).toHaveBeenCalled();

      const emittedEvent = mockLogger.emit.mock.calls[0][0];
      expect(emittedEvent.body).toBe('Switching to grep as fallback.');
      expect(emittedEvent.attributes).toEqual(
        expect.objectContaining({
          'session.id': 'test-session-id',
          'event.name': EVENT_RIPGREP_FALLBACK,
          error,
        }),
      );
    };

    it('should log ripgrep fallback event', () =>
      expectFallbackLogged('ripgrep is not available'));

    it('should log ripgrep fallback event with an error', () =>
      expectFallbackLogged('rg not found'));
  });

  // 【補足】ripgrep 実行時の一時的な失敗（EAGAIN 等）からの回復イベント。
  // 検索パターン・パス・出力内容などを含めないこと（プライバシー保護）。
  describe('logRipgrepRuntimeRecovery', () => {
    const mockConfig = cfg();

    beforeEach(() => {
      vi.spyOn(QwenLogger.prototype, 'logRipgrepRuntimeRecoveryEvent');
    });

    it('logs privacy-safe runtime recovery fields', () => {
      const event = new RipgrepRuntimeRecoveryEvent({
        selection_mode: 'builtin',
        retry_triggered: true,
        retry_succeeded: true,
        failure_kind: 'eagain',
      });

      logRipgrepRuntimeRecovery(mockConfig, event);

      expect(
        QwenLogger.prototype.logRipgrepRuntimeRecoveryEvent,
      ).toHaveBeenCalledWith(event);
      const emittedEvent = mockLogger.emit.mock.calls[0][0];
      expect(emittedEvent.body).toBe('Ripgrep runtime recovery: eagain.');
      expect(emittedEvent.attributes).toEqual(
        expect.objectContaining({
          'session.id': 'test-session-id',
          'event.name': EVENT_RIPGREP_RUNTIME_RECOVERY,
          selection_mode: 'builtin',
          retry_triggered: true,
          retry_succeeded: true,
          failure_kind: 'eagain',
        }),
      );
      expect(JSON.stringify(emittedEvent.attributes)).not.toMatch(
        /pattern|path|stdout|stderr|needle|repo/,
      );
    });
  });

  // 【補足】スキル（Skill: 再利用可能な手順書）起動イベント。
  describe('logSkillLaunch', () => {
    const mockConfig = cfg();

    beforeEach(() => {
      vi.spyOn(QwenLogger.prototype, 'logSkillLaunchEvent');
    });

    it('forwards the event to QwenLogger and emits an OTLP record', () => {
      const event = new SkillLaunchEvent('test-skill', true, 'prompt-id-42');

      logSkillLaunch(mockConfig, event);

      expect(QwenLogger.prototype.logSkillLaunchEvent).toHaveBeenCalledWith(
        event,
      );

      const emittedEvent = mockLogger.emit.mock.calls[0][0];
      expect(emittedEvent.body).toBe(
        'Skill launch: test-skill. Success: true.',
      );
      expect(emittedEvent.attributes).toEqual(
        expect.objectContaining({
          'session.id': 'test-session-id',
          'event.name': EVENT_SKILL_LAUNCH,
          skill_name: 'test-skill',
          success: true,
          prompt_id: 'prompt-id-42',
        }),
      );
    });

    // 【補足】OTel SDK 未初期化でも QwenLogger には転送される。
    it('forwards to QwenLogger even when OTLP SDK is not initialized', () => {
      vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(false);
      const event = new SkillLaunchEvent('another-skill', false, 'prompt-id-7');

      logSkillLaunch(mockConfig, event);

      expect(QwenLogger.prototype.logSkillLaunchEvent).toHaveBeenCalledWith(
        event,
      );
      expect(mockLogger.emit).not.toHaveBeenCalled();
    });
  });

  // 【補足】ツール呼び出しイベント（最も重要なイベント）。coreToolScheduler.ts からツール実行完了時に呼ばれる。
  // loggers.ts はまず normalizeToolCallEvent() でイベントを正規化（空のツール名を 'unknown_tool' に、
  // 未分類エラーに error_type を補う、キャンセル時のエラーを消す 等）し、その結果を全シンクへ同じ形で送る。
  describe('logToolCall', () => {
    // 【補足】cfg1 / cfg2 は LlmClient と ToolRegistry を生成するための Config。cfg1 は ToolRegistry 用の最小構成、
    // cfg2 は LlmClient 用。どちらもテスト対象の挙動ではなく、依存オブジェクトを組み立てるためだけに使う。
    const cfg1 = {
      getSessionId: () => 'test-session-id',
      getTargetDir: () => 'target-dir',
      getLlmClient: () => mockLlmClient,
    } as Config;
    const cfg2 = {
      getSessionId: () => 'test-session-id',
      getTargetDir: () => 'target-dir',
      getProjectRoot: () => '/test/project/root',
      getProxy: () => 'http://test.proxy.com:8080',
      getContentGeneratorConfig: () =>
        ({ model: 'test-model' }) as ContentGeneratorConfig,
      getModel: () => 'test-model',
      getEmbeddingModel: () => 'test-embedding-model',
      getWorkingDir: () => 'test-working-dir',
      getSandbox: () => true,
      getCoreTools: () => ['ls', 'read-file'],
      getApprovalMode: () => 'default',
      getTelemetryLogPromptsEnabled: () => true,
      getFileFilteringRespectGitIgnore: () => true,
      getFileFilteringAllowBuildArtifacts: () => false,
      getDebugMode: () => true,
      getMcpServers: () => ({
        'test-server': {
          command: 'test-command',
        },
      }),
      getQuestion: () => 'test-question',
      getToolRegistry: () => new ToolRegistry(cfg1),
      getFullContext: () => false,
      getUserMemory: () => 'user-memory',
    } as unknown as Config;

    const mockLlmClient = new LlmClient(cfg2);
    const mockConfig = cfg({
      ...TELEMETRY_GETTERS,
      getLlmClient: () => mockLlmClient,
      getChatRecordingService: () => undefined,
    });

    const mockMetrics = {
      recordToolCallMetrics: vi.fn(),
      recordToolExecutionMetrics: vi.fn(),
    };

    // 【補足】メトリクスと QwenLogger はモックにし、呼ばれた引数だけを検証する。mockLogger.emit は前テストの履歴を消す。
    beforeEach(() => {
      vi.spyOn(metrics, 'recordToolCallMetrics').mockImplementation(
        mockMetrics.recordToolCallMetrics,
      );
      vi.spyOn(metrics, 'recordToolExecutionMetrics').mockImplementation(
        mockMetrics.recordToolExecutionMetrics,
      );
      vi.spyOn(QwenLogger.prototype, 'logToolCallEvent').mockImplementation(
        () => undefined,
      );
      mockLogger.emit.mockReset();
    });

    // 【補足】diff 統計（モデル/ユーザーが追加・削除した行数・文字数）のサンプル値。編集系ツールのメタデータとして使う。
    const DIFF_STAT = {
      model_added_lines: 1,
      model_removed_lines: 2,
      model_added_chars: 3,
      model_removed_chars: 4,
      user_added_lines: 5,
      user_removed_lines: 6,
      user_added_chars: 7,
      user_removed_chars: 8,
    };
    // An event literal, as handed over by producers other than ToolCallEvent.
    // ToolCallEvent 以外の生成元から渡される、イベントのオブジェクトリテラル。
    const rawEvent = (fields: Partial<ToolCallEvent>) =>
      ({
        'event.name': 'tool_call',
        'event.timestamp': TS,
        function_args: {},
        tool_type: 'native',
        ...fields,
      }) as ToolCallEvent;
    // 【補足】チャット記録サービスを持つ Config を作る。recordUiTelemetryEvent に例外を投げる関数を渡すと、シンク失敗を模擬できる。
    const recordingConfig = (recordUiTelemetryEvent: unknown = vi.fn()) =>
      ({
        ...mockConfig,
        getChatRecordingService: () => ({ recordUiTelemetryEvent }),
      }) as unknown as Config;
    // 【補足】ツール実行結果カウンター（execution_status 属性）が期待値で記録されたことを確認する。
    const expectExecutionMetric = (config: Config, execution_status: string) =>
      expect(mockMetrics.recordToolExecutionMetrics).toHaveBeenCalledWith(
        config,
        { execution_status, tool_type: 'native' },
      );
    // 【補足】正規化後のイベントが QwenLogger と UI 統計の両方に同じ形で渡されたことを確認する。
    const expectQwenAndUiEvents = (normalized: unknown) => {
      expect(QwenLogger.prototype.logToolCallEvent).toHaveBeenCalledWith(
        normalized,
      );
      expect(mockUiEvent.addEvent).toHaveBeenCalledWith(
        normalized,
        'test-session-id',
      );
    };
    // 【補足】request() / response() は ToolCallRequestInfo / ToolCallResponseInfo のテストデータを作るファクトリ。
    const request = (
      prompt_id: string,
      fields: Partial<ToolCallRequestInfo> = {},
    ): ToolCallRequestInfo => ({
      name: 'test-function',
      args: { arg1: 'value1', arg2: 2 },
      callId: 'test-call-id',
      isClientInitiated: true,
      prompt_id,
      ...fields,
    });
    const response = (
      executionStatus: ToolExecutionStatus,
      fields: Partial<ToolCallResponseInfo> = {},
    ): ToolCallResponseInfo => ({
      callId: 'test-call-id',
      responseParts: [{ text: 'test-response' }],
      resultDisplay: undefined,
      error: undefined,
      errorType: undefined,
      ...fields,
      executionStatus,
    });
    // 【補足】CompletedToolCall から ToolCallEvent を作って logToolCall() に渡し、イベントを返す。
    const logCall = (call: CompletedToolCall, config = mockConfig) => {
      const event = new ToolCallEvent(call);
      logToolCall(config, event);
      return event;
    };
    // Checks the OTel record of a `test-call-id` call built by `request()`
    // and, unless `otelOnly`, its legacy metric and UI event.
    // `request()` で作った `test-call-id` の呼び出しについて OTel レコードを確認し、
    // `otelOnly` でなければレガシーのメトリクスと UI イベントも確認する。
    // 【補足】function_args は 2 スペースインデントの JSON 文字列に変換される。
    const expectToolCallLogged = (
      event: ToolCallEvent,
      body: string,
      attributes: Record<string, unknown>,
      otelOnly = false,
    ) => {
      expectEmitted(body, EVENT_TOOL_CALL, {
        call_id: 'test-call-id',
        function_name: 'test-function',
        function_args: JSON.stringify({ arg1: 'value1', arg2: 2 }, null, 2),
        duration_ms: 100,
        tool_type: 'native',
        content_length: undefined,
        processed_estimated_tokens: 4,
        raw_content_length: undefined,
        raw_estimated_tokens: undefined,
        applied_budget: undefined,
        budget_source: undefined,
        truncated: undefined,
        decision: undefined,
        parent_call_id: undefined,
        source: undefined,
        started_at_ms: undefined,
        response_id: undefined,
        mcp_server_name: undefined,
        metadata: undefined,
        ...attributes,
      });
      if (otelOnly) return;
      const { status, success, decision } = attributes;
      expect(mockMetrics.recordToolCallMetrics).toHaveBeenCalledWith(
        mockConfig,
        100,
        {
          function_name: 'test-function',
          status,
          success,
          decision,
          tool_type: 'native',
        },
      );
      expect(mockUiEvent.addEvent).toHaveBeenCalledWith(
        {
          ...normalizeToolCallEvent(event),
          'event.name': EVENT_TOOL_CALL,
          'event.timestamp': TS,
        },
        'test-session-id',
      );
    };

    // 【補足】未分類エラーの正規化を検証する。入力は「ツール名が空白」「status=error なのに success=true」「error_type が空白」という不整合な状態。
    // 正規化後は ツール名 'unknown_tool'、success=false、error_type 補完 となり、その同じ値が OTel・メトリクス・QwenLogger・UI・チャット記録の全てに届くこと。
    it('normalizes an unclassified error before every consumer', () => {
      const recordUiTelemetryEvent = vi.fn();
      const configWithRecording = recordingConfig(recordUiTelemetryEvent);
      const event = rawEvent({
        function_name: '   ',
        function_args: { value: 1 },
        duration_ms: 25,
        status: 'error',
        success: true,
        error: 'failed',
        error_type: ' ',
        prompt_id: 'prompt-normalize',
      });

      logToolCall(configWithRecording, event);

      const normalized = expect.objectContaining({
        function_name: 'unknown_tool',
        status: 'error',
        success: false,
        execution_status: 'unknown',
        error: 'failed',
        error_type: ToolErrorType.UNKNOWN,
      });
      expectQwenAndUiEvents(normalized);
      expect(recordUiTelemetryEvent).toHaveBeenCalledWith(normalized);
      expect(mockLogger.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          attributes: expect.objectContaining({
            function_name: 'unknown_tool',
            status: 'error',
            success: false,
            execution_status: 'unknown',
            error: 'failed',
            error_type: ToolErrorType.UNKNOWN,
            'error.message': 'failed',
            'error.type': ToolErrorType.UNKNOWN,
          }),
        }),
      );
      expect(mockMetrics.recordToolCallMetrics).toHaveBeenCalledWith(
        configWithRecording,
        25,
        {
          function_name: 'unknown_tool',
          status: 'error',
          success: false,
          decision: undefined,
          tool_type: 'native',
        },
      );
      expectExecutionMetric(configWithRecording, 'unknown');
      // 【補足】正規化は元のイベントを書き換えない（コピーを作る）。呼び出し元が持つイベントオブジェクトへの副作用を防ぐため。
      expect(event).not.toHaveProperty('execution_status');
      expect(event.function_name).toBe('   ');
      expect(event.success).toBe(true);
      expect(event.error_type).toBe(' ');
    });

    // 【補足】スケジューラーが計測したツールの開始時刻（startTime）が started_at_ms として UI 統計とチャット記録に渡ること。
    it('records when the call started, as the scheduler measured it', () => {
      const recordUiTelemetryEvent = vi.fn();
      logCall(
        {
          status: 'success',
          request: request('prompt-started', {
            name: 'glob',
            args: {},
            callId: 'call-started',
            isClientInitiated: false,
          }),
          response: response('success', {
            callId: 'call-started',
            responseParts: [],
          }),
          tool: new EditTool(mockConfig),
          invocation: {} as AnyToolInvocation,
          startTime: 1_760_000_000_000,
          durationMs: 16,
        },
        recordingConfig(recordUiTelemetryEvent),
      );

      const started = expect.objectContaining({
        started_at_ms: 1_760_000_000_000,
        duration_ms: 16,
      });
      expect(recordUiTelemetryEvent).toHaveBeenCalledWith(started);
      expect(mockUiEvent.addEvent).toHaveBeenCalledWith(
        started,
        'test-session-id',
      );
    });

    // 【補足】一度も開始されなかった（not_started の）キャンセル呼び出しには開始時刻を付けない。
    it('records no start for a call that never started', () => {
      const call: CompletedToolCall = {
        status: 'cancelled',
        request: request('prompt-unstarted', {
          name: 'glob',
          args: {},
          callId: 'call-unstarted',
          isClientInitiated: false,
        }),
        response: response('not_started', {
          callId: 'call-unstarted',
          responseParts: [],
        }),
        durationMs: 0,
      };

      expect(new ToolCallEvent(call).started_at_ms).toBeUndefined();
    });

    // 【補足】最終結果がキャンセルなら、途中で付いたエラー情報（error / error_type）を消し、success=false にする。
    // キャンセルをツールの失敗として集計しないため。元のイベントは変更されない。
    it('clears call errors when cancellation is the final outcome', () => {
      const event = rawEvent({
        function_name: 'shell',
        duration_ms: 1,
        status: 'cancelled',
        execution_status: 'cancelled',
        success: true,
        error: 'cancelled by user',
        error_type: ToolErrorType.UNHANDLED_EXCEPTION,
        prompt_id: 'prompt-id',
      });

      const normalized = normalizeToolCallEvent(event);

      expect(normalized.success).toBe(false);
      expect(normalized).not.toHaveProperty('error');
      expect(normalized).not.toHaveProperty('error_type');
      expect(event.error).toBe('cancelled by user');
    });

    // 【補足】空白だけでなければ、前後に空白があってもツール名はそのまま（trim しない）。
    it('preserves a nonblank function name byte-for-byte', () => {
      const event = rawEvent({
        function_name: '  padded_tool  ',
        duration_ms: 1,
        status: 'success',
        success: true,
        prompt_id: 'prompt-padded',
      });

      expect(normalizeToolCallEvent(event).function_name).toBe(
        '  padded_tool  ',
      );
    });

    // 【補足】呼び出し元が明示的に分類した error_type（EXECUTION_FAILED 等）は上書きしない。OTel には error.type（セマンティック規約のキー）としても載る。
    it('preserves an explicitly classified error type', () => {
      logToolCall(
        mockConfig,
        rawEvent({
          function_name: 'test-function',
          duration_ms: 10,
          status: 'error',
          success: false,
          error: 'classified failure',
          error_type: ToolErrorType.EXECUTION_FAILED,
          prompt_id: 'prompt-classified',
        }),
      );

      expect(QwenLogger.prototype.logToolCallEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          error_type: ToolErrorType.EXECUTION_FAILED,
          execution_status: 'unknown',
        }),
      );
      expect(mockLogger.emit.mock.calls[0][0].attributes).toMatchObject({
        error_type: ToolErrorType.EXECUTION_FAILED,
        'error.type': ToolErrorType.EXECUTION_FAILED,
      });
    });

    // 【補足】execution_status を持たない古い形式のイベントは 'unknown' として扱い、全シンクで一貫させる。
    it('normalizes a missing execution_status to unknown end-to-end', () => {
      const configWithRecording = recordingConfig();
      const event = rawEvent({
        function_name: 'legacy_tool',
        duration_ms: 42,
        status: 'success',
        success: true,
        prompt_id: 'prompt-legacy',
      });

      expect(event).not.toHaveProperty('execution_status');

      logToolCall(configWithRecording, event);

      expectExecutionMetric(configWithRecording, 'unknown');
      expect(QwenLogger.prototype.logToolCallEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          execution_status: 'unknown',
        }),
      );
    });

    // 【補足】成功・キャンセルで終わった呼び出しに残っている古いエラー情報は消し、success も status に合わせて補正する。
    it.each([
      { status: 'success' as const, expectedSuccess: true },
      { status: 'cancelled' as const, expectedSuccess: false },
    ])(
      'clears stale error fields for $status events',
      ({ status, expectedSuccess }) => {
        logToolCall(
          mockConfig,
          rawEvent({
            function_name: 'test-function',
            duration_ms: 10,
            status,
            success: !expectedSuccess,
            error: 'stale error',
            error_type: ToolErrorType.EXECUTION_FAILED,
            prompt_id: 'prompt-terminal',
          }),
        );

        const normalizedEvent = vi.mocked(QwenLogger.prototype.logToolCallEvent)
          .mock.calls[0][0];
        expect(normalizedEvent).toMatchObject({
          status,
          success: expectedSuccess,
          execution_status: 'unknown',
        });
        expect(normalizedEvent).not.toHaveProperty('error');
        expect(normalizedEvent).not.toHaveProperty('error_type');
        const attributes = mockLogger.emit.mock.calls[0][0].attributes;
        expect(attributes).not.toHaveProperty('error.message');
        expect(attributes).not.toHaveProperty('error.type');
        expect(mockMetrics.recordToolCallMetrics).toHaveBeenCalledWith(
          mockConfig,
          10,
          expect.objectContaining({ status, success: expectedSuccess }),
        );
      },
    );

    // 【補足】OTel SDK が無効でも、QwenLogger と UI 統計には正規化済みのイベントが届く。OTel ログとメトリクスは送らない。
    it('normalizes non-OTel consumers when the SDK is disabled', () => {
      vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(false);
      logToolCall(
        mockConfig,
        rawEvent({
          function_name: '',
          duration_ms: 10,
          status: 'error',
          success: true,
          prompt_id: 'prompt-no-otel',
        }),
      );

      expectQwenAndUiEvents(
        expect.objectContaining({
          function_name: 'unknown_tool',
          status: 'error',
          success: false,
          execution_status: 'unknown',
          error_type: ToolErrorType.UNKNOWN,
        }),
      );
      expect(mockLogger.emit).not.toHaveBeenCalled();
      expect(mockMetrics.recordToolCallMetrics).not.toHaveBeenCalled();
      expect(mockMetrics.recordToolExecutionMetrics).not.toHaveBeenCalled();
    });

    // 【補足】各シンク（チャット記録・QwenLogger・UI 統計・OTel ログ・2 種のメトリクス）がそれぞれ例外を投げても、
    // logToolCall() 自体は例外を出さず、残りのシンクにも必ず届くこと（1 つの失敗が他を巻き込まない＝障害の隔離）。
    // mockImplementationOnce で「1 回だけ例外を投げる」ように差し替えている。
    it('isolates every tool-call telemetry sink failure', () => {
      const chatSink = vi.fn(throwing('chat sink failed'));
      const qwenSink = vi.fn(throwing('qwen sink failed'));
      const qwenLoggerSpy = vi
        .spyOn(QwenLogger, 'getInstance')
        .mockReturnValue({
          logToolCallEvent: qwenSink,
        } as unknown as QwenLogger);
      mockUiEvent.addEvent.mockImplementationOnce(throwing('ui sink failed'));
      mockLogger.emit.mockImplementationOnce(throwing('otel sink failed'));
      mockMetrics.recordToolCallMetrics.mockImplementationOnce(
        throwing('legacy metric sink failed'),
      );
      mockMetrics.recordToolExecutionMetrics.mockImplementationOnce(
        throwing('execution metric sink failed'),
      );
      const config = recordingConfig(chatSink);
      const event = rawEvent({
        call_id: 'call-id',
        function_name: 'read_file',
        duration_ms: 1,
        status: 'success',
        execution_status: 'success',
        success: true,
        prompt_id: 'prompt-id',
      });

      expect(() => logToolCall(config, event)).not.toThrow();
      expect(mockUiEvent.addEvent).toHaveBeenCalled();
      expect(chatSink).toHaveBeenCalled();
      expect(qwenSink).toHaveBeenCalled();
      expect(mockLogger.emit).toHaveBeenCalled();
      expect(mockMetrics.recordToolCallMetrics).toHaveBeenCalled();
      expectExecutionMetric(config, 'success');
      qwenLoggerSpy.mockRestore();
    });

    // 【補足】全フィールドを持つ成功呼び出し。承認結果 ProceedOnce は decision='accept' に、
    // 編集ツールの diffStat は metadata 属性に変換される。
    it('should log a tool call with all fields', () => {
      const event = logCall({
        status: 'success',
        request: request('prompt-id-1'),
        response: response('success', {
          resultDisplay: {
            fileDiff: 'diff',
            fileName: 'file.txt',
            originalContent: 'old content',
            newContent: 'new content',
            diffStat: { ...DIFF_STAT },
          },
          contentLength: 13,
        }),
        tool: new EditTool(mockConfig),
        invocation: {} as AnyToolInvocation,
        durationMs: 100,
        outcome: ToolConfirmationOutcome.ProceedOnce,
      });

      expectToolCallLogged(
        event,
        'Tool call: test-function. Decision: accept. Success: true. Duration: 100ms.',
        {
          status: 'success',
          execution_status: 'success',
          success: true,
          decision: ToolCallDecision.ACCEPT,
          prompt_id: 'prompt-id-1',
          metadata: DIFF_STAT,
          content_length: 13,
        },
      );
      expectExecutionMetric(mockConfig, 'success');
    });

    // 【補足】利用者が承認ダイアログでキャンセルした場合は decision='reject'。実行されていないので execution_status='not_started'、error_type は UNKNOWN が補われる。
    it('should log a tool call with a reject decision', () => {
      const event = logCall({
        status: 'error',
        request: request('prompt-id-2'),
        response: response('not_started', { contentLength: undefined }),
        durationMs: 100,
        outcome: ToolConfirmationOutcome.Cancel,
      });

      expectToolCallLogged(
        event,
        'Tool call: test-function. Decision: reject. Success: false. Duration: 100ms.',
        {
          status: 'error',
          execution_status: 'not_started',
          success: false,
          decision: ToolCallDecision.REJECT,
          prompt_id: 'prompt-id-2',
          error: undefined,
          error_type: ToolErrorType.UNKNOWN,
          'error.type': ToolErrorType.UNKNOWN,
        },
      );
    });

    // 【補足】エディターで内容を修正して承認した場合は decision='modify'。
    it('should log a tool call with a modify decision', () => {
      const event = logCall({
        status: 'success',
        request: request('prompt-id-3'),
        response: response('success', { contentLength: 13 }),
        outcome: ToolConfirmationOutcome.ModifyWithEditor,
        tool: new EditTool(mockConfig),
        invocation: {} as AnyToolInvocation,
        durationMs: 100,
      });

      expectToolCallLogged(
        event,
        'Tool call: test-function. Decision: modify. Success: true. Duration: 100ms.',
        {
          status: 'success',
          execution_status: 'success',
          success: true,
          decision: ToolCallDecision.MODIFY,
          prompt_id: 'prompt-id-3',
          content_length: 13,
        },
      );
    });

    // 【補足】承認ダイアログを経ずに実行された場合は decision 属性が無く、本文にも Decision が出ない。
    it('should log a tool call without a decision', () => {
      const event = logCall({
        status: 'success',
        request: request('prompt-id-4'),
        response: response('success', { contentLength: 13 }),
        tool: new EditTool(mockConfig),
        invocation: {} as AnyToolInvocation,
        durationMs: 100,
      });

      expectToolCallLogged(
        event,
        'Tool call: test-function. Success: true. Duration: 100ms.',
        {
          status: 'success',
          execution_status: 'success',
          success: true,
          prompt_id: 'prompt-id-4',
          content_length: 13,
        },
      );
    });

    // 【補足】失敗した呼び出しでは、エラーメッセージが error と error.message の両方に載る。
    it('should log a failed tool call with an error', () => {
      const errorMessage = 'test-error';
      const event = logCall({
        status: 'error',
        request: request('prompt-id-5'),
        response: response('error', {
          error: new Error(errorMessage),
          errorType: ToolErrorType.UNKNOWN,
          contentLength: errorMessage.length,
        }),
        durationMs: 100,
      });

      expectToolCallLogged(
        event,
        'Tool call: test-function. Success: false. Duration: 100ms.',
        {
          status: 'error',
          execution_status: 'error',
          success: false,
          error: 'test-error',
          'error.message': 'test-error',
          error_type: ToolErrorType.UNKNOWN,
          'error.type': ToolErrorType.UNKNOWN,
          prompt_id: 'prompt-id-5',
          content_length: errorMessage.length,
        },
      );
    });

    // 【補足】MCP（Model Context Protocol）サーバー由来のツールは tool_type='mcp' となり、サーバー名が mcp_server_name に載る。
    it('should log a tool call with mcp_server_name for MCP tools', () => {
      const mockMcpTool = new DiscoveredMCPTool(
        {} as CallableTool,
        'mock_mcp_server',
        'mock_mcp_tool',
        'tool description',
        {
          type: 'object',
          properties: {
            arg1: { type: 'string' },
            arg2: { type: 'number' },
          },
          required: ['arg1', 'arg2'],
        },
      );

      const event = logCall({
        status: 'success',
        request: request('prompt-id', { name: 'mock_mcp_tool' }),
        response: response('success'),
        tool: mockMcpTool,
        invocation: {} as AnyToolInvocation,
        durationMs: 100,
      });

      expectToolCallLogged(
        event,
        'Tool call: mock_mcp_tool. Success: true. Duration: 100ms.',
        {
          function_name: 'mock_mcp_tool',
          status: 'success',
          execution_status: 'success',
          success: true,
          prompt_id: 'prompt-id',
          tool_type: 'mcp',
          mcp_server_name: 'mock_mcp_server',
        },
        true,
      );
    });

    // 【補足】内部用プロンプトのツール呼び出しはチャット記録に書かない（UI 統計には送る）。
    it.each(['prompt_suggestion', 'forked_query', 'speculation'])(
      'should not record to chatRecordingService when prompt_id is %s',
      (promptId) => {
        const mockRecordUiTelemetryEvent = vi.fn();
        logCall(
          {
            status: 'success',
            request: request(promptId, { args: {} }),
            response: response('success', { responseParts: [{ text: 'ok' }] }),
            tool: new EditTool(mockConfig),
            invocation: {} as AnyToolInvocation,
            durationMs: 50,
            outcome: ToolConfirmationOutcome.ProceedOnce,
          },
          recordingConfig(mockRecordUiTelemetryEvent),
        );

        expect(mockRecordUiTelemetryEvent).not.toHaveBeenCalled();
        expect(mockUiEvent.addEvent).toHaveBeenCalled();
      },
    );
  });

  // 【補足】モデルが壊れた JSON を返したことを記録するイベント。
  describe('logMalformedJsonResponse', () => {
    beforeEach(() => {
      vi.spyOn(QwenLogger.prototype, 'logMalformedJsonResponseEvent');
    });

    // 【補足】テスト名の Clearcut は Google の上流実装（gemini-cli）由来の名前で、ここでは QwenLogger への送信を指す【推測】。
    it('logs the event to Clearcut and OTEL', () => {
      const mockConfig = makeFakeConfig({ sessionId: 'test-session-id' });
      const event = new MalformedJsonResponseEvent('test-model');

      logMalformedJsonResponse(mockConfig, event);

      expect(
        QwenLogger.prototype.logMalformedJsonResponseEvent,
      ).toHaveBeenCalledWith(event);
      expectEmitted(
        'Malformed JSON response from test-model.',
        EVENT_MALFORMED_JSON_RESPONSE,
        { model: 'test-model' },
      );
    });
  });

  // 【補足】ファイル操作イベント（どのツールが・どの種類のファイルを・何行扱ったか）。OTel ログとメトリクスに送られる。
  describe('logFileOperation', () => {
    const mockConfig = cfg(TELEMETRY_GETTERS);
    const mockMetrics = { recordFileOperationMetric: vi.fn() };

    beforeEach(() => {
      vi.spyOn(metrics, 'recordFileOperationMetric').mockImplementation(
        mockMetrics.recordFileOperationMetric,
      );
    });

    // 【補足】ログには tool_name を含むが、メトリクス属性には tool_name を渡さない。
    it('should log a file operation event', () => {
      logFileOperation(
        mockConfig,
        new FileOperationEvent(
          'test-tool',
          FileOperation.READ,
          10,
          'text/plain',
          '.txt',
          'typescript',
        ),
      );

      expectEmitted('File operation: read. Lines: 10.', EVENT_FILE_OPERATION, {
        tool_name: 'test-tool',
        operation: 'read',
        lines: 10,
        mimetype: 'text/plain',
        extension: '.txt',
        programming_language: 'typescript',
      });
      expect(mockMetrics.recordFileOperationMetric).toHaveBeenCalledWith(
        mockConfig,
        {
          operation: 'read',
          lines: 10,
          mimetype: 'text/plain',
          extension: '.txt',
          programming_language: 'typescript',
        },
      );
    });
  });

  // 【補足】ツール出力がしきい値を超えて切り詰められたことを記録するイベント（コンテキストウィンドウ節約のため）。
  describe('logToolOutputTruncated', () => {
    it('should log a tool output truncated event', () => {
      logToolOutputTruncated(
        cfg(),
        new ToolOutputTruncatedEvent('prompt-id-1', {
          toolName: 'test-tool',
          originalContentLength: 1000,
          truncatedContentLength: 100,
          threshold: 500,
          lines: 10,
        }),
      );

      expectEmitted(
        'Tool output truncated for test-tool.',
        EVENT_TOOL_OUTPUT_TRUNCATED,
        {
          eventName: 'tool_output_truncated',
          prompt_id: 'prompt-id-1',
          tool_name: 'test-tool',
          original_content_length: 1000,
          truncated_content_length: 100,
          threshold: 500,
          lines: 10,
        },
      );
    });
  });

  // 【補足】describe.each で 4 種類の拡張機能（extension）イベント（install / uninstall / enable / disable）を同じ手順で検証する。
  // 各行は [テスト名, 動詞, QwenLogger のメソッド名, イベント生成関数, 対象の log 関数, 期待する本文, イベント名, 期待する属性]。
  describe.each([
    [
      'logExtensionInstall',
      'install',
      'logExtensionInstallEvent',
      () => new ExtensionInstallEvent('vscode', '0.1.0', 'git', 'success'),
      logExtensionInstallEvent,
      'Installed extension vscode',
      EVENT_EXTENSION_INSTALL,
      {
        extension_name: 'vscode',
        extension_version: '0.1.0',
        extension_source: 'git',
        status: 'success',
      },
    ],
    [
      'logExtensionUninstall',
      'uninstall',
      'logExtensionUninstallEvent',
      () => new ExtensionUninstallEvent('vscode', 'success'),
      logExtensionUninstall,
      'Uninstalled extension vscode',
      EVENT_EXTENSION_UNINSTALL,
      { extension_name: 'vscode', status: 'success' },
    ],
    [
      'logExtensionEnable',
      'enable',
      'logExtensionEnableEvent',
      () => new ExtensionEnableEvent('vscode', 'user'),
      logExtensionEnable,
      'Enabled extension vscode',
      EVENT_EXTENSION_ENABLE,
      { extension_name: 'vscode', setting_scope: 'user' },
    ],
    [
      'logExtensionDisable',
      'disable',
      'logExtensionDisableEvent',
      () => new ExtensionDisableEvent('vscode', 'user'),
      logExtensionDisable,
      'Disabled extension vscode',
      EVENT_EXTENSION_DISABLE,
      { extension_name: 'vscode', setting_scope: 'user' },
    ],
  ] as const)(
    '%s',
    (_name, verb, method, makeEvent, log, body, eventName, attributes) => {
      const mockConfig = cfg();

      beforeEach(() => {
        vi.spyOn(QwenLogger.prototype, method);
      });

      // 【補足】spyOn したメソッドを毎回リセットして、次のパラメーターのテストに履歴を持ち越さない。
      afterEach(() => {
        vi.resetAllMocks();
      });

      // 【補足】イベントがそのまま QwenLogger に渡り、OTel にも期待どおりのレコードが出ること。`event as never` はユニオン型の引数を型チェックで通すためのキャスト。
      it(`should log extension ${verb} event`, () => {
        const event = makeEvent();

        log(mockConfig, event as never);

        expect(QwenLogger.prototype[method]).toHaveBeenCalledWith(event);
        expectEmitted(body, eventName, attributes);
      });
    },
  );

  // 【補足】フック（hook: ツール実行前後などに利用者のスクリプトを実行する仕組み）の呼び出しイベント。
  // logHookCall は QwenLogger にだけ送る（OTel には送らない）ので、getInstance をモックして検証する。
  describe('logHookCall', () => {
    const mockConfig = cfg(TELEMETRY_GETTERS);
    const mockQwenLogger = { logHookCallEvent: vi.fn() };

    beforeEach(() => {
      vi.spyOn(QwenLogger, 'getInstance').mockReturnValue(
        mockQwenLogger as unknown as QwenLogger,
      );
      mockQwenLogger.logHookCallEvent.mockClear();
    });

    // 【補足】HookCallEvent のコンストラクタ引数をそのまま受け取り、イベントを作ってログに出し、QwenLogger に渡ったことを確認する。
    const expectHookLogged = (
      ...args: ConstructorParameters<typeof HookCallEvent>
    ) => {
      const event = new HookCallEvent(...args);
      logHookCall(mockConfig, event);
      expect(mockQwenLogger.logHookCallEvent).toHaveBeenCalledWith(event);
    };

    it('should log a successful hook call to QwenLogger', () =>
      expectHookLogged(
        'UserPromptSubmit',
        'command',
        'check-secrets.sh',
        { prompt: 'test prompt' },
        150,
        true,
        { output: 'success' },
        0,
        'stdout message',
        'stderr message',
      ));

    it('should log a failed hook call with error', () =>
      expectHookLogged(
        'Stop',
        'command',
        'cleanup.sh',
        { last_assistant_message: 'final message' },
        200,
        false,
        undefined,
        1,
        'stdout message',
        'stderr message',
        'Error occurred',
      ));

    // 【補足】利用統計が無効で QwenLogger が無い（getInstance が undefined）場合も例外にならないこと。
    it('should handle when QwenLogger is not available', () => {
      vi.spyOn(QwenLogger, 'getInstance').mockReturnValue(undefined);
      const event = new HookCallEvent(
        'UserPromptSubmit',
        'command',
        'test-hook.sh',
        { prompt: 'test' },
        100,
        true,
      );

      expect(() => logHookCall(mockConfig, event)).not.toThrow();
    });

    it('should log hook call with all optional fields', () =>
      expectHookLogged(
        'PreToolUse',
        'command',
        'validator.sh',
        { tool_name: 'read_file', path: '/test/file.txt' },
        250,
        true,
        { decision: 'allow', reason: 'validated' },
        0,
        'validation passed',
        '',
      ));

    it('should log hook call with minimal fields', () =>
      expectHookLogged('SessionStart', 'command', 'init.sh', {}, 10, true));

    it('should log hook call with exit code', () =>
      expectHookLogged(
        'PostToolUseFailure',
        'command',
        'error-handler.sh',
        { tool_name: 'shell' },
        50,
        false,
        undefined,
        1,
        '',
        'error output',
        'Command failed with exit code 1',
      ));

    it('should log hook call with zero exit code on success', () =>
      expectHookLogged(
        'PostToolUse',
        'command',
        'success-handler.sh',
        { tool_name: 'write_file' },
        100,
        true,
        { result: 'ok' },
        0,
        'done',
        '',
      ));

    it('should log hook call with non-zero exit code on failure', () =>
      expectHookLogged(
        'PostToolUseFailure',
        'command',
        'failure-handler.sh',
        { tool_name: 'shell' },
        75,
        false,
        undefined,
        127,
        '',
        'command not found',
        'Hook command not found',
      ));

    // 【補足】全フックイベント種別（PreToolUse 〜 PermissionRequest）でログが送られること。
    it('should log all hook event types', () => {
      const eventTypes = [
        'PreToolUse',
        'PostToolUse',
        'PostToolUseFailure',
        'Notification',
        'UserPromptSubmit',
        'SessionStart',
        'SessionEnd',
        'Stop',
        'SubagentStart',
        'SubagentStop',
        'PreCompact',
        'PermissionRequest',
      ];

      for (const eventType of eventTypes) {
        mockQwenLogger.logHookCallEvent.mockClear();
        expectHookLogged(eventType, 'command', 'test-hook.sh', {}, 100, true);
      }
    });

    // 【補足】イベントをコピーせず同一オブジェクトのまま渡すこと（toBe は参照の同一性を比較する）。
    it('should pass the exact event object to QwenLogger', () => {
      const event = new HookCallEvent(
        'PreToolUse',
        'command',
        'test-hook.sh',
        { tool_name: 'read_file' },
        100,
        true,
      );

      logHookCall(mockConfig, event);

      expect(mockQwenLogger.logHookCallEvent).toHaveBeenCalledTimes(1);
      const passedEvent = mockQwenLogger.logHookCallEvent.mock.calls[0][0];
      expect(passedEvent).toBe(event);
    });
  });

  // Phase 4b — logApiRetry: HTTP-status retry telemetry from retryWithBackoff.
  // フェーズ 4b — logApiRetry: retryWithBackoff からの HTTP ステータス起因のリトライのテレメトリ。
  // 【補足】retryWithBackoff（utils/retry.ts）が 429 などで再試行するたびに呼ばれる。
  describe('logApiRetry (Phase 4b)', () => {
    const mockQwenLogger = {
      logApiRetryEvent: vi.fn(),
    };

    beforeEach(() => {
      vi.spyOn(QwenLogger, 'getInstance').mockReturnValue(
        mockQwenLogger as unknown as QwenLogger,
      );
      mockQwenLogger.logApiRetryEvent.mockClear();
      vi.spyOn(metrics, 'recordApiRetry');
    });

    // 【補足】429（レート制限）で 2 回目の試行・1.5 秒待機のリトライイベントを作る。
    const buildEvent = (subagentName?: string) =>
      new ApiRetryEvent({
        model: 'qwen3',
        promptId: 'p-1',
        attemptNumber: 2,
        error: new Error('rate limited'),
        statusCode: 429,
        retryDelayMs: 1500,
        subagentName,
      });

    it('fans out to all 3 sinks: QwenLogger, OTel log, and metric counter', () => {
      const mockConfig = makeFakeConfig({ sessionId: 'test-session-id' });
      const event = buildEvent();
      logApiRetry(mockConfig, event);

      // 1. QwenLogger RUM
      // 1. QwenLogger の RUM（Real User Monitoring: 利用状況の計測）
      expect(mockQwenLogger.logApiRetryEvent).toHaveBeenCalledWith(event);
      // 2. OTel log signal — picked up by LogToSpanProcessor to bridge as span
      // 2. OTel ログシグナル — LogToSpanProcessor がこれを拾ってスパンとしてブリッジする
      expect(mockLogger.emit).toHaveBeenCalledTimes(1);
      const logRecord = mockLogger.emit.mock.calls[0][0];
      expect(logRecord.body).toContain('API retry attempt 2');
      expect(logRecord.body).toContain('qwen3');
      expect(logRecord.body).toContain('status 429');
      expect(logRecord.attributes['event.name']).toBe('qwen-code.api_retry');
      expect(logRecord.attributes['attempt_number']).toBe(2);
      expect(logRecord.attributes['retry_delay_ms']).toBe(1500);
      expect(logRecord.attributes['status_code']).toBe(429);
      expect(logRecord.attributes['model']).toBe('qwen3');
      // 3. Metric counter — tagged with {model}
      // 3. メトリクスのカウンター — {model} 属性付き
      expect(metrics.recordApiRetry).toHaveBeenCalledWith(mockConfig, {
        model: 'qwen3',
      });
    });

    // 【補足】サブエージェントからのリトライならその名前が subagent_name 属性に載る。
    it('propagates subagent_name when present', () => {
      const mockConfig = makeFakeConfig({ sessionId: 'test-session-id' });
      const event = buildEvent('explore-agent');
      logApiRetry(mockConfig, event);

      const logRecord = mockLogger.emit.mock.calls[0][0];
      expect(logRecord.attributes['subagent_name']).toBe('explore-agent');
    });

    // 【補足】SDK 未初期化時は OTel ログとメトリクスを省略するが、QwenLogger には送る。
    it('skips logger.emit and metric counter when SDK is not initialized (QwenLogger still called)', () => {
      vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(false);
      const mockConfig = makeFakeConfig({ sessionId: 'test-session-id' });
      const event = buildEvent();
      logApiRetry(mockConfig, event);

      expect(mockQwenLogger.logApiRetryEvent).toHaveBeenCalledWith(event);
      expect(mockLogger.emit).not.toHaveBeenCalled();
      expect(metrics.recordApiRetry).not.toHaveBeenCalled();
    });

    // 【補足】リトライも apiActivityTracker（デーモンのヘルス表示用）に数えられる。
    it('increments the api-activity retry counter for the daemon health chart', () => {
      apiActivityTracker.drain(); // isolate from other cases (global singleton) （グローバルなシングルトンなので、他のケースと切り離すため先に空にする）
      const mockConfig = makeFakeConfig({ sessionId: 'test-session-id' });
      logApiRetry(mockConfig, buildEvent());
      expect(apiActivityTracker.peek()).toEqual({ errors: 0, retries: 1 });
    });

    it('counts the retry even when the OTel SDK is not initialized', () => {
      vi.spyOn(sdk, 'isTelemetrySdkInitialized').mockReturnValue(false);
      apiActivityTracker.drain();
      logApiRetry(makeFakeConfig({ sessionId: 's' }), buildEvent());
      // The daemon health chart is independent of OTel export state.
      // デーモンのヘルス表示は OTel のエクスポート状態とは独立している。
      expect(apiActivityTracker.peek().retries).toBe(1);
    });
  });
});

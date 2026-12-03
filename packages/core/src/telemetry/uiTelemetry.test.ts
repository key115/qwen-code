/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: uiTelemetry.ts の UiTelemetryService（セッション内の利用統計を集計するサービス）のテスト。
// UiTelemetryService は loggers.ts から API 応答・API エラー・ツール呼び出しのイベントを受け取り、
// モデル別トークン数、API 遅延・エラー、ツール別の成否・ユーザー承認の内訳、スキル実行回数などを集計する。
// その結果は CLI の /stats 表示、コンテキスト残量表示、使用量履歴の永続化（usageHistoryService.ts）、
// ワークフローのターン予算（getTotalOutputTokens）などで使われる。
// 主な検証観点:
//  1. イベントごとの集計（モデル別・ツール別・サブエージェント別）
//  2. 生成速度（TTFT・生成時間・トークン/秒）の計算
//  3. セッション ID ごとの分離（他セッションのイベントが混ざらない）
//  4. セッション切り替え時の再生（replay）と snapshot/restore による巻き戻し
//  5. 再生された過去履歴を「ライブ使用量」に含めないこと
//  6. `constructor` や `__proto__` のようなプロトタイプ名と衝突するキーでも壊れないこと
// テスト冒頭のヘルパー群は、テレメトリーパイプラインが実際に渡す形のイベントを組み立てるためのもの。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getRequestExecutionIds,
  getSuccessfulRequestExecutionIds,
  MAX_TRACKED_EXECUTION_IDS,
  UiTelemetryService,
  MAIN_SOURCE,
  MAX_FAILURE_SAMPLES,
  MAX_TIMING_SAMPLES,
} from './uiTelemetry.js';
import {
  buildUsageDayTable,
  localDateKey,
} from '../services/usage-dashboard-service.js';
import {
  dedupBySessionId,
  metricsToRunUsageRecord,
} from '../services/usageHistoryService.js';
import { ToolCallDecision } from './tool-call-decision.js';
import type { ApiErrorEvent, ApiResponseEvent } from './types.js';
import { ToolCallEvent } from './types.js';
import {
  EVENT_API_ERROR,
  EVENT_API_RESPONSE,
  EVENT_TOOL_CALL,
} from './constants.js';
import type {
  CancelledToolCall,
  CompletedToolCall,
  ErroredToolCall,
  SuccessfulToolCall,
} from '../core/coreToolScheduler.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { MockTool } from '../test-utils/mock-tool.js';

// 【補足】完了済みツール呼び出し（CompletedToolCall）の偽物を作る。success が true なら成功、'cancelled' ならキャンセル、
// false ならエラーの形にする。本物は coreToolScheduler.ts がツール実行後に作るもので、ToolCallEvent の元データになる。
// MockTool（test-utils/mock-tool.ts）を使い、ツール定義と invocation も本物と同じ型で用意している。
const createFakeCompletedToolCall = (
  name: string,
  success: boolean | 'cancelled',
  duration = 100,
  outcome?: ToolConfirmationOutcome,
  error?: Error,
): CompletedToolCall => {
  const request = {
    callId: `call_${name}_${Date.now()}`,
    name,
    args: { foo: 'bar' },
    isClientInitiated: false,
    prompt_id: 'prompt-id-1',
  };
  const tool = new MockTool({ name });
  const respond = (
    response: Record<string, unknown>,
    err: Error | undefined,
    errorType: ToolErrorType | undefined,
    resultDisplay: string,
  ) => ({
    callId: request.callId,
    responseParts: [
      { functionResponse: { id: request.callId, name, response } },
    ],
    error: err,
    errorType,
    resultDisplay,
  });

  if (success === true) {
    return {
      status: 'success',
      request,
      tool,
      invocation: tool.build({ param: 'test' }),
      response: respond(
        { output: 'Success!' },
        undefined,
        undefined,
        'Success!',
      ),
      durationMs: duration,
      outcome,
    } as SuccessfulToolCall;
  } else if (success === 'cancelled') {
    return {
      status: 'cancelled',
      request,
      tool,
      invocation: tool.build({ param: 'test' }),
      response: respond(
        { error: 'Tool cancelled' },
        new Error('Tool cancelled'),
        ToolErrorType.UNKNOWN,
        'Cancelled!',
      ),
      durationMs: duration,
      outcome,
    } as CancelledToolCall;
  } else {
    return {
      status: 'error',
      request,
      tool,
      response: respond(
        { error: 'Tool failed' },
        error || new Error('Tool failed'),
        ToolErrorType.UNKNOWN,
        'Failure!',
      ),
      durationMs: duration,
      outcome,
    } as ErroredToolCall;
  }
};

// 【補足】`Parameters<typeof f>` は関数 f の引数の型をタプルとして取り出すユーティリティ型。
// これで createFakeCompletedToolCall と同じ引数を受け取り、ToolCallEvent に包んで返す。
const fakeToolEvent = (
  ...args: Parameters<typeof createFakeCompletedToolCall>
) => new ToolCallEvent(createFakeCompletedToolCall(...args));

/** A ToolCallEvent as the telemetry pipeline delivers it. （テレメトリーパイプラインが実際に届ける形の ToolCallEvent） */
// 【補足】structuredClone でクラスインスタンスを素のオブジェクトに変換し、イベント種別を示す 'event.name' キーを付ける。
// 本物の loggers.ts でも同様に 'event.name' 付きの素のオブジェクトとして addEvent() に渡される。
const toolEvent = (event: ToolCallEvent, extra: Record<string, unknown> = {}) =>
  ({
    ...structuredClone(event),
    'event.name': EVENT_TOOL_CALL,
    ...extra,
  }) as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL };

// 【補足】ToolCallEvent を経由せず、最小限のフィールドだけで自動承認・成功のツールイベントを直接作る簡易版。
const makeToolEvent = (name: string) =>
  ({
    'event.name': EVENT_TOOL_CALL,
    function_name: name,
    duration_ms: 50,
    success: true,
    decision: ToolCallDecision.AUTO_ACCEPT,
    prompt_id: 'p1',
  }) as ToolCallEvent & { 'event.name': typeof EVENT_TOOL_CALL };

/** An API response event; `tokens` is [input, output, total, cached, thoughts]. （API 応答イベント。`tokens` は [入力, 出力, 合計, キャッシュ, 推論（thoughts）] の順） */
const apiResponse = (
  model: string,
  duration_ms: number,
  [input, output, total, cached, thoughts]: number[],
  extra: Record<string, unknown> = {},
) =>
  ({
    'event.name': EVENT_API_RESPONSE,
    model,
    duration_ms,
    input_token_count: input,
    output_token_count: output,
    total_token_count: total,
    cached_content_token_count: cached,
    thoughts_token_count: thoughts,
    ...extra,
  }) as ApiResponseEvent & { 'event.name': typeof EVENT_API_RESPONSE };

// 【補足】よく使う固定値の API 応答（gemini-2.5-pro、500ms、入力 10・出力 20・合計 30・キャッシュ 5・推論 2）。
const proResponse = () =>
  apiResponse('gemini-2.5-pro', 500, [10, 20, 30, 5, 2]);

const makeApiEvent = (
  model: string,
  inputTokens: number,
  extra?: Record<string, unknown>,
) => apiResponse(model, 100, [inputTokens, 10, inputTokens + 10, 0, 0], extra);

// 【補足】API エラーイベント（モデル呼び出しの失敗）を作る。
const apiError = (
  model: string,
  duration_ms: number,
  error_message: string,
  extra: Record<string, unknown> = {},
) =>
  ({
    'event.name': EVENT_API_ERROR,
    model,
    duration_ms,
    error_message,
    ...extra,
  }) as ApiErrorEvent & { 'event.name': typeof EVENT_API_ERROR };

// 【補足】ユーザー承認の内訳（承認 ACCEPT／拒否 REJECT／修正 MODIFY／自動承認 AUTO_ACCEPT）の期待値を作る。既定は全部 0。
// `[ToolCallDecision.ACCEPT]: 0` は計算プロパティ名（computed property）で、列挙値をキーに使う書き方。
const decisions = (overrides: Record<string, number> = {}) => ({
  [ToolCallDecision.ACCEPT]: 0,
  [ToolCallDecision.REJECT]: 0,
  [ToolCallDecision.MODIFY]: 0,
  [ToolCallDecision.AUTO_ACCEPT]: 0,
  ...overrides,
});

// 【補足】スキル実行の集計（合計・成功・失敗・名前別）の期待値を作る。
const skillTotals = (
  totalCalls: number,
  totalSuccess: number,
  totalFail: number,
  byName: Record<string, unknown> = {},
) => ({ totalCalls, totalSuccess, totalFail, byName });

/** Expected model entry when every call came from the main agent. （すべての呼び出しがメインエージェント由来のときに期待されるモデル別エントリ） */
// 【補足】bySource はサブエージェント別の内訳。メインだけなら MAIN_SOURCE キーに全体と同じ値が入る。
const mainOnly = (
  [totalRequests, totalErrors, totalLatencyMs]: number[],
  [prompt, candidates, total, cached, thoughts]: number[],
  errorLatencyMs?: number,
) => {
  const aggregate = {
    api: {
      totalRequests,
      totalErrors,
      totalLatencyMs,
      ...(errorLatencyMs === undefined
        ? {}
        : { totalErrorLatencyMs: errorLatencyMs }),
    },
    tokens: { prompt, candidates, total, cached, thoughts },
  };
  return { ...aggregate, bySource: { [MAIN_SOURCE]: aggregate } };
};

// 【補足】UiTelemetryService の基本機能のテスト群。beforeEach で毎回新しいインスタンスを作り、テスト間で状態を共有しない。
describe('UiTelemetryService', () => {
  let service: UiTelemetryService;
  const addToolCall = (
    ...args: Parameters<typeof createFakeCompletedToolCall>
  ) => service.addEvent(toolEvent(fakeToolEvent(...args)));

  beforeEach(() => {
    service = new UiTelemetryService();
  });

  it('should have correct initial metrics', () => {
    const metrics = service.getMetrics();
    expect(metrics).toEqual({
      models: {},
      tools: {
        totalCalls: 0,
        totalSuccess: 0,
        totalFail: 0,
        totalDurationMs: 0,
        totalDecisions: decisions(),
        byName: {},
      },
      files: {
        totalLinesAdded: 0,
        totalLinesRemoved: 0,
      },
      skills: skillTotals(0, 0, 0),
    });
    expect(service.getLastPromptTokenCount()).toBe(0);
  });

  // 【補足】UiTelemetryService は EventEmitter を継承しており、集計が変わると 'update' イベントを発行する。
  // CLI の UI（React/Ink）はこれを購読して /stats 表示などを再描画するため、発行されることが重要。
  it('should emit an update event when an event is added', () => {
    const spy = vi.fn();
    service.on('update', spy);

    service.addEvent(proResponse());

    expect(spy).toHaveBeenCalledOnce();
    const { metrics, lastPromptTokenCount } = spy.mock.calls[0][0];
    expect(metrics).toBeDefined();
    expect(lastPromptTokenCount).toBe(0);
  });

  // 【補足】リスナーには集計結果だけでなく、きっかけとなったイベント自体（同一参照）も渡されることを確認。
  it('passes the added event to update listeners', () => {
    const spy = vi.fn();
    service.on('update', spy);
    const event = proResponse();

    service.addEvent(event);

    expect(spy.mock.calls[0][0].event).toBe(event);
  });

  describe('API Response Event Processing', () => {
    // 【補足】入力トークン 0 でキャッシュ 200 を報告するプロバイダーがある。セッション別の statsModels（/stats 用）では
    // キャッシュ分を入力として補う（100 + 200 = 300）が、通常の models やグローバル集計は報告値どおり（100）のままであることを確認。
    it('applies cached-input fallback per session event without changing global metrics', () => {
      const sessionId = 'session-mixed-cache';
      const add = (tokens: number[]) =>
        service.addEvent(apiResponse('qwen', 1, tokens), sessionId);

      add([100, 20, 120, 80, 0]);
      add([0, 20, 220, 200, 0]);

      expect(
        service.getMetricsForSession(sessionId).models['qwen'].tokens.prompt,
      ).toBe(100);
      expect(
        service.getMetricsForSession(sessionId).statsModels?.['qwen'].tokens
          .prompt,
      ).toBe(300);
      expect(service.getMetrics().models['qwen'].tokens.prompt).toBe(100);
    });

    it('should process a single ApiResponseEvent', () => {
      service.addEvent(proResponse());

      expect(service.getMetrics().models['gemini-2.5-pro']).toEqual(
        mainOnly([1, 0, 500], [10, 20, 30, 5, 2]),
      );
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should aggregate multiple ApiResponseEvents for the same model', () => {
      service.addEvent(proResponse());
      service.addEvent(apiResponse('gemini-2.5-pro', 600, [15, 25, 40, 10, 4]));

      expect(service.getMetrics().models['gemini-2.5-pro']).toEqual(
        mainOnly([2, 0, 1100], [25, 45, 70, 15, 6]),
      );
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should handle ApiResponseEvents for different models', () => {
      service.addEvent(proResponse());
      service.addEvent(
        apiResponse('gemini-2.5-flash', 1000, [100, 200, 300, 50, 20]),
      );

      const metrics = service.getMetrics();
      expect(metrics.models['gemini-2.5-pro']).toBeDefined();
      expect(metrics.models['gemini-2.5-flash']).toBeDefined();
      expect(metrics.models['gemini-2.5-pro'].api.totalRequests).toBe(1);
      expect(metrics.models['gemini-2.5-flash'].api.totalRequests).toBe(1);
      expect(service.getLastPromptTokenCount()).toBe(0);
    });
  });

  // 【補足】課金対象の出力トークン（billableOutputTokens）の計算。プロバイダーによって「出力トークン数に推論トークンが
  // 含まれるか」の慣習が違う。OpenAI 系・Qwen OAuth は出力に推論を含む（150,000 のまま）が、Gemini（と認証種別不明）は
  // 推論を別報告するので出力 + 推論（150,000 + 120,000 = 270,000）が課金対象になる。合計（total）が欠けている場合の挙動を検証する。
  describe('Per-event billable output', () => {
    it.each([
      { auth: 'openai', output: 150_000 },
      { auth: 'openai-responses', output: 150_000 },
      { auth: 'qwen-oauth', output: 150_000 },
      { auth: 'gemini', output: 270_000 },
      { auth: undefined, output: 270_000 },
    ])(
      'uses the $auth convention when total is missing',
      ({ auth, output }) => {
        service.addEvent(
          apiResponse('model', 1, [100_000, 150_000, 0, 0, 120_000], {
            auth_type: auth,
            subagent_name: 'researcher',
          }),
          'session-a',
        );
        for (const metrics of [
          service.getMetrics(),
          service.getMetricsForSession('session-a'),
        ]) {
          expect(metrics.billableOutputTokens?.['model']).toEqual({
            total: output,
            bySource: { researcher: output },
          });
          expect(metrics.models['model'].tokens).toEqual({
            prompt: 100_000,
            candidates: 150_000,
            total: 0,
            cached: 0,
            thoughts: 120_000,
          });
        }
      },
    );

    // 【補足】課金集計が (1) snapshot/restore で正しく巻き戻る（参照共有ではなくコピー）、(2) セッション間で混ざらない、
    // (3) resetSession/reset でクリアされる、ことを確認。subagent_name に '__proto__' を使い、
    // プロトタイプ汚染を起こさない辞書（Object.create(null)）が restore 後も維持されることも見ている。
    it('clones billing on rollback, isolates sessions, and resets it with usage', () => {
      const response = apiResponse('model', 1, [10, 20, 30, 0, 5], {
        auth_type: 'openai',
        subagent_name: '__proto__',
      });
      service.addEvent(response, 'session-a');
      const snapshot = service.snapshotForReplay('session-a');
      service.addEvent(response, 'session-a');
      service.addEvent(response, 'session-b');
      expect(snapshot.metrics.billableOutputTokens?.['model'].total).toBe(20);
      service.restoreFromReplaySnapshot(snapshot);
      service.addEvent(response, 'session-a');
      const billable =
        service.getMetricsForSession('session-a').billableOutputTokens?.[
          'model'
        ];
      expect(billable?.total).toBe(40);
      expect(billable?.bySource['__proto__']).toBe(40);
      expect(Object.getPrototypeOf(billable!.bySource)).toBeNull();
      expect(
        service.getMetricsForSession('session-b').billableOutputTokens?.[
          'model'
        ].total,
      ).toBe(20);
      expect(
        snapshot.sessionMetrics?.billableOutputTokens?.['model'].total,
      ).toBe(20);
      service.resetSession('session-a');
      expect(
        service.getMetricsForSession('session-a').billableOutputTokens,
      ).toBeUndefined();
      service.addEvent(response, 'session-a');
      expect(
        service.getMetricsForSession('session-a').billableOutputTokens?.[
          'model'
        ].total,
      ).toBe(20);
      service.reset();
      expect(service.getMetrics().billableOutputTokens).toBeUndefined();
    });
  });

  // 【補足】生成速度の指標のテスト。TTFT（time to first token: 最初のトークンが届くまでの時間）、生成時間、
  // 出力トークン/秒を集計する。prompt_id が内部用（ユーザーの問い合わせ以外）のイベントや計測値の無いイベントは除外される。
  describe('Generation Timing Metrics', () => {
    const timedResponse = (overrides: Partial<ApiResponseEvent> = {}) =>
      apiResponse('qwen3-coder', 500, [10, 20, 30, 0, 0], {
        prompt_id: 'user-query',
        ttft_ms: 100,
        generation_ms: 400,
        ...overrides,
      });

    // 【補足】計測付きの応答 2 件の合計値（TTFT・生成時間・出力トークン）と、最後の 1 件（last）が保持されることを確認。
    it('aggregates timed streaming responses and keeps the latest sample', () => {
      service.addEvent(timedResponse());
      service.addEvent(
        timedResponse({
          model: 'qwen-plus',
          duration_ms: 800,
          ttft_ms: 200,
          generation_ms: 600,
          output_token_count: 30,
        }),
      );

      expect(service.getMetrics().generation).toEqual({
        timedRequests: 2,
        totalTtftMs: 300,
        totalGenerationDurationMs: 1000,
        totalThroughputOutputTokens: 50,
        totalTimedGenerationDurationMs: 1000,
        totalOutputSpeedTokens: 50,
        totalOutputSpeedDurationMs: 1300,
        last: {
          model: 'qwen-plus',
          ttftMs: 200,
          generationDurationMs: 600,
          outputTokens: 30,
        },
      });
    });

    // 【補足】TTFT が無い応答や、内部用の prompt_id（例: 'prompt_suggestion'＝入力候補の生成）は速度計測の対象外。
    it('does not create samples for missing TTFT or internal prompts', () => {
      service.addEvent(timedResponse({ ttft_ms: undefined }));
      service.addEvent(timedResponse({ prompt_id: 'prompt_suggestion' }));

      expect(service.getMetrics().generation).toBeUndefined();
    });

    // 【補足】生成時間はイベントの generation_ms を使う。0 のような極端に短い値はトークン/秒の計算からは外れるが、
    // TTFT＋生成時間による「出力速度」側には含まれる。
    it('measures generation time from generation_ms when the event has it', () => {
      service.addEvent(timedResponse({ generation_ms: 300 }));
      service.addEvent(timedResponse({ generation_ms: 0 }));

      expect(service.getMetrics().generation).toEqual({
        timedRequests: 2,
        totalTtftMs: 200,
        totalGenerationDurationMs: 300,
        totalThroughputOutputTokens: 20,
        totalTimedGenerationDurationMs: 300,
        totalOutputSpeedTokens: 40,
        totalOutputSpeedDurationMs: 500,
        last: {
          model: 'qwen3-coder',
          ttftMs: 100,
          generationDurationMs: 0,
          outputTokens: 20,
        },
      });
    });

    // 【補足】モデル別の生成速度は /stats 用の statsModels にだけ集計され、通常の models には入らないことを確認。
    it('aggregates generation per model for the stats route only', () => {
      const add = (overrides: Partial<ApiResponseEvent>) =>
        service.addEvent(timedResponse(overrides), 'session-a');
      add({ generation_ms: 200 });
      add({ ttft_ms: 50, generation_ms: 100, output_token_count: 10 });
      add({ model: 'qwen-plus', ttft_ms: 300, generation_ms: 0 });
      add({ model: 'qwen-plus', prompt_id: 'prompt_suggestion' });

      const metrics = service.getMetricsForSession('session-a');
      expect(metrics.statsModels?.['qwen3-coder'].generation).toEqual({
        timedRequests: 2,
        totalTtftMs: 150,
        totalGenerationDurationMs: 300,
        totalThroughputOutputTokens: 30,
        totalTimedGenerationDurationMs: 300,
        totalOutputSpeedTokens: 30,
        totalOutputSpeedDurationMs: 450,
      });
      expect(metrics.statsModels?.['qwen-plus'].generation).toEqual({
        timedRequests: 1,
        totalTtftMs: 300,
        totalGenerationDurationMs: 0,
        totalThroughputOutputTokens: 0,
        totalTimedGenerationDurationMs: 0,
        totalOutputSpeedTokens: 20,
        totalOutputSpeedDurationMs: 300,
      });
      expect(metrics.models['qwen3-coder']).not.toHaveProperty('generation');
    });

    // 【補足】モデル別に時系列のサンプル（timingSamples）を上限 MAX_TIMING_SAMPLES 件まで保持し、超えたら古いものから捨てることを確認。
    // vi.useFakeTimers() で現在時刻を 9000 に固定し、時刻が解析できないイベントは現在時刻で記録されることも見ている。
    it('keeps a capped per-model timeline of timed responses', () => {
      vi.useFakeTimers();
      vi.setSystemTime(9_000);
      try {
        const add = (overrides: Partial<ApiResponseEvent>) =>
          service.addEvent(timedResponse(overrides), 'session-a');
        add({ 'event.timestamp': '2026-11-02T00:00:01.000Z' });
        add({
          'event.timestamp': '2026-11-02T00:00:02.000Z',
          subagent_name: 'explorer',
          generation_ms: 50,
        });
        // Untimed, internal and timestamp-less events.
        // 計測値なし・内部用・タイムスタンプが不正なイベント。
        add({ ttft_ms: undefined });
        add({ prompt_id: 'prompt_suggestion' });
        add({ 'event.timestamp': 'not a date', model: 'qwen-plus' });
        // Without a session id the stats route has no model buckets.
        // セッション ID が無いと、/stats 用のモデル別バケットは作られない。
        service.addEvent(timedResponse());

        const metrics = service.getMetricsForSession('session-a');
        expect(metrics.statsModels?.['qwen3-coder'].timingSamples).toEqual([
          {
            at: Date.parse('2026-11-02T00:00:01.000Z'),
            ttftMs: 100,
            generationMs: 400,
            outputTokens: 20,
          },
          {
            at: Date.parse('2026-11-02T00:00:02.000Z'),
            ttftMs: 100,
            generationMs: 50,
            outputTokens: 20,
            source: 'explorer',
          },
        ]);
        expect(metrics.statsModels?.['qwen-plus'].timingSamples).toEqual([
          { at: 9_000, ttftMs: 100, generationMs: 400, outputTokens: 20 },
        ]);
        expect(metrics.models['qwen3-coder']).not.toHaveProperty(
          'timingSamples',
        );

        for (let i = 0; i < MAX_TIMING_SAMPLES + 5; i++) {
          add({ output_token_count: i });
        }
        const samples =
          service.getMetricsForSession('session-a').statsModels?.['qwen3-coder']
            .timingSamples ?? [];
        expect(samples).toHaveLength(MAX_TIMING_SAMPLES);
        expect(samples[0]?.outputTokens).toBe(5);
        expect(samples.at(-1)?.outputTokens).toBe(MAX_TIMING_SAMPLES + 4);
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】API の失敗を「HTTP ステータスコード → 無ければエラー種別 → どちらも無ければ 'unknown'」の優先順で分類し、
    // モデル別に件数（byKind）と直近の失敗リスト（recent、上限 MAX_FAILURE_SAMPLES）を保持することを確認。
    // '__proto__' という種別名でもプロトタイプ汚染が起きないこと（byKind のプロトタイプが null）も検証している。
    it('records failures per model by status code, then error type', () => {
      const fail = (extra: Record<string, unknown>) =>
        service.addEvent(
          apiError('qwen3-coder', 10, 'boom', {
            'event.timestamp': '2026-11-02T00:00:03.000Z',
            ...extra,
          }),
          'session-a',
        );
      fail({ status_code: 429 });
      fail({ status_code: 429, subagent_name: 'explorer' });
      fail({ error_type: 'TimeoutError' });
      fail({ status_code: '', error_type: '__proto__' });
      fail({});

      const model =
        service.getMetricsForSession('session-a').statsModels?.['qwen3-coder'];
      expect(model?.api.totalErrors).toBe(5);
      expect({ ...model?.failures?.byKind }).toEqual({
        '429': 2,
        TimeoutError: 1,
        ['__proto__']: 1,
        unknown: 1,
      });
      expect(Object.getPrototypeOf(model?.failures?.byKind)).toBeNull();
      expect(model?.failures?.recent.map((f) => [f.kind, f.source])).toEqual([
        ['429', undefined],
        ['429', 'explorer'],
        ['TimeoutError', undefined],
        ['__proto__', undefined],
        ['unknown', undefined],
      ]);
      expect(model?.failures?.recent[0]?.at).toBe(
        Date.parse('2026-11-02T00:00:03.000Z'),
      );

      for (let i = 0; i < MAX_FAILURE_SAMPLES; i++) fail({ status_code: 500 });
      const failures =
        service.getMetricsForSession('session-a').statsModels?.['qwen3-coder']
          .failures;
      expect(failures?.recent).toHaveLength(MAX_FAILURE_SAMPLES);
      expect(failures?.byKind['500']).toBe(MAX_FAILURE_SAMPLES);
      expect(failures?.byKind['429']).toBe(2);
    });

    // 【補足】structuredClone などでコピーするとプロトタイプが復活しうるので、restore 後も null のままであることを確認。
    it('keeps failure kinds prototype-free after snapshot restore', () => {
      service.addEvent(
        apiError('qwen3-coder', 10, 'boom', { status_code: 503 }),
        'session-a',
      );
      service.restoreFromReplaySnapshot(service.snapshotForReplay('session-a'));

      const byKind =
        service.getMetricsForSession('session-a').statsModels?.['qwen3-coder']
          .failures?.byKind;
      expect(byKind?.['503']).toBe(1);
      expect(Object.getPrototypeOf(byKind)).toBeNull();
    });

    // 【補足】generation_ms の無いイベントは速度計測に含めないが、トークン数の集計には通常どおり含める。
    it('leaves events recorded without generation_ms out of timing', () => {
      service.addEvent(
        timedResponse({ ttft_ms: 1_500, generation_ms: undefined }),
      );

      expect(service.getMetrics().generation).toBeUndefined();
      expect(service.getMetrics().models['qwen3-coder'].tokens.candidates).toBe(
        20,
      );
    });

    // 【補足】出力速度（totalOutputSpeedTokens / totalOutputSpeedDurationMs）は TTFT＋生成時間で計算するので、
    // 生成時間が短い（0ms や 99ms）リクエストも含めて数えることを確認。
    it('counts every timed request towards output speed, short windows included', () => {
      service.addEvent(
        timedResponse({ generation_ms: 0, output_token_count: 95 }),
      );
      service.addEvent(
        timedResponse({ generation_ms: 99, output_token_count: 10 }),
      );

      // TTFT keeps the time of a burst above zero: 105 tokens over 299 ms.
      // The legacy generation-window sums still leave both windows out.
      // TTFT を含めることで、一気に届いた出力（バースト）でも時間が 0 にならない: 105 トークン / 299 ms。
      // 一方、従来の「生成時間ウィンドウ」の合計は、短すぎる両ウィンドウを引き続き除外する。
      expect(service.getMetrics().generation).toMatchObject({
        timedRequests: 2,
        totalTtftMs: 200,
        totalGenerationDurationMs: 0,
        totalThroughputOutputTokens: 0,
        totalTimedGenerationDurationMs: 99,
        totalOutputSpeedTokens: 105,
        totalOutputSpeedDurationMs: 299,
        last: { generationDurationMs: 99, outputTokens: 10 },
      });
    });

    // 【補足】出力トークン 0 のリクエストは速度計算の分子・分母のどちらにも入れない（入れると速度が不当に下がる）。
    it('keeps requests without reported output tokens out of output speed', () => {
      service.addEvent(
        timedResponse({ generation_ms: 900, output_token_count: 100 }),
      );
      service.addEvent(
        timedResponse({
          ttft_ms: 2_000,
          generation_ms: 1_000,
          output_token_count: 0,
        }),
      );

      // Both count towards TTFT and generation time; only the first has a
      // rate, so output speed stays 100 tokens over 1 s.
      // どちらも TTFT と生成時間には数えられるが、レートを持つのは 1 件目だけなので、
      // 出力速度は 100 トークン / 1 秒のままになる。
      expect(service.getMetrics().generation).toMatchObject({
        timedRequests: 2,
        totalTtftMs: 2_100,
        totalTimedGenerationDurationMs: 1_900,
        totalOutputSpeedTokens: 100,
        totalOutputSpeedDurationMs: 1_000,
      });
    });

    it('counts reasoning reported apart from the output in output speed', () => {
      // Gemini reports 800 hidden reasoning tokens apart from 200 visible
      // ones; the 8 s before the first visible output went to the reasoning.
      // Gemini は、見える出力 200 トークンとは別に、隠れた推論（reasoning）トークン 800 を報告する。
      // 最初の可視出力までの 8 秒は推論に費やされた時間。
      // 【補足】そのため出力速度は推論込みの 1000 トークン / (8 秒 + 2 秒) で計算されることを確認する。
      service.addEvent(
        apiResponse('gemini-2.5-pro', 10_000, [10, 200, 1_010, 0, 800], {
          auth_type: 'gemini',
          prompt_id: 'user-query',
          ttft_ms: 8_000,
          generation_ms: 2_000,
        }),
        'session-a',
      );

      const metrics = service.getMetricsForSession('session-a');
      expect(metrics.generation).toMatchObject({
        totalGenerationDurationMs: 2_000,
        totalThroughputOutputTokens: 200,
        totalOutputSpeedTokens: 1_000,
        totalOutputSpeedDurationMs: 10_000,
        last: { outputTokens: 1_000 },
      });
      expect(
        metrics.statsModels?.['gemini-2.5-pro'].timingSamples?.[0]
          ?.outputTokens,
      ).toBe(1_000);
    });

    // 【補足】生成速度の集計もセッションごとに分離されていること。
    it('keeps generation metrics isolated per session', () => {
      service.addEvent(timedResponse(), 'session-a');
      service.addEvent(
        timedResponse({ model: 'qwen-plus', ttft_ms: 250 }),
        'session-b',
      );

      expect(
        service.getMetricsForSession('session-a').generation?.last?.model,
      ).toBe('qwen3-coder');
      expect(
        service.getMetricsForSession('session-b').generation?.last?.model,
      ).toBe('qwen-plus');
    });

    // 【補足】reset() で生成速度の集計も消えること。
    it('clears generation metrics when the service resets', () => {
      service.addEvent(timedResponse());
      expect(service.getMetrics().generation).toBeDefined();

      service.reset();

      expect(service.getMetrics().generation).toBeUndefined();
    });
  });

  // 【補足】API エラーは「リクエスト数・エラー数・遅延」に計上され、トークンは増えない。
  // エラー時の遅延は totalErrorLatencyMs にも別途記録される。
  describe('API Error Event Processing', () => {
    it('should process a single ApiErrorEvent', () => {
      service.addEvent(apiError('gemini-2.5-pro', 300, 'Something went wrong'));

      expect(service.getMetrics().models['gemini-2.5-pro']).toEqual(
        mainOnly([1, 1, 300], [0, 0, 0, 0, 0], 300),
      );
    });

    it('should aggregate ApiErrorEvents and ApiResponseEvents', () => {
      service.addEvent(proResponse());
      service.addEvent(apiError('gemini-2.5-pro', 300, 'Something went wrong'));

      expect(service.getMetrics().models['gemini-2.5-pro']).toEqual(
        mainOnly([2, 1, 800], [10, 20, 30, 5, 2], 300),
      );
    });
  });

  // 【補足】サブエージェント（メインエージェントから委譲されて動く子エージェント）ごとの内訳（bySource）のテスト。
  // イベントの subagent_name が無ければメイン（MAIN_SOURCE）、あればその名前のバケットに計上される。
  // さらに同名のサブエージェントが複数回起動された場合に備え、実行 ID（invocation id）単位の記録も検証する。
  describe('Subagent Source Attribution', () => {
    const SID = '11111111-1111-1111-1111-111111111111';

    it('attributes API calls without subagent_name to MAIN_SOURCE', () => {
      service.addEvent(apiResponse('glm-5', 100, [10, 5, 15, 0, 0]));

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(Object.keys(modelMetrics.bySource)).toEqual([MAIN_SOURCE]);
      expect(modelMetrics.bySource[MAIN_SOURCE].api.totalRequests).toBe(1);
      expect(modelMetrics.api.totalRequests).toBe(1);
    });

    it('splits a single model between main and a subagent', () => {
      service.addEvent(apiResponse('glm-5', 200, [100, 50, 150, 20, 0]));
      service.addEvent(
        apiResponse('glm-5', 80, [40, 10, 50, 0, 0], {
          subagent_name: 'echoer',
        }),
      );

      const modelMetrics = service.getMetrics().models['glm-5'];
      // Aggregate spans both main and subagent calls
      // モデル全体の集計には、メインとサブエージェント両方の呼び出しが含まれる
      expect(modelMetrics.api.totalRequests).toBe(2);
      expect(modelMetrics.api.totalLatencyMs).toBe(280);
      expect(modelMetrics.tokens.prompt).toBe(140);
      expect(modelMetrics.tokens.total).toBe(200);
      // Per-source breakdown isolates each contributor
      // 呼び出し元（source）別の内訳では、それぞれの寄与が分離される
      expect(new Set(Object.keys(modelMetrics.bySource))).toEqual(
        new Set([MAIN_SOURCE, 'echoer']),
      );
      expect(modelMetrics.bySource[MAIN_SOURCE].api.totalRequests).toBe(1);
      expect(modelMetrics.bySource[MAIN_SOURCE].tokens.prompt).toBe(100);
      expect(modelMetrics.bySource['echoer'].api.totalRequests).toBe(1);
      expect(modelMetrics.bySource['echoer'].tokens.prompt).toBe(40);
    });

    it('splits two subagents sharing a model into distinct source buckets', () => {
      const makeEvent = (subagent_name: string, duration: number) =>
        apiResponse('glm-5', duration, [10, 5, 15, 0, 0], { subagent_name });

      service.addEvent(makeEvent('alpha', 50));
      service.addEvent(makeEvent('bravo', 70));

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(modelMetrics.api.totalRequests).toBe(2);
      expect(Object.keys(modelMetrics.bySource).sort()).toEqual([
        'alpha',
        'bravo',
      ]);
      expect(modelMetrics.bySource['alpha'].api.totalRequests).toBe(1);
      expect(modelMetrics.bySource['bravo'].api.totalRequests).toBe(1);
      // Main bucket should NOT be created when no main-origin event arrived
      // メイン由来のイベントが来ていないなら、メインのバケットは作られてはならない
      expect(modelMetrics.bySource[MAIN_SOURCE]).toBeUndefined();
    });

    // 【補足】同じ名前のサブエージェントが 2 回起動された場合、bySource（名前別）では合算（100）しつつ、
    // セッション別の sourceMetrics では実行 ID（subagent_id）ごとに分けて記録（40 と 60）する。
    // sourceMeta にはタスク名と種別が残る。sourceMetrics はセッション単位でだけ保持され、グローバルには無い。
    it('preserves name buckets and records metrics by invocation id', () => {
      const makeEvent = (subagent_id: string, prompt: number) =>
        apiResponse('glm-5', 10, [prompt, 0, prompt, 0, 0], {
          subagent_name: 'general-purpose',
          subagent_id,
          subagent_type: 'general-purpose',
          subagent_task_name: 'query weather',
        });

      service.addEvent(makeEvent('id-1', 40), SID);
      service.addEvent(makeEvent('id-2', 60), SID);

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(Object.keys(modelMetrics.bySource)).toEqual(['general-purpose']);
      expect(modelMetrics.bySource['general-purpose'].tokens.prompt).toBe(100);
      expect(service.getMetrics().sourceMetrics).toBeUndefined();
      const sessionMetrics = service.getMetricsForSession(SID);
      expect(sessionMetrics.sourceMetrics?.['id-1'].tokens.prompt).toBe(40);
      expect(sessionMetrics.sourceMetrics?.['id-2'].tokens.prompt).toBe(60);
      expect(sessionMetrics.sourceMeta).toEqual({
        'id-1': { name: 'query weather', type: 'general-purpose' },
        'id-2': { name: 'query weather', type: 'general-purpose' },
      });
    });

    // 【補足】実行 ID が 'constructor' でも、snapshot/restore 後に辞書のプロトタイプが null のままであることを確認。
    it('keeps invocation maps prototype-free after snapshot restore', () => {
      const sessionId = 'session-snapshot';
      const event = apiResponse('qwen', 1, [1, 0, 1, 0, 0], {
        subagent_id: 'constructor',
        subagent_type: 'Explore',
        subagent_task_name: 'inspect',
      });

      service.addEvent(event, sessionId);
      const snapshot = service.snapshotForReplay(sessionId);
      service.restoreFromReplaySnapshot(snapshot);
      service.addEvent(event, sessionId);

      const metrics = service.getMetricsForSession(sessionId);
      expect(metrics.sourceMetrics?.['constructor'].tokens.prompt).toBe(2);
      expect(Object.getPrototypeOf(metrics.sourceMetrics)).toBeNull();
      expect(Object.getPrototypeOf(metrics.sourceMeta)).toBeNull();
      expect(Object.getPrototypeOf(metrics.statsModels)).toBeNull();
    });

    // 【補足】モデル名が Object.prototype のメンバー名と同じでも、コピー（snapshot）と restore を経て集計が壊れないことを、
    // 4 つの名前それぞれで確認する（it.each はパラメータ化テスト。JUnit の @ParameterizedTest に相当）。
    it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
      'preserves model %s after cloning and replay restore',
      (modelName) => {
        const service = new UiTelemetryService();
        const event = apiResponse(modelName, 10, [100, 20, 120, 0, 0]);
        service.addEvent(event, 'session-a');
        const snapshot = service.snapshotForReplay('session-a');
        service.addEvent(event, 'session-a');

        expect(
          service.getMetricsForSession('session-a').models[modelName],
        ).toMatchObject({
          api: { totalRequests: 2 },
          tokens: { prompt: 200, candidates: 40, total: 240 },
        });
        expect(Object.getPrototypeOf(snapshot.metrics.models)).toBeNull();

        service.restoreFromReplaySnapshot(snapshot);
        service.addEvent(event, 'session-a');

        expect(
          service.getMetricsForSession('session-a').models[modelName],
        ).toMatchObject({
          api: { totalRequests: 2 },
          tokens: { prompt: 200, candidates: 40, total: 240 },
        });
        expect(
          Object.getPrototypeOf(
            service.getMetricsForSession('session-a').models,
          ),
        ).toBeNull();
        expect(service.getLiveMetrics().models[modelName].tokens.total).toBe(
          240,
        );
      },
    );

    // 【補足】subagent_id を持たない古い形式のイベントでは、prompt_id（`<セッションID>#<サブエージェントID>#<ラウンド番号>`）
    // から実行 ID を推定する。古いログを再生したときにも実行 ID 別の内訳を復元できるようにするため。
    it('restores legacy invocation ids from session-scoped prompt ids', () => {
      const addResponse = (
        subagentId: string,
        round: number,
        prompt: number,
        subagentName = 'general-purpose',
      ) =>
        service.addEvent(
          apiResponse('glm-5', 10, [prompt, 0, prompt, 0, 0], {
            prompt_id: `${SID}#${subagentId}#${round}`,
            subagent_name: subagentName,
          }),
          SID,
        );

      addResponse('general-purpose-a83536b9', 1, 40);
      addResponse('general-purpose-a83536b9', 2, 60);
      addResponse('Explore-8384d783', 1, 20, 'query weather');
      service.addEvent(
        apiError('glm-5', 10, 'boom', {
          prompt_id: `${SID}#Explore-8384d783#2`,
          subagent_name: 'query weather',
        }),
        SID,
      );

      const metrics = service.getMetricsForSession(SID);
      expect(metrics.sourceMetrics?.['general-purpose-a83536b9']).toMatchObject(
        {
          api: { totalRequests: 2, totalErrors: 0 },
          tokens: { prompt: 100, total: 100 },
        },
      );
      expect(metrics.sourceMetrics?.['Explore-8384d783']).toMatchObject({
        api: { totalRequests: 2, totalErrors: 1 },
        tokens: { prompt: 20, total: 20 },
      });
      expect(metrics.sourceMeta).toEqual({
        'general-purpose-a83536b9': {
          name: 'general-purpose',
          type: 'general-purpose',
        },
        'Explore-8384d783': {
          name: 'query weather',
          type: 'query weather',
        },
      });
      expect(service.getMetrics().sourceMetrics).toBeUndefined();
    });

    // 【補足】subagent_id が明示されていれば、prompt_id からの推定よりそちらを優先する。
    it('prefers an explicit invocation id over the legacy prompt id', () => {
      service.addEvent(
        apiResponse('glm-5', 10, [40, 0, 40, 0, 0], {
          prompt_id: `${SID}#legacy-id#1`,
          subagent_name: 'general-purpose',
          subagent_id: 'explicit-id',
        }),
        SID,
      );

      expect(
        Object.keys(service.getMetricsForSession(SID).sourceMetrics ?? {}),
      ).toEqual(['explicit-id']);
    });

    // 【補足】prompt_id から実行 ID を推定してはいけないケース: subagent_name が無い、別セッションの ID、
    // ID 部分が空、ラウンド番号が数値でない、そもそも '#' 区切りでない。誤推定で無関係なバケットが作られないことを確認。
    it.each([
      { promptId: '11111111-1111-1111-1111-111111111111#agent-id#1' },
      { promptId: 'other-session#agent-id#1', subagentName: 'agent' },
      {
        promptId: '11111111-1111-1111-1111-111111111111##1',
        subagentName: 'agent',
      },
      {
        promptId: '11111111-1111-1111-1111-111111111111#agent-id#x',
        subagentName: 'agent',
      },
      { promptId: 'prompt_suggestion', subagentName: 'agent' },
    ])(
      'does not infer an invocation id from unrelated prompt id $promptId',
      ({ promptId, subagentName }) => {
        service.addEvent(
          apiResponse('glm-5', 10, [40, 0, 40, 0, 0], {
            prompt_id: promptId,
            subagent_name: subagentName,
          }),
          SID,
        );

        expect(service.getMetricsForSession(SID).sourceMetrics).toBeUndefined();
      },
    );

    // 【補足】合計トークン（total）が報告されない場合、/stats 用（statsModels・sourceMetrics）だけは
    // 入力＋出力＋推論などから合計を補う（例: 40 + 10 + 2 = 52）。入力 0 ならキャッシュ分を入力とみなす。
    // 一方、models や bySource は報告値どおり 0 のまま（既存の集計値の意味を変えないため）。
    it.each([
      { prompt: 40, cached: 5, candidates: 10, thoughts: 2, expected: 52 },
      { prompt: 40, cached: 5, candidates: 10, thoughts: 20, expected: 70 },
      { prompt: 0, cached: 40, candidates: 10, thoughts: 2, expected: 52 },
    ])(
      'falls back when total tokens are omitted ($candidates candidates, $thoughts thoughts)',
      ({ prompt, cached, candidates, thoughts, expected }) => {
        service.addEvent(
          apiResponse('glm-5', 10, [prompt, candidates, 0, cached, thoughts], {
            subagent_name: 'general-purpose',
            subagent_id: 'id-1',
          }),
          SID,
        );

        const metrics = service.getMetrics();
        const session = service.getMetricsForSession(SID);
        expect(metrics.models['glm-5'].tokens.total).toBe(0);
        expect(
          metrics.models['glm-5'].bySource['general-purpose'].tokens.total,
        ).toBe(0);
        expect(metrics.sourceMetrics).toBeUndefined();
        expect(session.models['glm-5'].tokens.total).toBe(0);
        expect(
          session.models['glm-5'].bySource['general-purpose'].tokens.total,
        ).toBe(0);
        expect(session.statsModels?.['glm-5'].tokens.total).toBe(expected);
        expect(session.sourceMetrics?.['id-1'].tokens.total).toBe(expected);
      },
    );

    // 【補足】OpenAI 系・Qwen OAuth では出力トークンに推論トークンが既に含まれるので、合計の補完時に推論を二重に足さない
    // （40 + 10 = 50。+2 しない）。
    it.each(['openai', 'openai-responses', 'qwen-oauth'])(
      'does not double-count reasoning for %s events',
      (authType) => {
        service.addEvent(
          apiResponse('openai-model', 10, [40, 10, 0, 0, 2], {
            auth_type: authType,
          }),
          SID,
        );

        expect(service.getMetrics().models['openai-model'].tokens.total).toBe(
          0,
        );
        expect(
          service.getMetricsForSession(SID).statsModels?.['openai-model'].tokens
            .total,
        ).toBe(50);
      },
    );

    // 【補足】後から来たイベントに種別やタスク名が欠けていても、先に記録された詳しいメタ情報で上書きしない。
    it('preserves richer invocation metadata from earlier events', () => {
      const event = (extra: Record<string, unknown> = {}) =>
        apiResponse('glm-5', 10, [10, 0, 10, 0, 0], {
          subagent_name: 'general-purpose',
          subagent_id: 'id-1',
          ...extra,
        });

      service.addEvent(
        event({
          subagent_type: 'code-reviewer',
          subagent_task_name: 'review the diff',
        }),
        SID,
      );
      service.addEvent(event(), SID);

      expect(service.getMetricsForSession(SID).sourceMeta?.['id-1']).toEqual({
        name: 'review the diff',
        type: 'code-reviewer',
      });
    });

    // 【補足】API エラーも実行 ID 別に記録されるが、それはセッション単位だけで、グローバル集計には出ない。
    // removeSession でセッションを閉じると消える。
    it('keeps API error invocation details scoped to the session', () => {
      service.addEvent(
        apiError('glm-5', 10, 'failed', {
          subagent_name: 'general-purpose',
          subagent_id: 'error-id',
        }),
        SID,
      );

      expect(service.getMetrics().sourceMetrics).toBeUndefined();
      expect(service.getMetrics().sourceMeta).toBeUndefined();
      expect(
        service.getMetricsForSession(SID).sourceMetrics?.['error-id'].api,
      ).toMatchObject({ totalRequests: 1, totalErrors: 1 });

      service.removeSession(SID);
      expect(service.getMetricsForSession(SID).sourceMetrics).toBeUndefined();
    });

    it('handles a subagent named after an Object.prototype member without crashing', () => {
      // `constructor` is a valid subagent name. A plain-object `bySource`
      // would find `Object.prototype.constructor` on the truthiness check,
      // skip bucket creation and crash aggregation; the prototype-free map
      // prevents this.
      // `constructor` は有効なサブエージェント名。素のオブジェクト（{}）の `bySource` だと、
      // 存在チェック（truthiness）で `Object.prototype.constructor` が見つかってしまい、
      // バケット作成をスキップして集計がクラッシュする。プロトタイプを持たない辞書でこれを防いでいる。
      const event = apiResponse('glm-5', 100, [10, 5, 15, 0, 0], {
        subagent_name: 'constructor',
      });

      expect(() => service.addEvent(event)).not.toThrow();

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(modelMetrics.bySource['constructor']).toBeDefined();
      expect(modelMetrics.bySource['constructor'].api.totalRequests).toBe(1);
      expect(modelMetrics.bySource['constructor'].tokens.prompt).toBe(10);
      // Sanity: the Object prototype member was not actually mutated.
      // 念のための確認: Object のプロトタイプのメンバーが実際に書き換えられていないこと（関数ではなく集計オブジェクトである）。
      expect(typeof modelMetrics.bySource['constructor']).toBe('object');
    });

    // 【補足】API エラーもサブエージェント別のバケットに計上され、メインのバケットは作られない。
    it('attributes API errors to the subagent source bucket', () => {
      service.addEvent(
        apiError('glm-5', 150, 'boom', { subagent_name: 'alpha' }),
      );

      const modelMetrics = service.getMetrics().models['glm-5'];
      expect(modelMetrics.api.totalErrors).toBe(1);
      expect(modelMetrics.bySource['alpha'].api.totalErrors).toBe(1);
      expect(modelMetrics.bySource[MAIN_SOURCE]).toBeUndefined();
    });
  });

  // 【補足】ツール呼び出しイベントの集計テスト。ツール別の呼び出し回数・成功/失敗・所要時間と、
  // ユーザーの承認判断（確認ダイアログの結果 ToolConfirmationOutcome → ToolCallDecision に変換）の内訳を検証する。
  describe('Tool Call Event Processing', () => {
    // 【補足】成功・失敗・キャンセルなどの各パターンについて、1 回の呼び出しで合計値とツール別の値、
    // 承認判断の内訳（例: ProceedOnce → ACCEPT）が正しく 1 ずつ計上されることをパラメータ化して確認する。
    it.each([
      [
        'should process a single successful ToolCallEvent',
        true,
        150,
        ToolConfirmationOutcome.ProceedOnce,
        ToolCallDecision.ACCEPT,
        1,
      ],
      [
        'should process a single failed ToolCallEvent',
        false,
        200,
        ToolConfirmationOutcome.Cancel,
        ToolCallDecision.REJECT,
        0,
      ],
      [
        'should process a single cancelled ToolCallEvent',
        'cancelled',
        180,
        ToolConfirmationOutcome.Cancel,
        ToolCallDecision.REJECT,
        0,
      ],
    ] as const)(
      '%s',
      (_title, status, duration, outcome, decision, success) => {
        addToolCall('test_tool', status, duration, outcome);
        const { tools } = service.getMetrics();

        expect(tools.totalCalls).toBe(1);
        expect(tools.totalSuccess).toBe(success);
        expect(tools.totalFail).toBe(1 - success);
        expect(tools.totalDurationMs).toBe(duration);
        expect(tools.totalDecisions[decision]).toBe(1);
        expect(tools.byName['test_tool']).toEqual({
          count: 1,
          success,
          fail: 1 - success,
          durationMs: duration,
          decisions: decisions({ [decision]: 1 }),
        });
      },
    );

    // 【補足】確認ダイアログで「エディタで修正して実行」（ModifyWithEditor）を選ぶと MODIFY として数えられる。
    it('should process a ToolCallEvent with modify decision', () => {
      addToolCall(
        'test_tool',
        true,
        250,
        ToolConfirmationOutcome.ModifyWithEditor,
      );
      const { tools } = service.getMetrics();

      expect(tools.totalDecisions[ToolCallDecision.MODIFY]).toBe(1);
      expect(tools.byName['test_tool'].decisions[ToolCallDecision.MODIFY]).toBe(
        1,
      );
    });

    // 【補足】確認ダイアログを経ていない（outcome なし）呼び出しは、どの判断にも計上しない。
    it('should process a ToolCallEvent without a decision', () => {
      addToolCall('test_tool', true, 100);
      const { tools } = service.getMetrics();

      expect(tools.totalDecisions).toEqual(decisions());
      expect(tools.byName['test_tool'].decisions).toEqual(decisions());
    });

    it('should aggregate multiple ToolCallEvents for the same tool', () => {
      addToolCall('test_tool', true, 100, ToolConfirmationOutcome.ProceedOnce);
      addToolCall('test_tool', false, 150, ToolConfirmationOutcome.Cancel);
      const { tools } = service.getMetrics();

      expect(tools.totalCalls).toBe(2);
      expect(tools.totalSuccess).toBe(1);
      expect(tools.totalFail).toBe(1);
      expect(tools.totalDurationMs).toBe(250);
      expect(tools.totalDecisions[ToolCallDecision.ACCEPT]).toBe(1);
      expect(tools.totalDecisions[ToolCallDecision.REJECT]).toBe(1);
      expect(tools.byName['test_tool']).toEqual({
        count: 2,
        success: 1,
        fail: 1,
        durationMs: 250,
        decisions: decisions({
          [ToolCallDecision.ACCEPT]: 1,
          [ToolCallDecision.REJECT]: 1,
        }),
      });
    });

    it('should handle ToolCallEvents for different tools', () => {
      addToolCall('tool_A', true, 100);
      addToolCall('tool_B', false, 200);
      const { tools } = service.getMetrics();

      expect(tools.totalCalls).toBe(2);
      expect(tools.totalSuccess).toBe(1);
      expect(tools.totalFail).toBe(1);
      expect(tools.byName['tool_A']).toBeDefined();
      expect(tools.byName['tool_B']).toBeDefined();
      expect(tools.byName['tool_A'].count).toBe(1);
      expect(tools.byName['tool_B'].count).toBe(1);
    });

    it('redacts function_args for structured_output calls while preserving metrics', () => {
      const toolCall = createFakeCompletedToolCall(
        'structured_output',
        true,
        250,
        ToolConfirmationOutcome.ProceedOnce,
      );
      // The fake hardcodes args to { foo: 'bar' }; in the real structured-output
      // flow this is the user's extracted payload, which ToolCallEvent must not
      // pass through to telemetry.
      // 偽物では args が { foo: 'bar' } に固定されている。本物の構造化出力（structured output）フローでは
      // これはユーザーから抽出したデータそのものであり、ToolCallEvent はそれをテレメトリーへ流してはならない。
      // 【補足】機密情報の漏洩を防ぐため、引数は '__redacted' の固定文言に置き換えられることを確認する。
      (toolCall.request as { args: Record<string, unknown> }).args = {
        secret: 'extracted private value',
      };

      const event = new ToolCallEvent(toolCall);

      expect(event.function_name).toBe('structured_output');
      expect(event.function_args).not.toHaveProperty('secret');
      expect(event.function_args).toEqual({
        __redacted: 'structured_output payload (see stdout result)',
      });

      // Metrics still flow through normally — duration, success, decision.
      // 引数は伏せても、所要時間・成否・承認判断といった集計値は通常どおり流れる。
      service.addEvent(toolEvent(event));

      const { tools } = service.getMetrics();
      expect(tools.totalCalls).toBe(1);
      expect(tools.totalSuccess).toBe(1);
      expect(tools.totalDurationMs).toBe(250);
      expect(tools.byName['structured_output']).toMatchObject({
        count: 1,
        success: 1,
        durationMs: 250,
      });
    });

    // 【補足】伏せ字にするのは structured_output だけで、他のツールの引数はそのまま残ることを確認（過剰な伏せ字の防止）。
    it('does not redact function_args for non-structured_output tools', () => {
      const toolCall = createFakeCompletedToolCall(
        'write_file',
        true,
        100,
        ToolConfirmationOutcome.ProceedOnce,
      );
      (toolCall.request as { args: Record<string, unknown> }).args = {
        path: '/tmp/x',
        content: 'hello',
      };

      expect(new ToolCallEvent(toolCall).function_args).toEqual({
        path: '/tmp/x',
        content: 'hello',
      });
    });
  });

  // 【補足】スキル（再利用可能な手順書をエージェントが呼び出す仕組み）の実行回数の集計。
  // recordSkillInvocation() は loggers.ts から呼ばれ、addEvent() とは別経路で記録される。
  describe('Skill Invocation Metrics', () => {
    it('aggregates successful and failed skill invocations by name', () => {
      service.recordSkillInvocation('review', true);
      service.recordSkillInvocation('review', false);
      service.recordSkillInvocation('testing', true);

      expect(service.getMetrics().skills).toEqual(
        skillTotals(3, 2, 1, {
          review: { count: 2, success: 1, fail: 1 },
          testing: { count: 1, success: 1, fail: 0 },
        }),
      );
    });

    // 【補足】スキル名が 'constructor' や '__proto__' でも、通常の名前と同じように集計できること。
    it('handles skill names that collide with object prototype keys', () => {
      service.recordSkillInvocation('constructor', true);
      service.recordSkillInvocation('__proto__', false);

      expect(service.getMetrics().skills?.byName['constructor']).toEqual({
        count: 1,
        success: 1,
        fail: 0,
      });
      expect(service.getMetrics().skills?.byName['__proto__']).toEqual({
        count: 1,
        success: 0,
        fail: 1,
      });
    });
  });

  // 【補足】直近プロンプトのトークン数（UI のコンテキスト残量表示に使う値）の設定テスト。
  // 【注意: 実装との差異】describe/it 名は resetLastPromptTokenCount だが、実装にその名前のメソッドは無く、
  // setLastPromptTokenCount(0) を呼んでいる。また addEvent() は lastPromptTokenCount を更新しないので、API 応答後も 0 のまま。
  describe('resetLastPromptTokenCount', () => {
    const addInitialEvent = () =>
      service.addEvent(
        apiResponse('gemini-2.5-pro', 500, [100, 200, 300, 50, 20]),
      );

    it('should reset the last prompt token count to 0', () => {
      addInitialEvent();
      expect(service.getLastPromptTokenCount()).toBe(0);

      service.setLastPromptTokenCount(0);
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should emit an update event when resetLastPromptTokenCount is called', () => {
      const spy = vi.fn();
      service.on('update', spy);
      addInitialEvent();
      spy.mockClear(); // focus on the reset call （リセット呼び出しだけに注目するため、それまでの呼び出し記録を消す）

      service.setLastPromptTokenCount(0);

      expect(spy).toHaveBeenCalledOnce();
      const { metrics, lastPromptTokenCount } = spy.mock.calls[0][0];
      expect(metrics).toBeDefined();
      expect(lastPromptTokenCount).toBe(0);
    });

    it('should not affect other metrics when resetLastPromptTokenCount is called', () => {
      addInitialEvent();
      const metricsBefore = service.getMetrics();

      service.setLastPromptTokenCount(0);

      expect(service.getMetrics()).toEqual(metricsBefore);
      expect(service.getLastPromptTokenCount()).toBe(0);
    });

    it('should work correctly when called multiple times', () => {
      const spy = vi.fn();
      service.on('update', spy);
      addInitialEvent();
      expect(service.getLastPromptTokenCount()).toBe(0);

      service.setLastPromptTokenCount(0);
      expect(service.getLastPromptTokenCount()).toBe(0);

      // Reset again - should still be 0 and still emit event
      // もう一度リセット。値は 0 のままで、イベントは引き続き発行されるべき
      spy.mockClear();
      service.setLastPromptTokenCount(0);
      expect(service.getLastPromptTokenCount()).toBe(0);
      expect(spy).toHaveBeenCalledOnce();
    });

    // 【補足】ToolCallEvent の status が success/error/cancelled を正しく表すことを確認（この describe の主題とは別のテスト）。
    it('should correctly set status field for success/error/cancelled calls', () => {
      const successEvent = fakeToolEvent('success_tool', true, 100);
      const errorEvent = fakeToolEvent('error_tool', false, 150);
      const cancelledEvent = fakeToolEvent('cancelled_tool', 'cancelled', 200);

      expect(successEvent.status).toBe('success');
      expect(errorEvent.status).toBe('error');
      expect(cancelledEvent.status).toBe('cancelled');

      // Backward compatibility with the success field
      // 旧来の success フィールドとの後方互換性（キャンセルは success=false 扱い）
      expect(successEvent.success).toBe(true);
      expect(errorEvent.success).toBe(false);
      expect(cancelledEvent.success).toBe(false);
    });
  });

  // 【補足】ファイル編集系ツールがメタデータで報告する「モデルが追加/削除した行数」を集計するテスト（/stats の変更行数表示に使う）。
  describe('Tool Call Event with Line Count Metadata', () => {
    const addWithMetadata = (metadata: Record<string, unknown>) =>
      service.addEvent(
        toolEvent(fakeToolEvent('test_tool', true, 100), { metadata }),
      );

    it('should aggregate valid line count metadata', () => {
      addWithMetadata({ model_added_lines: 10, model_removed_lines: 5 });

      const metrics = service.getMetrics();
      expect(metrics.files.totalLinesAdded).toBe(10);
      expect(metrics.files.totalLinesRemoved).toBe(5);
    });

    it('should ignore null/undefined values in line count metadata', () => {
      addWithMetadata({
        model_added_lines: null,
        model_removed_lines: undefined,
      });

      const metrics = service.getMetrics();
      expect(metrics.files.totalLinesAdded).toBe(0);
      expect(metrics.files.totalLinesRemoved).toBe(0);
    });
  });

  // 【補足】セッション ID ごとの集計バケットの分離テスト。1 プロセス内で複数セッション（例: デーモンが複数の会話を扱う、
  // /resume でセッションを切り替える）が動くため、addEvent(event, sessionId) で渡したセッションのバケットにだけ計上し、
  // getMetrics()（プロセス全体の集計）には常に加算されることを確認する。
  // resetSession は 1 セッションのバケットを空にする（再開・再生の前に使う）、removeSession はセッションを閉じて
  // 以後の遅延イベントでバケットが再作成されないようにする、という使い分けも検証する。
  describe('Per-Session Metrics Isolation', () => {
    const SESSION_A = 'session-aaa';
    const SESSION_B = 'session-bbb';

    it('should isolate metrics by sessionId', () => {
      service.addEvent(makeApiEvent('model-a', 100), SESSION_A);
      service.addEvent(makeApiEvent('model-b', 200), SESSION_B);

      const metricsA = service.getMetricsForSession(SESSION_A);
      const metricsB = service.getMetricsForSession(SESSION_B);

      expect(metricsA.models['model-a']?.tokens.prompt).toBe(100);
      expect(metricsA.models['model-b']).toBeUndefined();

      expect(metricsB.models['model-b']?.tokens.prompt).toBe(200);
      expect(metricsB.models['model-a']).toBeUndefined();
    });

    it('should still accumulate to global metrics', () => {
      service.addEvent(makeApiEvent('model-x', 100), SESSION_A);
      service.addEvent(makeApiEvent('model-x', 200), SESSION_B);

      expect(service.getMetrics().models['model-x']?.tokens.prompt).toBe(300);
    });

    it('should return empty metrics for unknown session', () => {
      const metrics = service.getMetricsForSession('unknown');
      expect(metrics.models).toEqual({});
      expect(metrics.tools.totalCalls).toBe(0);
    });

    it('should handle events without sessionId (global only)', () => {
      service.addEvent(makeApiEvent('model-z', 50));

      expect(service.getMetrics().models['model-z']?.tokens.prompt).toBe(50);
      expect(service.getMetricsForSession('any-session').models).toEqual({});
    });

    it('resetSession should clear only that session', () => {
      service.addEvent(makeApiEvent('m', 100), SESSION_A);
      service.addEvent(makeApiEvent('m', 200), SESSION_B);

      service.resetSession(SESSION_A);

      expect(service.getMetricsForSession(SESSION_A).models).toEqual({});
      expect(
        service.getMetricsForSession(SESSION_B).models['m']?.tokens.prompt,
      ).toBe(200);
      // Global should not be affected
      // グローバル集計には影響しないこと
      expect(service.getMetrics().models['m']?.tokens.prompt).toBe(300);
    });

    it('removeSession should prevent late events from recreating bucket', () => {
      service.addEvent(makeApiEvent('m', 100), SESSION_A);
      service.removeSession(SESSION_A);

      // Late event after removal must not recreate the session bucket...
      // 削除後に遅れて届いたイベントで、セッションのバケットが再作成されてはならない…
      service.addEvent(makeApiEvent('m', 50), SESSION_A);
      expect(service.getMetricsForSession(SESSION_A).models).toEqual({});

      // ...but global should still accumulate
      // …ただしグローバル集計には引き続き加算されるべき
      expect(service.getMetrics().models['m']?.tokens.prompt).toBe(150);
    });

    it('resetSession should re-enable a closed session', () => {
      service.addEvent(makeApiEvent('m', 100), SESSION_A);
      service.removeSession(SESSION_A);

      service.resetSession(SESSION_A); // re-open （再オープン）
      service.addEvent(makeApiEvent('m', 50), SESSION_A);

      expect(
        service.getMetricsForSession(SESSION_A).models['m']?.tokens.prompt,
      ).toBe(50);
    });

    it('should isolate tool call metrics by session', () => {
      service.addEvent(makeToolEvent('Read'), SESSION_A);
      service.addEvent(makeToolEvent('Write'), SESSION_B);
      service.addEvent(makeToolEvent('Read'), SESSION_B);

      const metricsA = service.getMetricsForSession(SESSION_A);
      const metricsB = service.getMetricsForSession(SESSION_B);

      expect(metricsA.tools.totalCalls).toBe(1);
      expect(metricsA.tools.byName['Read']?.count).toBe(1);
      expect(metricsA.tools.byName['Write']).toBeUndefined();

      expect(metricsB.tools.totalCalls).toBe(2);
      expect(metricsB.tools.byName['Write']?.count).toBe(1);
      expect(metricsB.tools.byName['Read']?.count).toBe(1);
    });

    it('should isolate skill invocation metrics by session', () => {
      service.recordSkillInvocation('review', true, SESSION_A);
      service.recordSkillInvocation('review', false, SESSION_B);
      service.recordSkillInvocation('testing', true, SESSION_B);

      expect(service.getMetricsForSession(SESSION_A).skills).toEqual(
        skillTotals(1, 1, 0, { review: { count: 1, success: 1, fail: 0 } }),
      );
      expect(service.getMetricsForSession(SESSION_B).skills).toEqual(
        skillTotals(2, 1, 1, {
          review: { count: 1, success: 0, fail: 1 },
          testing: { count: 1, success: 1, fail: 0 },
        }),
      );
    });

    it('removeSession should prevent late skill metrics from recreating bucket', () => {
      service.recordSkillInvocation('review', true, SESSION_A);
      service.removeSession(SESSION_A);

      service.recordSkillInvocation('review', false, SESSION_A);

      expect(service.getMetricsForSession(SESSION_A).skills).toEqual(
        skillTotals(0, 0, 0),
      );
      expect(service.getMetrics().skills?.byName['review']).toEqual({
        count: 2,
        success: 1,
        fail: 1,
      });
    });

    it('resetSession should not clear global metrics (replay scenario)', () => {
      const prompt = (sessionId?: string) =>
        (sessionId
          ? service.getMetricsForSession(sessionId)
          : service.getMetrics()
        ).models['m']?.tokens.prompt;
      // Session A active, session B being resumed
      // セッション A は稼働中、セッション B は再開（resume）中
      service.addEvent(makeApiEvent('m', 100), SESSION_A);
      service.addEvent(makeApiEvent('m', 200), SESSION_B);

      // Resume session B: resetSession only clears B's bucket
      // セッション B を再開: resetSession が消すのは B のバケットだけ
      service.resetSession(SESSION_B);

      expect(prompt(SESSION_A)).toBe(100);
      expect(service.getMetricsForSession(SESSION_B).models).toEqual({});
      // Global NOT cleared (still has both sessions' original data)
      // グローバルは消えない（両セッションの元のデータを保持したまま）
      expect(prompt()).toBe(300);

      // Replay events into session B: B holds only replayed data, global
      // accumulates the replay too
      // セッション B にイベントを再生: B は再生分だけを持ち、グローバルには再生分も加算される
      service.addEvent(makeApiEvent('m', 50), SESSION_B);
      expect(prompt(SESSION_B)).toBe(50);
      expect(prompt()).toBe(350);
    });

    // 【補足】閉じたセッションの記録（#closedSessions）が無限に増えてメモリを食わないよう、上限があることを確認する。
    // 1005 個のセッションを閉じると最古の session-0 が記録から追い出され、遅延イベントでバケットが再作成される。
    it('#closedSessions should be bounded', () => {
      // Add more than MAX_CLOSED_SESSIONS
      // MAX_CLOSED_SESSIONS より多く追加する
      for (let i = 0; i < 1005; i++) {
        service.addEvent(makeApiEvent('m', 1), `session-${i}`);
        service.removeSession(`session-${i}`);
      }
      // The oldest session was evicted from closedSessions, so a late event
      // to it creates a new bucket
      // 最も古いセッションは closedSessions から追い出されたので、そこへの遅延イベントは新しいバケットを作る
      service.addEvent(makeApiEvent('m', 99), 'session-0');
      expect(
        service.getMetricsForSession('session-0').models['m']?.tokens.prompt,
      ).toBe(99);
    });
  });

  // 【補足】セッション切り替えの取り消し（#9833）のテスト。/resume や /branch でセッションを切り替えるとき、
  // packages/core/src/core/client.ts は保存済み履歴を「再生（replay）」して集計を作り直す。その直前に
  // snapshotForReplay(到着セッション, 離脱セッション) で状態を保存し、切り替えが途中で失敗したら
  // restoreFromReplaySnapshot() で元に戻す。減算ではなく「上書き」で戻すのがポイントで、
  // これが無いと放棄された切り替えの再生分がプロセス全体の合計に残り、使用量が水増しされて永続化されてしまう。
  describe('Replay snapshot / restore (session-swap undo, #9833)', () => {
    const SESSION_A = 'session-aaa';
    const SESSION_B = 'session-bbb';
    const SESSION_C = 'session-ccc';

    const replayEvent = (
      model: string,
      inputTokens: number,
      subagent?: string,
    ) => makeApiEvent(model, inputTokens, { subagent_name: subagent });

    it('round-trips the whole observable surface', () => {
      // Rich pre-swap state: two models, a per-source breakdown, tool and
      // skill calls, two live buckets, token counts.
      // 切り替え前の豊富な状態: 2 つのモデル、呼び出し元別の内訳、ツールとスキルの呼び出し、
      // 2 つのライブなバケット、トークン数。
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      service.addEvent(replayEvent('model-b', 200, 'sub-1'), SESSION_A);
      service.addEvent(makeToolEvent('read_file'), SESSION_A);
      service.recordSkillInvocation('skill-a', true, SESSION_A);
      service.addEvent(replayEvent('model-a', 300), SESSION_B);
      service.setLastPromptTokenCount(42);
      service.setLastCachedContentTokenCount(7);
      const preGlobal = structuredClone(service.getMetrics());
      const preA = structuredClone(service.getMetricsForSession(SESSION_A));
      const preB = structuredClone(service.getMetricsForSession(SESSION_B));

      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);

      // The replay + its fallout: new events into the aggregate and both
      // buckets, token counts moved, the outgoing bucket wiped by the
      // rollback's resetSession, a replay-created phantom state.
      // 再生とその影響: 全体集計と両バケットへの新しいイベント、トークン数の変化、
      // ロールバックの resetSession による離脱側バケットの消去、再生で作られた幻の状態。
      // 【補足】これらがすべて restore で切り替え前と完全に一致する状態に戻ることを確認する。
      service.resetSession(SESSION_B);
      service.addEvent(replayEvent('model-c', 999), SESSION_B);
      service.resetSession(SESSION_A);
      service.addEvent(replayEvent('model-c', 111), SESSION_A);
      service.setLastPromptTokenCount(999);
      service.setLastCachedContentTokenCount(999);

      service.restoreFromReplaySnapshot(snapshot);

      expect(service.getMetrics()).toEqual(preGlobal);
      expect(service.getMetricsForSession(SESSION_A)).toEqual(preA);
      expect(service.getMetricsForSession(SESSION_B)).toEqual(preB);
      expect(service.getLastPromptTokenCount()).toBe(42);
      expect(service.getLastCachedContentTokenCount()).toBe(7);
    });

    it('drops a bucket the replay created and restores the closed flag', () => {
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      // SESSION_B has no bucket yet and is marked closed — exactly the state
      // a resume of a finished session starts from.
      // SESSION_B にはまだバケットが無く、閉じた状態になっている。これは終了済みセッションを再開するときの開始状態そのもの。
      service.removeSession(SESSION_B);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);

      // The replay creates B's bucket and reopens it.
      // 再生によって B のバケットが作られ、再オープンされる。
      service.resetSession(SESSION_B);
      service.addEvent(replayEvent('model-a', 50), SESSION_B);
      expect(service.getMetricsForSession(SESSION_B).models).not.toEqual({});

      service.restoreFromReplaySnapshot(snapshot);

      // No leftover bucket reading as a live session; closed flag restored —
      // a fresh event for B must NOT land in a per-session bucket (closed
      // sessions are excluded from per-session accumulation).
      // ライブなセッションに見える残骸のバケットは無く、閉じたフラグも復元されている。
      // B への新しいイベントはセッション別バケットに入ってはならない（閉じたセッションはセッション別の集計対象外）。
      expect(service.getMetricsForSession(SESSION_B).models).toEqual({});
      service.addEvent(replayEvent('model-a', 77), SESSION_B);
      expect(service.getMetricsForSession(SESSION_B).models).toEqual({});
      // ...but the aggregate still counts it.
      // …ただし全体集計には数えられる。
      expect(service.getMetrics().models['model-a']?.api.totalRequests).toBe(2);
    });

    it('keeps the bySource null prototype across restore', () => {
      // The bySource maps are prototype-free (crash guard for subagent names
      // like "constructor"); structuredClone silently re-arms the prototype,
      // so snapshot/restore must re-null it.
      // bySource の辞書はプロトタイプを持たない（"constructor" のようなサブエージェント名でのクラッシュ対策）。
      // structuredClone は黙ってプロトタイプを付け直してしまうので、snapshot/restore で再び null にしなければならない。
      service.addEvent(replayEvent('model-a', 100, 'constructor'), SESSION_A);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);
      service.addEvent(replayEvent('model-a', 100), SESSION_B);
      service.restoreFromReplaySnapshot(snapshot);

      const bySource =
        service.getMetrics().models['model-a']?.bySource ??
        service.getMetricsForSession(SESSION_A).models['model-a']?.bySource;
      expect(bySource).toBeDefined();
      expect(Object.getPrototypeOf(bySource)).toBeNull();
      expect(bySource!['constructor']?.api.totalRequests).toBe(1);
      // The live accumulation path must keep working after the restore.
      // restore 後も、通常の集計経路が引き続き動作しなければならない。
      service.addEvent(replayEvent('model-a', 5, 'constructor'), SESSION_A);
      expect(bySource!['constructor']?.api.totalRequests).toBe(2);
    });

    // 【補足】切り替えに関係しないセッション C の集計は、restore で変化しないこと。
    it('does not touch unrelated sessions', () => {
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      service.addEvent(replayEvent('model-a', 55), SESSION_C);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);
      service.addEvent(replayEvent('model-a', 999), SESSION_B);

      service.restoreFromReplaySnapshot(snapshot);

      expect(
        service.getMetricsForSession(SESSION_C).models['model-a']?.tokens
          .prompt,
      ).toBe(55);
    });

    // 【補足】restore 後に 'update' を発行し、UI が復元後の値で再描画できること。
    it('emits update so keyed displays re-render', () => {
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);
      service.addEvent(replayEvent('model-a', 999), SESSION_B);

      const spy = vi.fn();
      service.on('update', spy);
      service.restoreFromReplaySnapshot(snapshot);

      expect(spy).toHaveBeenCalledOnce();
      expect(
        spy.mock.calls[0][0].metrics.models['model-a']?.tokens.prompt,
      ).toBe(100);
    });

    it('restore is overwrite-safe after another replay landed on top', () => {
      // The /branch rollback re-initializes the parent BEFORE the undo runs:
      // restore must supersede that second replay, not subtract from it.
      // /branch のロールバックは、取り消し処理が走る「前に」親セッションを再初期化する。
      // restore はその 2 回目の再生から差し引くのではなく、それを丸ごと置き換えなければならない。
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      const snapshot = service.snapshotForReplay(SESSION_B, SESSION_A);

      // Forward replay of the abandoned session...
      // 放棄されたセッションへの前進方向の再生…
      service.addEvent(replayEvent('model-a', 200), SESSION_B);
      // ...then the rollback's own replay of the parent on top.
      // …その上に、ロールバック自身による親セッションの再生。
      service.resetSession(SESSION_A);
      service.addEvent(replayEvent('model-a', 100), SESSION_A);
      service.addEvent(replayEvent('model-a', 100), SESSION_A);

      service.restoreFromReplaySnapshot(snapshot);

      expect(service.getMetrics().models['model-a']?.tokens.prompt).toBe(100);
      expect(
        service.getMetricsForSession(SESSION_A).models['model-a']?.tokens
          .prompt,
      ).toBe(100);
    });
  });
});

// 【補足】getTotalOutputTokens(sessionId) のテスト。セッションで使った全モデル（メイン・サブエージェント問わず）の
// 出力トークン合計を返す。ワークフローのターン予算（出力トークン上限）の判定に使われるため、他セッションの値が混ざったり、
// 復元時に二重計上されたりしないことが重要。restoreSessionOutputTokensBaseline() は永続化された過去の合計を
// 「ベースライン」として復元する API。
describe('UiTelemetryService.getTotalOutputTokens', () => {
  const response = (model: string, outputTokens: number) =>
    apiResponse(model, 10, [5, outputTokens, 5 + outputTokens, 0, 0], {
      prompt_id: 'p1',
    });

  // The workflow turn budget reads this: every model the session used, the
  // main loop's and the subagents' alike, and nothing from another session.
  // ワークフローのターン予算がこれを読む: セッションが使ったすべてのモデル（メインループもサブエージェントも同様）を含み、
  // 他のセッションの分は一切含まない。
  it("sums output tokens across the session's models only", () => {
    const service = new UiTelemetryService();
    service.addEvent(response('qwen-a', 120), 'session-a');
    service.addEvent(response('qwen-b', 30), 'session-a');
    service.addEvent(response('qwen-a', 999), 'session-b');

    expect(service.getTotalOutputTokens('session-a')).toBe(150);
    expect(service.getTotalOutputTokens('session-b')).toBe(999);
    expect(service.getTotalOutputTokens('never-seen')).toBe(0);
  });

  it('starts again from zero after the session is reset', () => {
    const service = new UiTelemetryService();
    service.addEvent(response('qwen-a', 120), 'session-a');
    service.resetSession('session-a');
    expect(service.getTotalOutputTokens('session-a')).toBe(0);
  });

  // 【補足】小数のトークン数（按分などで生じる）を丸めずに復元し、同じベースラインを何度復元しても二重計上しないこと。
  // 復元は「現在値より大きいときだけ差分を足す」ので、38.25 を 2 回呼んでも 38.25 のまま。
  // 負数・NaN・Infinity・安全な整数範囲外のような不正値は無視される。
  it('restores fractional raw output without rounding or charging it twice', () => {
    const service = new UiTelemetryService();
    service.addEvent(response('main', 11.25), 'session-a');
    service.restoreSessionOutputTokensBaseline('session-a', 38.25);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.25);
    service.restoreSessionOutputTokensBaseline('session-a', 38.25);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.25);
    service.addEvent(response('main', 0.5), 'session-a');
    service.restoreSessionOutputTokensBaseline('session-a', 38.25);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.75);
    expect(service.getMetrics().models['main'].tokens.candidates).toBe(11.75);
    service.resetSession('session-a');
    service.restoreSessionOutputTokensBaseline('session-a', 38.75);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.75);
    for (const invalid of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      service.restoreSessionOutputTokensBaseline('session-a', invalid);
    expect(service.getTotalOutputTokens('session-a')).toBe(38.75);
  });

  // 【補足】切り替え先セッションに既存の集計がある場合・無い場合の両方で、snapshot/restore が出力トークンのベースラインも
  // 切り替え前に戻すことを確認する。restore を 2 回呼んでも結果が変わらない（冪等）ことも見ている。
  // 関係ないセッション（'unrelated'）のベースラインは restore の対象外なので、後から設定した 77.75 が残る。
  it.each([false, true])(
    'restores replay output baselines with incoming metrics=%s',
    (incomingMetrics) => {
      const service = new UiTelemetryService();
      service.addEvent(response('outgoing', 100), 'session-a');
      service.restoreSessionOutputTokensBaseline('session-a', 1000.25);
      if (incomingMetrics)
        service.addEvent(response('incoming', 10), 'session-b');
      service.restoreSessionOutputTokensBaseline('session-b', 200.5);
      service.restoreSessionOutputTokensBaseline('unrelated', 50.75);
      const processMetrics = structuredClone(service.getMetrics());
      const beforeIncoming = structuredClone(
        service.getMetricsForSession('session-b'),
      );
      const snapshot = service.snapshotForReplay('session-b', 'session-a');
      service.resetSession('session-a');
      service.resetSession('session-b');
      service.addEvent(response('replay', 7), 'session-a');
      service.restoreSessionOutputTokensBaseline('session-a', 9000);
      service.restoreSessionOutputTokensBaseline('session-b', 8000);
      service.restoreSessionOutputTokensBaseline('unrelated', 77.75);

      service.restoreFromReplaySnapshot(snapshot);
      service.restoreFromReplaySnapshot(snapshot);

      expect(service.getTotalOutputTokens('session-a')).toBe(1000.25);
      expect(service.getTotalOutputTokens('session-b')).toBe(200.5);
      expect(service.getMetricsForSession('session-b')).toEqual(beforeIncoming);
      expect(service.getTotalOutputTokens('unrelated')).toBe(77.75);
      expect(service.getMetrics()).toEqual(processMetrics);
    },
  );

  // 【補足】放棄された切り替え中に設定されたベースライン（1000、2000）は、restore で取り除かれ、切り替え前の値に戻ること。
  it('removes output baselines created by an abandoned replay', () => {
    const service = new UiTelemetryService();
    service.addEvent(response('outgoing', 12), 'session-a');
    const snapshot = service.snapshotForReplay('session-b', 'session-a');
    service.restoreSessionOutputTokensBaseline('session-a', 1000);
    service.restoreSessionOutputTokensBaseline('session-b', 2000);

    service.restoreFromReplaySnapshot(snapshot);

    expect(service.getTotalOutputTokens('session-a')).toBe(12);
    expect(service.getTotalOutputTokens('session-b')).toBe(0);
    expect(service.getMetricsForSession('session-b').models).toEqual({});
  });

  // 【補足】restoreSessionModelMetrics() は、永続化されていたセッションのモデル別集計（台帳）を復元する。確認点:
  //  1. 復元してもプロセス全体の集計（getMetrics）には加算しない（過去分を今回の実行の使用量として二重計上しない）。
  //  2. 同じ台帳を 2 回復元しても、その間に積み上がった新しい使用量（warm usage）を消さない（120+30+20 = 170）。
  //  3. 復元された過去分は課金集計（billableOutputTokens）に入らず、新しいイベントの分だけが入る。
  it('restores a durable Session model ledger once without resetting warm usage or charging process totals', () => {
    const service = new UiTelemetryService();
    service.addEvent(response('main', 120), 'session-a');
    service.addEvent(response('hook', 30), 'session-a');
    const saved = structuredClone(
      service.getMetricsForSession('session-a').models,
    );
    service.reset();
    service.addEvent(response('other', 9), 'session-b');
    service.restoreSessionModelMetrics('session-a', saved);
    expect(service.getTotalOutputTokens('session-a')).toBe(150);
    expect(Object.keys(service.getMetrics().models)).toEqual(['other']);
    service.addEvent(response('hook', 20), 'session-a');
    service.restoreSessionModelMetrics('session-a', saved);
    expect(service.getTotalOutputTokens('session-a')).toBe(170);
    expect(
      service.getMetricsForSession('session-a').billableOutputTokens,
    ).toBeUndefined();
    service.addEvent(response('new-model', 7), 'session-a');
    expect(
      service.getMetricsForSession('session-a').billableOutputTokens,
    ).toEqual({
      'new-model': { total: 7, bySource: { main: 7 } },
    });
    expect(service.getTotalOutputTokens('session-b')).toBe(9);
  });

  // 【補足】JSON 経由で保存・読み込みした台帳（JSON.parse で作ったオブジェクトはプロトタイプを持つ）を復元した後でも、
  // プロトタイプ名と衝突するサブエージェント名で集計でき、元の saved オブジェクトを書き換えないことを確認する。
  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    'accumulates source %s after restoring a JSON model ledger',
    (source) => {
      const service = new UiTelemetryService();
      service.addEvent(response('main', 120), 'session-a');
      const saved = JSON.parse(
        JSON.stringify(service.getMetricsForSession('session-a').models),
      );
      service.reset();

      service.restoreSessionModelMetrics('session-a', saved);
      expect(() =>
        service.addEvent(
          apiResponse('main', 10, [5, 20, 25, 0, 0], {
            subagent_name: source,
          }),
          'session-a',
        ),
      ).not.toThrow();

      const restored = service.getMetricsForSession('session-a').models;
      expect(Object.getPrototypeOf(restored['main'].bySource)).toBeNull();
      expect(restored['main'].bySource[source].api.totalRequests).toBe(1);
      expect(restored['main'].bySource[source].tokens.candidates).toBe(20);
      expect(service.getTotalOutputTokens('session-a')).toBe(140);
      expect(service.getMetrics().models['main'].tokens.candidates).toBe(20);
      expect(Object.hasOwn(saved['main'].bySource, source)).toBe(false);
    },
  );
});

// 【補足】「ライブ使用量（live usage）」のテスト。getMetrics() は画面表示用に、再開時に再生（addReplayedEvent）された
// 過去の会話も含めた集計を返す。一方 getLiveMetrics() は「このプロセスの実行中に実際に発生した API 呼び出し」だけを返し、
// 使用量履歴の永続化（usageHistoryService.ts の metricsToRunUsageRecord）に使われる。過去分を混ぜると、
// 再開のたびに同じ使用量が重複して記録されてしまうため、両者を分けて管理している。
// execution_id は API 呼び出し 1 回ごとの識別子で、記録の重複排除（dedupBySessionId）に使われる。
describe('UiTelemetryService live usage accounting', () => {
  let service: UiTelemetryService;
  // 【補足】全モデル合計のリクエスト数／入力トークン数を求める小さなヘルパー。
  // `ReturnType<UiTelemetryService['getMetrics']>` は「getMetrics メソッドの戻り値の型」を取り出す型演算。
  const requests = (m: ReturnType<UiTelemetryService['getMetrics']>) =>
    Object.values(m.models).reduce((sum, x) => sum + x.api.totalRequests, 0);
  const prompt = (m: ReturnType<UiTelemetryService['getMetrics']>) =>
    Object.values(m.models).reduce((sum, x) => sum + x.tokens.prompt, 0);

  beforeEach(() => {
    service = new UiTelemetryService();
  });

  // 【補足】再生イベント（100 トークン）は表示用集計には入るが、ライブ使用量には入らないこと。
  it('keeps replayed history in the display aggregate but out of live usage', () => {
    service.addReplayedEvent(apiResponse('m', 10, [100, 10, 110, 0, 0]), 's');
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 's');

    expect(requests(service.getMetrics())).toBe(2);
    expect(prompt(service.getMetrics())).toBe(105);
    expect(requests(service.getLiveMetrics())).toBe(1);
    expect(prompt(service.getLiveMetrics())).toBe(5);
    // The session bucket still carries the whole conversation for /stats.
    // セッションのバケットは /stats のために会話全体を保持し続ける。
    expect(requests(service.getMetricsForSession('s'))).toBe(2);
  });

  // 【補足】再生が無ければ、ライブ使用量と表示用集計はフィールド単位で完全に一致すること。
  it('matches the display aggregate field-for-field when nothing was replayed', () => {
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 's');
    service.addEvent(apiError('m', 3, 'boom'), 's');
    service.addEvent(toolEvent(fakeToolEvent('read_file', true, 100)), 's');
    // Skills reach the metrics through their own entry point, not #record, and
    // are never replayed — they must land in the persisted counters too.
    // スキルは #record ではなく専用の入口から集計に入り、再生されることもない。
    // だから永続化されるカウンター（ライブ使用量）にも入らなければならない。
    service.recordSkillInvocation('review', true, 's');

    expect(service.getLiveMetrics()).toEqual(service.getMetrics());
    expect(service.getLiveMetrics().skills?.totalCalls).toBe(1);
    expect(service.getLiveMetrics().skills?.byName['review']).toEqual({
      count: 1,
      success: 1,
      fail: 0,
    });
  });

  // 【補足】ライブ使用量が記録する execution_id 集合（全リクエスト／成功分のみ）の検証。
  // 再生分（old-call）は含まず、snapshot はその時点のコピーで後続イベントの影響を受けず、
  // resetLiveMetrics で空になり、restore で元の集合に戻ることを確認する。
  it('tracks live execution identities through replay snapshots and reset', () => {
    service.addEvent(
      apiResponse('m', 10, [5, 2, 7, 0, 0], { execution_id: 'live-call' }),
      's',
    );
    service.addEvent(
      apiError('m', 20, 'failed', { execution_id: 'failed-call' }),
      's',
    );
    service.addReplayedEvent(
      apiResponse('m', 10, [5, 2, 7, 0, 0], { execution_id: 'old-call' }),
      's',
    );
    const snapshot = service.snapshotForReplay('other');

    expect(getRequestExecutionIds(snapshot.liveMetrics)).toEqual(
      new Set(['live-call', 'failed-call']),
    );
    expect(getSuccessfulRequestExecutionIds(snapshot.liveMetrics)).toEqual(
      new Set(['live-call']),
    );
    expect(service.getLiveMetrics()).not.toHaveProperty('requestExecutionIds');
    expect(
      getRequestExecutionIds(service.getLiveMetrics())?.has('old-call'),
    ).toBe(false);
    service.addEvent(
      apiResponse('m', 10, [0, 0, 0, 0, 0], {
        execution_id: 'not-in-snapshot',
      }),
      's',
    );
    expect(
      getRequestExecutionIds(snapshot.liveMetrics)?.has('not-in-snapshot'),
    ).toBe(false);
    service.resetLiveMetrics();
    expect(getRequestExecutionIds(service.getLiveMetrics())?.size ?? 0).toBe(0);
    expect(
      getSuccessfulRequestExecutionIds(service.getLiveMetrics())?.size ?? 0,
    ).toBe(0);

    service.restoreFromReplaySnapshot(snapshot);
    expect(getRequestExecutionIds(service.getLiveMetrics())).toEqual(
      new Set(['live-call', 'failed-call']),
    );
    expect(getSuccessfulRequestExecutionIds(service.getLiveMetrics())).toEqual(
      new Set(['live-call']),
    );
  });

  // 【補足】時計は 2 種類ある: sessionStartTime（会話の開始時刻。再開時は過去の時刻に復元される）と
  // runStartTime（このプロセスでの実行開始時刻）。前者を変えても後者は動かないことを確認。
  it('changes the restored conversation clock without moving the run clock', () => {
    const runStart = service.getRunStartTime().getTime();
    service.setSessionStartTime(new Date('2019-01-02T03:04:05Z'));

    expect(service.getSessionStartTime()).toEqual(
      new Date('2019-01-02T03:04:05Z'),
    );
    expect(service.getRunStartTime().getTime()).toBe(runStart);
  });

  // 【補足】プロバイダーが '__proto__' というモデル名を返しても、永続化用レコードに自前のキーとして残ること
  // （通常のオブジェクトに代入するとプロトタイプの差し替えになり、データが消える）。
  it('preserves a provider-supplied "__proto__" model key in a persisted run', () => {
    const service = new UiTelemetryService();
    service.addEvent(apiResponse('__proto__', 10, [100, 20, 120, 0, 0]), 's');

    const record = metricsToRunUsageRecord(
      's',
      '/project',
      1000,
      2000,
      service.getMetricsForSession('s'),
    );

    expect(
      Object.prototype.hasOwnProperty.call(record.models, '__proto__'),
    ).toBe(true);
    expect(record.models['__proto__']).toMatchObject({
      requests: 1,
      totalTokens: 120,
    });
  });

  // 【補足】同じセッション ID の失敗した実行が 2 つあっても、execution_id が異なれば重複排除で 1 つにまとめられず、
  // 両方のエラー遅延（40 + 60 = 100）が残ることを確認する。
  it('keeps two independent failed runs by their execution identities', () => {
    const firstService = new UiTelemetryService();
    firstService.addEvent(
      apiError('gemini', 40, 'limited', { execution_id: 'failure-a' }),
    );
    const secondService = new UiTelemetryService();
    secondService.addEvent(
      apiError('gemini', 60, 'limited', { execution_id: 'failure-b' }),
    );
    const first = metricsToRunUsageRecord(
      'failed-run',
      '/project',
      1000,
      2000,
      firstService.getLiveMetrics(),
    );
    const second = metricsToRunUsageRecord(
      'failed-run',
      '/project',
      1000,
      2000,
      secondService.getLiveMetrics(),
    );

    const records = dedupBySessionId([first, second]);

    expect(first.requestExecutionIds).toEqual(['failure-a']);
    expect(second.requestExecutionIds).toEqual(['failure-b']);
    expect(records).toHaveLength(2);
    expect(
      records.reduce(
        (sum, record) => sum + record.models['gemini']!.errorLatencyMs!,
        0,
      ),
    ).toBe(100);
  });

  // 【補足】会話記録（transcript）から再構築したレコードには、失敗した API 呼び出しが記録されていないことがある。
  // そうした「不完全な再構築レコード」で、失敗を含むライブの記録を置き換えてはならない。
  // 重複排除後もレコードは 1 件で、日別の使用量テーブルでは失敗分を含めて requests 2・apiDurationMs 150 になることを確認する。
  it('does not replace a failed run with a transcript replay missing that failure', () => {
    const success = apiResponse('gemini', 50, [50, 0, 50, 0, 0], {
      execution_id: 'shared-response',
    });
    service.addEvent(success);
    service.addEvent(
      apiError('gemini', 100, 'failed', { execution_id: 'shared-failure' }),
    );
    const live = metricsToRunUsageRecord(
      'shared-run',
      '/project',
      1000,
      2000,
      service.getLiveMetrics(),
    );
    const partial = new UiTelemetryService();
    partial.addReplayedEvent(success, 'shared-run');
    const reconstructed = {
      ...metricsToRunUsageRecord(
        'shared-run',
        '/project',
        1000,
        2000,
        partial.getMetrics(),
      ),
      runScoped: false,
      transcriptRebuild: true,
    };
    const reduced = dedupBySessionId([reconstructed, live]);
    const day = localDateKey(live.timestamp);
    const ledger = new Map([
      [
        day,
        new Map([
          [
            'gemini',
            {
              requests: 1,
              inputTokens: 50,
              outputTokens: 0,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: 50,
              apiDurationMs: 50,
            },
          ],
        ]),
      ],
    ]);

    const table = buildUsageDayTable(reduced, ledger);

    expect(reduced).toHaveLength(1);
    expect(table.get(day)?.get('gemini')).toMatchObject({
      requests: 2,
      apiDurationMs: 150,
      totalTokens: 50,
    });
  });

  // 【補足】API 呼び出しは一致していても、再構築レコードにツール呼び出しやファイル変更行数が欠けている場合、
  // ライブの記録が持つツール・ファイル情報を捨ててはならないことを確認する。
  it('does not discard known tools and files when an identical API replay is incomplete', () => {
    const response = apiResponse('gemini', 50, [50, 0, 50, 0, 0], {
      execution_id: 'same-api-call',
    });
    service.addEvent(response);
    const tool = new ToolCallEvent(createFakeCompletedToolCall('edit', true));
    tool.metadata = {
      model_added_lines: 7,
      model_removed_lines: 3,
    };
    service.addEvent(toolEvent(tool));
    const live = metricsToRunUsageRecord(
      'tool-and-file-run',
      '/project',
      1000,
      2000,
      service.getLiveMetrics(),
    );
    const partial = new UiTelemetryService();
    partial.addReplayedEvent(response, 'tool-and-file-run');
    const reconstructed = {
      ...metricsToRunUsageRecord(
        'tool-and-file-run',
        '/project',
        1000,
        2000,
        partial.getMetrics(),
      ),
      runScoped: false,
      transcriptRebuild: true,
    };

    const records = dedupBySessionId([reconstructed, live]);

    expect(records).toHaveLength(1);
    expect(records[0]!.tools.totalCalls).toBe(1);
    expect(records[0]!.files.linesAdded).toBe(7);
    expect(records[0]!.files.linesRemoved).toBe(3);
  });

  // 【補足】reset() はライブ使用量と表示用集計の両方を消す。
  it('clears live usage on reset', () => {
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 's');
    service.reset();

    expect(requests(service.getLiveMetrics())).toBe(0);
    expect(requests(service.getMetrics())).toBe(0);
  });

  // 【補足】setSessionStartTime(date, sessionId) は 'update' イベントに時計の持ち主（clockSessionId）を付けて通知する。
  // セッション ID を渡さない従来の呼び方では undefined になる（後方互換）。
  it('tags a restored clock with its owner and preserves legacy updates', () => {
    const owners: Array<string | undefined> = [];
    const capture = (event: { clockSessionId?: string }) => {
      owners.push(event.clockSessionId);
    };
    service.on('update', capture);

    service.setSessionStartTime(
      new Date('2019-01-02T03:04:05.000Z'),
      'target-session',
    );
    service.setSessionStartTime(new Date('2019-01-03T03:04:05.000Z'));

    service.off('update', capture);
    expect(owners).toEqual(['target-session', undefined]);
    expect(service.getSessionStartTime()).toEqual(
      new Date('2019-01-03T03:04:05.000Z'),
    );
  });

  // 【補足】時刻が同じでも持ち主のセッションが変われば通知すること（UI が別セッションの時計を表示し続けないように）。
  it('notifies a new clock owner at the same timestamp', () => {
    const owners: Array<string | undefined> = [];
    const capture = (event: { clockSessionId?: string }) => {
      owners.push(event.clockSessionId);
    };
    service.on('update', capture);
    const start = new Date('2020-01-01T00:00:00.000Z');
    try {
      service.setSessionStartTime(start, 'session-a');
      service.setSessionStartTime(new Date(start), 'session-b');
      expect(owners).toEqual(['session-a', 'session-b']);
    } finally {
      service.off('update', capture);
    }
  });

  // 【補足】resetLiveMetrics() はライブ使用量と runStartTime だけをリセットし、表示用集計と sessionStartTime は残す。
  // 一方 reset() は両方の時計を現在時刻にする。フェイクタイマーで現在時刻を進めて検証している。
  it('resets a completed run and its start time without clearing the display', () => {
    service.addReplayedEvent(apiResponse('m', 10, [100, 10, 110, 0, 0]), 'b');
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 'b');
    const previousStart = service.getSessionStartTime().getTime();
    vi.useFakeTimers();
    vi.setSystemTime(previousStart + 60_000);
    try {
      service.resetLiveMetrics();

      expect(requests(service.getLiveMetrics())).toBe(0);
      expect(requests(service.getMetrics())).toBe(2);
      expect(prompt(service.getMetrics())).toBe(105);
      expect(requests(service.getMetricsForSession('b'))).toBe(2);
      expect(service.getSessionStartTime().getTime()).toBe(previousStart);
      expect(service.getRunStartTime().getTime()).toBe(previousStart + 60_000);
    } finally {
      vi.useRealTimers();
    }
    vi.useFakeTimers();
    vi.setSystemTime(previousStart + 120_000);
    try {
      service.reset();
      expect(service.getSessionStartTime().getTime()).toBe(
        previousStart + 120_000,
      );
      expect(service.getRunStartTime().getTime()).toBe(previousStart + 120_000);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】放棄された切り替えを取り消すと、ライブ使用量と 2 つの時計が切り替え前に戻ること。
  // 時計は同じ値（toEqual）だが別インスタンス（not.toBe）で返る＝スナップショットの Date を共有しない防御的コピー。
  it('restores live usage when an abandoned swap is undone', () => {
    service.addEvent(apiResponse('m', 10, [5, 2, 7, 0, 0]), 'a');
    const snapshot = service.snapshotForReplay('b', 'a');
    vi.useFakeTimers();
    vi.advanceTimersByTime(60_000);
    service.resetLiveMetrics();
    service.setSessionStartTime(
      new Date(snapshot.sessionStartTime.getTime() + 60_000),
    );
    try {
      // The abandoned swap replays history and accrues a live turn of its own.
      // 放棄された切り替えは履歴を再生し、さらに自分自身のライブなターンも積み上げる。
      service.addReplayedEvent(apiResponse('m', 10, [900, 9, 909, 0, 0]), 'b');
      service.addEvent(apiResponse('m', 10, [7, 1, 8, 0, 0]), 'b');
      expect(prompt(service.getLiveMetrics())).toBe(7);

      service.restoreFromReplaySnapshot(snapshot);

      expect(prompt(service.getLiveMetrics())).toBe(5);
      expect(prompt(service.getMetrics())).toBe(5);
      expect(service.getRunStartTime()).toEqual(snapshot.runStartTime);
      expect(service.getRunStartTime()).not.toBe(snapshot.runStartTime);
      expect(service.getSessionStartTime()).toEqual(snapshot.sessionStartTime);
      expect(service.getSessionStartTime()).not.toBe(snapshot.sessionStartTime);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】execution_id 集合はメモリ保護のため上限 MAX_TRACKED_EXECUTION_IDS 件。超えたら集合ごと捨てて
  // 「溢れた（追跡不能）」状態にする（undefined を返す）。中途半端な集合を残すと、重複排除が誤った判断をするため。
  // snapshot/restore でも溢れ状態が保たれ、resetLiveMetrics で新しい集合からやり直せることを確認する。
  it('caps tracked execution id sets at MAX_TRACKED_EXECUTION_IDS and preserves overflow across replay snapshots', () => {
    for (let i = 0; i < MAX_TRACKED_EXECUTION_IDS; i++) {
      service.addEvent(
        apiResponse('m', 1, [1, 1, 2, 0, 0], { execution_id: `exec-${i}` }),
        'long-session',
      );
    }
    // Re-recording an already-tracked id does not trigger overflow.
    // 既に追跡中の ID を再度記録しても溢れは起きない。
    service.addEvent(
      apiResponse('m', 1, [1, 1, 2, 0, 0], { execution_id: 'exec-0' }),
      'long-session',
    );
    expect(getRequestExecutionIds(service.getLiveMetrics())?.size).toBe(
      MAX_TRACKED_EXECUTION_IDS,
    );
    expect(
      getSuccessfulRequestExecutionIds(service.getLiveMetrics())?.size,
    ).toBe(MAX_TRACKED_EXECUTION_IDS);

    // One additional distinct id overflows and drops both sets cleanly.
    // 新しい ID をもう 1 つ追加すると溢れ、両方の集合がきれいに破棄される。
    service.addEvent(
      apiResponse('m', 1, [1, 1, 2, 0, 0], { execution_id: 'exec-overflow' }),
      'long-session',
    );
    expect(getRequestExecutionIds(service.getLiveMetrics())).toBeUndefined();
    expect(
      getSuccessfulRequestExecutionIds(service.getLiveMetrics()),
    ).toBeUndefined();
    expect(getRequestExecutionIds(service.getMetrics())).toBeUndefined();
    expect(
      getRequestExecutionIds(service.getMetricsForSession('long-session')),
    ).toBeUndefined();

    // Snapshot/restore preserves overflowed state so clones never resurrect a partial set.
    // snapshot/restore でも溢れ状態を保つので、コピーから中途半端な集合が復活することはない。
    const snapshot = service.snapshotForReplay('other', 'long-session');
    service.restoreFromReplaySnapshot(snapshot);
    service.addEvent(
      apiResponse('m', 1, [1, 1, 2, 0, 0], {
        execution_id: 'exec-after-restore',
      }),
      'long-session',
    );
    expect(getRequestExecutionIds(service.getLiveMetrics())).toBeUndefined();
    expect(
      getSuccessfulRequestExecutionIds(service.getLiveMetrics()),
    ).toBeUndefined();

    // Resetting live metrics starts a fresh bounded bucket.
    // ライブ使用量をリセットすると、上限付きの新しいバケットから始まる。
    service.resetLiveMetrics();
    service.addEvent(
      apiResponse('m', 1, [1, 1, 2, 0, 0], { execution_id: 'exec-fresh' }),
      'long-session',
    );
    expect(getRequestExecutionIds(service.getLiveMetrics())).toEqual(
      new Set(['exec-fresh']),
    );
    expect(getSuccessfulRequestExecutionIds(service.getLiveMetrics())).toEqual(
      new Set(['exec-fresh']),
    );
  });

  // 【補足】セッション別のライブ使用量（getLiveMetricsForSession）と実行開始時刻（getRunStartTimeForSession）の検証。
  // 再生・台帳復元された過去分では作られず、ライブイベントが来た時点で作られ、そのセッションにだけ計上される。
  // snapshot/restore で往復でき、removeSession でそのセッション分だけ消えることを、時刻を固定して順に確認する。
  it('tracks per-session live metrics and run start time separately from replayed and restored history', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-25T10:00:00.000Z'));

      // Replayed and restored historical metrics must not enter live buckets.
      // 再生・復元された過去の集計は、ライブのバケットに入ってはならない。
      service.addReplayedEvent(
        apiResponse('m', 50, [1000, 200, 1200, 0, 0], {
          execution_id: 'replayed-1',
        }),
        'sess-a',
      );
      service.restoreSessionModelMetrics('sess-b', {
        m: {
          api: { totalRequests: 5, totalErrors: 0, totalLatencyMs: 500 },
          tokens: {
            prompt: 5000,
            candidates: 500,
            total: 5500,
            cached: 0,
            thoughts: 0,
          },
          bySource: {},
        },
      });
      expect(service.getLiveMetricsForSession('sess-a')).toBeUndefined();
      expect(service.getRunStartTimeForSession('sess-a')).toBeUndefined();
      expect(service.getLiveMetricsForSession('sess-b')).toBeUndefined();

      // Live API response and skill invocation populate only the owning session.
      // ライブの API 応答とスキル実行は、それが属するセッションにだけ計上される。
      vi.setSystemTime(new Date('2026-11-25T10:05:00.000Z'));
      service.addEvent(
        apiResponse('m', 10, [40, 20, 60, 0, 0], { execution_id: 'live-a-1' }),
        'sess-a',
      );
      service.recordSkillInvocation('review', true, 'sess-a');

      vi.setSystemTime(new Date('2026-11-25T10:06:00.000Z'));
      service.addEvent(
        apiResponse('m', 20, [70, 30, 100, 0, 0], { execution_id: 'live-b-1' }),
        'sess-b',
      );

      const liveA = service.getLiveMetricsForSession('sess-a');
      expect(liveA?.models['m']?.api.totalRequests).toBe(1);
      expect(liveA?.models['m']?.tokens.total).toBe(60);
      expect(liveA?.skills?.totalCalls).toBe(1);
      expect(getRequestExecutionIds(liveA!)).toEqual(new Set(['live-a-1']));
      expect(service.getRunStartTimeForSession('sess-a')?.toISOString()).toBe(
        '2026-11-25T10:05:00.000Z',
      );

      const liveB = service.getLiveMetricsForSession('sess-b');
      expect(liveB?.models['m']?.api.totalRequests).toBe(1);
      expect(liveB?.models['m']?.tokens.total).toBe(100);
      expect(service.getRunStartTimeForSession('sess-b')?.toISOString()).toBe(
        '2026-11-25T10:06:00.000Z',
      );

      // Snapshot and restore round-trips per-session live metrics and clock.
      // snapshot と restore で、セッション別のライブ使用量と時計が往復（元どおりに復元）できる。
      const snapshot = service.snapshotForReplay('sess-c', 'sess-a');
      service.resetSession('sess-a');
      expect(service.getLiveMetricsForSession('sess-a')).toBeUndefined();
      service.restoreFromReplaySnapshot(snapshot);
      expect(
        service.getLiveMetricsForSession('sess-a')?.models['m']?.tokens.total,
      ).toBe(60);
      expect(service.getRunStartTimeForSession('sess-a')?.toISOString()).toBe(
        '2026-11-25T10:05:00.000Z',
      );

      // Removing sess-a clears only sess-a, leaving sess-b untouched.
      // sess-a を削除しても消えるのは sess-a だけで、sess-b はそのまま。
      service.removeSession('sess-a');
      expect(service.getLiveMetricsForSession('sess-a')).toBeUndefined();
      expect(service.getRunStartTimeForSession('sess-a')).toBeUndefined();
      expect(
        service.getLiveMetricsForSession('sess-b')?.models['m']?.tokens.total,
      ).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });
});

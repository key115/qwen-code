/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: _first-output-benchmark.ts（daemon の最初の出力までの時間ベンチマークの純粋ロジック）の
// 単体テスト。実プロセスは起動せず、合成した daemon イベントや数値を与えて、
// 設定値の検証・イベント分類・FirstOutputTracker の状態遷移・所要時間計算・統計と判定・
// プロトタイプゲート・Markdown レポート生成が仕様どおりかを確認する。
// 本番の計測ランナー integration-tests/cli/qwen-daemon-first-output-benchmark.test.ts の判定根拠を固定する役目を持つ。
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BOOTSTRAP_ITERATIONS,
  FIRST_OUTPUT_BENCHMARK_VERSION,
  FirstOutputTracker,
  classifyFirstOutputEvent,
  computeFirstOutputSessionTimings,
  evaluateSingleBundlePrototypeGate,
  findInvalidTimings,
  measuredPairCountForDwell,
  nullablePercentiles,
  parseBenchmarkPostSessionDwell,
  pairedCandidateControlStats,
  percentiles,
  renderFirstOutputBenchmarkMarkdown,
  validateExpectedFinalText,
  validatePromptAcceptance,
  type BenchmarkDaemonEvent,
  type FirstOutputBenchmarkArtifactV2,
  type FirstOutputSessionTimings,
  type PairedMetricSample,
} from './_first-output-benchmark.js';

// 【補足】待機時間とペア数の組み合わせ規則の検証。0/100ms は判定用の 30 ペア、500ms は診断用の 10 ペアで、
// 食い違う指定は例外にして「診断実行を判定実行と誤認する」ことを防ぐ。
describe('measuredPairCountForDwell', () => {
  it('uses 30 decision pairs except for the 500ms diagnostic', () => {
    expect(measuredPairCountForDwell(0)).toBe(30);
    expect(measuredPairCountForDwell(100)).toBe(30);
    expect(measuredPairCountForDwell(500)).toBe(10);
  });

  it('rejects sample counts that could mislabel a diagnostic or decision run', () => {
    expect(() => measuredPairCountForDwell(0, '10')).toThrow(
      '0ms dwell requires exactly 30 measured pairs',
    );
    expect(() => measuredPairCountForDwell(500, '30')).toThrow(
      '500ms dwell requires exactly 10 measured pairs',
    );
    expect(() => measuredPairCountForDwell(100, '20')).toThrow(
      'expected exactly 10 or 30',
    );
  });
});

// 【補足】待機時間の環境変数は 0/100/500 のみ受け付けること、未指定なら 0 になること、
// setTimeout の上限（2^31 − 1 ms）を超える値なども拒否されることを検証する。
describe('parseBenchmarkPostSessionDwell', () => {
  it('accepts only the three benchmark scenarios', () => {
    expect(parseBenchmarkPostSessionDwell()).toBe(0);
    expect(parseBenchmarkPostSessionDwell('0')).toBe(0);
    expect(parseBenchmarkPostSessionDwell('100')).toBe(100);
    expect(parseBenchmarkPostSessionDwell('500')).toBe(500);
  });

  it('rejects unsupported and timer-overflow dwell values', () => {
    expect(() => parseBenchmarkPostSessionDwell('1')).toThrow(
      'expected exactly 0, 100, or 500',
    );
    expect(() => parseBenchmarkPostSessionDwell('2147483648')).toThrow(
      'expected exactly 0, 100, or 500',
    );
  });
});

// 【補足】以下はテスト用の daemon イベントを作るファクトリ関数群。
// sessionUpdate: 任意の session_update イベント（ACP のセッション更新を daemon が中継したもの）。
// answer / thought / userEcho / toolCall: それぞれ回答チャンク・思考チャンク・ユーザー入力エコー・ツール呼び出し。
// turnComplete / turnError: ターンの正常完了・エラー終了を表す終端イベント。
function sessionUpdate(
  promptId: string,
  update: Record<string, unknown>,
  id = 1,
  meta?: Record<string, unknown>,
): BenchmarkDaemonEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    promptId,
    data: { sessionId: 'session-1', update },
    ...(meta ? { _meta: meta } : {}),
  };
}

function answer(promptId: string, text: string, id = 1): BenchmarkDaemonEvent {
  return sessionUpdate(
    promptId,
    {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
    },
    id,
  );
}

function thought(promptId: string, text: string, id = 1): BenchmarkDaemonEvent {
  return sessionUpdate(
    promptId,
    {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text },
    },
    id,
  );
}

function userEcho(promptId: string, id = 1): BenchmarkDaemonEvent {
  return sessionUpdate(
    promptId,
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'benchmark prompt' },
    },
    id,
  );
}

function toolCall(promptId: string, id = 1): BenchmarkDaemonEvent {
  return sessionUpdate(
    promptId,
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'Read file',
    },
    id,
  );
}

function turnComplete(promptId: string, id = 10): BenchmarkDaemonEvent {
  return {
    id,
    v: 1,
    type: 'turn_complete',
    promptId,
    data: {
      sessionId: 'session-1',
      promptId,
      stopReason: 'end_turn',
    },
  };
}

function turnError(
  promptId: string,
  message: string,
  id = 10,
): BenchmarkDaemonEvent {
  return {
    id,
    v: 1,
    type: 'turn_error',
    promptId,
    data: {
      sessionId: 'session-1',
      promptId,
      code: 'provider_error',
      message,
    },
  };
}

// 【補足】イベント分類の検証。何を「最初の出力」と数えるかが指標の定義そのものなので、
// 数えるべきもの（回答・思考・ツール呼び出し）と数えてはいけないもの（空・リプレイ・診断・エコー等）を網羅的に確認する。
describe('classifyFirstOutputEvent', () => {
  // 【補足】空でない回答テキストが answer_text 出力になり、受信時刻とは独立したサーバー時刻（_meta.serverTimestamp）が
  // ミリ秒に変換されて保持されることを確認する。
  it('classifies non-empty answer text and preserves the receive-independent server timestamp', () => {
    const event = answer('prompt-1', 'hello');
    event._meta = { serverTimestamp: '2026-07-27T00:00:00.000Z' };

    expect(classifyFirstOutputEvent(event, 'prompt-1')).toEqual({
      type: 'output',
      kind: 'answer_text',
      text: 'hello',
      toolCallId: null,
      serverTimestampMs: Date.parse('2026-07-27T00:00:00.000Z'),
    });
  });

  // 【補足】思考テキストとツール呼び出しも「最初の出力」として数えることを確認する（ユーザーから見て応答が始まった時点）。
  it('classifies thought text and an initial tool call as output', () => {
    expect(
      classifyFirstOutputEvent(thought('prompt-1', 'thinking'), 'prompt-1'),
    ).toMatchObject({
      type: 'output',
      kind: 'thought_text',
      text: 'thinking',
    });
    expect(
      classifyFirstOutputEvent(toolCall('prompt-1'), 'prompt-1'),
    ).toMatchObject({
      type: 'output',
      kind: 'tool_call',
      toolCallId: 'call-1',
    });
  });

  // 【補足】除外すべきイベントがすべて ignore になることを確認する: 空テキスト、履歴リプレイ、
  // todo_stop_guard や未知の source でも qwenDiscreteMessage が付いたローカル状態表示、バックグラウンド通知、
  // スラッシュコマンド出力、コンテキスト圧縮通知、ユーザーエコー、tool_call_update、ID やタイトルを欠くツール呼び出し、
  // 出力と無関係な replay_complete。これらを数えると最初の出力時刻が不当に早く見えてしまう。
  it('excludes empty, replayed, diagnostic, user, and update-only frames', () => {
    const excluded = [
      sessionUpdate('prompt-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { usage: { totalTokens: 1 } },
      }),
      sessionUpdate('prompt-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'old answer' },
        _meta: { qwenTranscript: { sourceRecordIds: ['record-1'] } },
      }),
      sessionUpdate('prompt-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'status' },
        _meta: {
          source: 'todo_stop_guard',
          qwenDiscreteMessage: true,
        },
      }),
      sessionUpdate('prompt-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'future local status' },
        _meta: {
          source: 'future_local_status',
          qwenDiscreteMessage: true,
        },
      }),
      sessionUpdate('prompt-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'background task finished' },
        _meta: { source: 'background_notification' },
      }),
      sessionUpdate('prompt-1', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'local command output' },
        _meta: { source: 'slash_command' },
      }),
      answer(
        'prompt-1',
        'IMPORTANT: This conversation approached the input token limit. ' +
          'A compressed context will be sent for future messages.',
      ),
      sessionUpdate('prompt-1', {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'echo' },
      }),
      sessionUpdate('prompt-1', {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
      }),
      sessionUpdate('prompt-1', {
        sessionUpdate: 'tool_call',
        toolCallId: '',
        title: 'Malformed tool call',
      }),
      sessionUpdate('prompt-1', {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-without-title',
      }),
      {
        v: 1,
        type: 'replay_complete',
        promptId: 'prompt-1',
        data: {},
      },
    ];

    for (const event of excluded) {
      expect(classifyFirstOutputEvent(event, 'prompt-1').type).toBe('ignore');
    }
  });

  // 【補足】promptId の厳密な対応付けの検証。別プロンプトの出力、data 内の promptId だけが異なる終端、
  // イベント外側の promptId が欠けた終端は、いずれも wrong_prompt_id で無視される。
  it('requires exact prompt correlation for output and terminal events', () => {
    expect(
      classifyFirstOutputEvent(answer('other-prompt', 'wrong'), 'prompt-1'),
    ).toEqual({ type: 'ignore', reason: 'wrong_prompt_id' });

    const wrongNestedPrompt = turnComplete('prompt-1');
    (wrongNestedPrompt.data as Record<string, unknown>)['promptId'] =
      'other-prompt';
    expect(classifyFirstOutputEvent(wrongNestedPrompt, 'prompt-1')).toEqual({
      type: 'ignore',
      reason: 'wrong_prompt_id',
    });

    const missingEnvelopePrompt = turnComplete('prompt-1');
    delete missingEnvelopePrompt.promptId;
    expect(classifyFirstOutputEvent(missingEnvelopePrompt, 'prompt-1')).toEqual(
      {
        type: 'ignore',
        reason: 'wrong_prompt_id',
      },
    );
  });
});

// 【補足】FirstOutputTracker の状態遷移の検証。push の第 2 引数は受信時刻（ms）で、テストでは任意の数値を使う。
describe('FirstOutputTracker', () => {
  // 【補足】思考が先に来た場合、firstOutput は思考、firstAnswer は最初の回答チャンクと別々に記録され、
  // 最終回答テキストは回答チャンクを連結したものになることを確認する。
  it('tracks thought as first output and later answer separately', () => {
    const tracker = new FirstOutputTracker();
    tracker.acceptPrompt('prompt-1');
    tracker.push(thought('prompt-1', 'thinking', 1), 20);
    tracker.push(answer('prompt-1', 'final ', 2), 30);
    tracker.push(answer('prompt-1', 'answer', 3), 40);
    tracker.push(turnComplete('prompt-1', 4), 50);

    expect(tracker.snapshot()).toMatchObject({
      firstOutput: {
        kind: 'thought_text',
        receivedAtMs: 20,
        text: 'thinking',
      },
      firstAnswer: {
        kind: 'answer_text',
        receivedAtMs: 30,
        text: 'final ',
      },
      finalAnswerText: 'final answer',
      runEligible: true,
      answerMetricEligible: true,
      failureCode: null,
    });
  });

  // 【補足】HTTP の受理応答（promptId 判明）より先に SSE イベントが届く競合を再現する。
  // 受理前のイベントはバッファされ、acceptPrompt 時に promptId で絞り込んで 1 回だけ処理されること、
  // 同じ promptId での acceptPrompt の再呼び出しは無害（冪等）であることを確認する。
  it('buffers events that precede HTTP acceptance and filters by the accepted promptId once', () => {
    const tracker = new FirstOutputTracker();
    tracker.push(answer('other-prompt', 'wrong', 1), 10);
    tracker.push(answer('prompt-1', 'right', 2), 11);
    tracker.push(turnComplete('prompt-1', 3), 12);

    expect(tracker.snapshot().firstOutput).toBeNull();
    tracker.acceptPrompt('prompt-1');
    tracker.acceptPrompt('prompt-1');

    expect(tracker.snapshot()).toMatchObject({
      bufferedEventCount: 0,
      bufferedBeforeAcceptanceCount: 3,
      matchingEventCount: 2,
      matchingTerminalCount: 1,
      firstOutput: {
        eventId: 2,
        text: 'right',
        receivedAtMs: 11,
      },
      finalAnswerText: 'right',
      runEligible: true,
    });
  });

  // 【補足】ユーザーエコーは別プロンプト・リプレイ（イベント側/更新側どちらのメタでも）を除いた最初の 1 件だけを記録し、
  // モデル出力（matchingEventCount）には数えないことを確認する。
  it('records the matching relayed user echo without counting it as model output', () => {
    const tracker = new FirstOutputTracker();
    tracker.push(userEcho('other-prompt', 1), 9);
    const replayEcho = userEcho('prompt-1', 2);
    replayEcho._meta = { 'qwen.session.recordId': 'replay-record' };
    tracker.push(replayEcho, 9.5);
    const updateLevelReplayedEcho = sessionUpdate(
      'prompt-1',
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'benchmark prompt' },
        _meta: { qwenTranscript: { sourceRecordIds: ['record-1'] } },
      },
      6,
    );
    tracker.push(updateLevelReplayedEcho, 9.6);
    tracker.push(userEcho('prompt-1', 3), 10);
    tracker.push(userEcho('prompt-1', 7), 15);
    tracker.push(answer('prompt-1', 'answer', 4), 20);
    tracker.push(turnComplete('prompt-1', 5), 30);
    tracker.acceptPrompt('prompt-1');

    expect(tracker.snapshot()).toMatchObject({
      userEcho: { eventId: 3, receivedAtMs: 10 },
      matchingEventCount: 2,
      firstOutput: { eventId: 4, receivedAtMs: 20 },
      runEligible: true,
    });
  });

  // 【補足】出力が 1 件も無いまま turn_complete が来たら terminal_before_first_output で失敗とし、
  // 終端後に届いた出力は無視されることを確認する。
  it('fails a clean terminal that arrives before qualifying output', () => {
    const tracker = new FirstOutputTracker();
    tracker.acceptPrompt('prompt-1');
    tracker.push(turnComplete('prompt-1'), 25);
    tracker.push(answer('prompt-1', 'too late'), 30);

    expect(tracker.snapshot()).toMatchObject({
      firstOutput: null,
      finalAnswerText: null,
      terminal: { kind: 'complete', receivedAtMs: 25 },
      failureCode: 'terminal_before_first_output',
      runEligible: false,
    });
  });

  // 【補足】turn_error で終わった場合も途中までの回答テキストを保持し（調査用）、失敗コードは turn_error になることを確認する。
  it('preserves partial final answer text when turn_error terminates the run', () => {
    const tracker = new FirstOutputTracker();
    tracker.acceptPrompt('prompt-1');
    tracker.push(answer('prompt-1', 'partial ', 1), 10);
    tracker.push(answer('prompt-1', 'answer', 2), 11);
    tracker.push(turnError('prompt-1', 'provider unavailable', 3), 12);

    expect(tracker.snapshot()).toMatchObject({
      finalAnswerText: 'partial answer',
      terminal: {
        kind: 'error',
        code: 'provider_error',
        message: 'provider unavailable',
      },
      failureCode: 'turn_error',
      failureMessage: 'provider unavailable',
      runEligible: false,
    });
  });

  // 【補足】ツール呼び出しだけで回答テキストが無い成功実行は、実行としては有効（runEligible）だが
  // 回答到達時間の指標からは除外される（answerMetricEligible: false）こと、
  // および nullablePercentiles が null を欠測として数え分布から外すことを確認する。
  it('keeps a successful tool-call-only run eligible while excluding its null answer metric', () => {
    const tracker = new FirstOutputTracker();
    tracker.acceptPrompt('prompt-1');
    tracker.push(toolCall('prompt-1'), 10);
    tracker.push(turnComplete('prompt-1'), 20);

    expect(tracker.snapshot()).toMatchObject({
      firstOutput: { kind: 'tool_call' },
      firstAnswer: null,
      finalAnswerText: null,
      runEligible: true,
      answerMetricEligible: false,
    });
    expect(nullablePercentiles([12, null, 18])).toEqual({
      totalCount: 3,
      eligibleCount: 2,
      missingCount: 1,
      distribution: {
        count: 2,
        p50: 12,
        p90: 18,
        p99: 18,
        mean: 15,
        min: 12,
        max: 18,
      },
    });
  });

  // 【補足】受理前バッファの上限（ここでは 1）を超えると event_buffer_overflow で失敗し、
  // 溢れたイベントは捨てられる（最初の 1 件だけ処理される）ことを確認する。
  it('reports bounded pre-acceptance buffering overflow', () => {
    const tracker = new FirstOutputTracker({ maxBufferedEvents: 1 });
    tracker.push(answer('prompt-1', 'first'), 10);
    tracker.push(answer('prompt-1', 'overflow'), 11);
    tracker.acceptPrompt('prompt-1');

    expect(tracker.snapshot()).toMatchObject({
      firstOutput: { text: 'first' },
      failureCode: 'event_buffer_overflow',
      runEligible: false,
    });
  });

  // 【補足】後から turn_error が来ても、最初の原因（バッファ溢れ）の失敗コードとメッセージが上書きされないことを確認する。
  it('preserves the first causal tracker failure', () => {
    const tracker = new FirstOutputTracker({ maxBufferedEvents: 1 });
    tracker.push(answer('prompt-1', 'first'), 10);
    tracker.push(answer('prompt-1', 'overflow'), 11);
    tracker.acceptPrompt('prompt-1');
    tracker.push(turnError('prompt-1', 'later failure'), 12);

    expect(tracker.snapshot()).toMatchObject({
      failureCode: 'event_buffer_overflow',
      failureMessage: 'More than 1 events arrived before prompt acceptance',
      terminal: { kind: 'error' },
    });
  });
});

// 【補足】所要時間の妥当性チェックの検証。負になりうる 2 区間（受理→プロバイダー到着、エコー→プロバイダー到着）
// だけは負値を許し、それ以外の負値・非有限値はすべて列挙されることを確認する。
// makeTimings は全項目に正常値を入れた所要時間を作り、overrides で一部だけ差し替えるヘルパー。
describe('findInvalidTimings', () => {
  function makeTimings(
    overrides: Partial<FirstOutputSessionTimings> = {},
  ): FirstOutputSessionTimings {
    return {
      processToSessionReadyMs: 10,
      sseReadyToPromptMs: 5,
      promptToAcceptanceMs: 4,
      acceptanceToProviderRequestArrivalMs: 16,
      promptToUserEchoMs: 6,
      userEchoToProviderRequestArrivalMs: 14,
      daemonPromptQueueWaitMs: 1,
      promptToProviderRequestArrivalMs: 20,
      promptToFirstModelOutputMs: 30,
      promptToFirstAnswerTextMs: 35,
      providerReadyToFirstModelOutputMs: 8,
      processToFirstModelOutputMs: 40,
      promptToTerminalMs: 50,
      ...overrides,
    };
  }

  it('treats finite non-negative and null timings as valid', () => {
    expect(findInvalidTimings(makeTimings())).toEqual([]);
    expect(
      findInvalidTimings(
        makeTimings({
          promptToFirstAnswerTextMs: null,
          promptToTerminalMs: 0,
        }),
      ),
    ).toEqual([]);
  });

  it('allows Provider arrival before the client reads prompt acceptance', () => {
    expect(
      findInvalidTimings(
        makeTimings({ acceptanceToProviderRequestArrivalMs: -2 }),
      ),
    ).toEqual([]);
  });

  it('allows Provider arrival before the relayed user echo is received', () => {
    expect(
      findInvalidTimings(
        makeTimings({ userEchoToProviderRequestArrivalMs: -2 }),
      ),
    ).toEqual([]);
  });

  it('collects every invalid timing instead of stopping at the first', () => {
    const invalid = findInvalidTimings(
      makeTimings({
        sseReadyToPromptMs: -1,
        daemonPromptQueueWaitMs: -2,
        promptToFirstModelOutputMs: Number.NaN,
      }),
    );
    expect(invalid).toHaveLength(3);
    expect(invalid).toEqual([
      ['sseReadyToPromptMs', -1],
      ['daemonPromptQueueWaitMs', -2],
      ['promptToFirstModelOutputMs', Number.NaN],
    ]);
  });
});

// 【補足】タイムスタンプから所要時間への変換の検証。すべて親プロセス（ベンチマークランナー）の時計で測った時刻を使い、
// プロンプト受理とプロバイダー到着を別区間として分けること、到着が受理より先なら負の値をそのまま残すことを確認する。
describe('computeFirstOutputSessionTimings', () => {
  it('splits prompt acceptance from Provider arrival on the parent clock', () => {
    const timings = computeFirstOutputSessionTimings(
      {
        sessionCreateStart: 105,
        sessionReady: 130,
        sseReady: 135,
        promptStart: 140,
        promptAccepted: 148,
        userEcho: 150,
        providerRequestArrival: 240,
        providerReady: 290,
        firstModelOutput: 310,
        firstAnswerText: 312,
        terminal: 320,
      },
      100,
      2,
    );

    expect(timings).toMatchObject({
      promptToAcceptanceMs: 8,
      acceptanceToProviderRequestArrivalMs: 92,
      promptToUserEchoMs: 10,
      userEchoToProviderRequestArrivalMs: 90,
      daemonPromptQueueWaitMs: 2,
      promptToProviderRequestArrivalMs: 100,
    });
    expect(
      timings.promptToAcceptanceMs! +
        timings.acceptanceToProviderRequestArrivalMs!,
    ).toBe(timings.promptToProviderRequestArrivalMs);
  });

  it('keeps a negative acceptance offset when Provider arrival wins the race', () => {
    const timings = computeFirstOutputSessionTimings(
      {
        sessionCreateStart: 100,
        sessionReady: 110,
        sseReady: 111,
        promptStart: 120,
        promptAccepted: 130,
        userEcho: 129,
        providerRequestArrival: 128,
        providerReady: 129,
        firstModelOutput: 131,
        firstAnswerText: 131,
        terminal: 132,
      },
      90,
      0,
    );

    expect(timings.acceptanceToProviderRequestArrivalMs).toBe(-2);
    expect(timings.userEchoToProviderRequestArrivalMs).toBe(-1);
    expect(findInvalidTimings(timings)).toEqual([]);
  });
});

// 【補足】統計処理と判定ロジックの検証。
describe('statistics', () => {
  // 【補足】最近傍順位法のパーセンタイルが期待どおりの値になること、空配列では null を返すことを確認する。
  it('calculates predictable nearest-rank percentiles', () => {
    expect(percentiles([5, 1, 4, 2, 3])).toEqual({
      count: 5,
      p50: 3,
      p90: 5,
      p99: 5,
      mean: 3,
      min: 1,
      max: 5,
    });
    expect(percentiles([])).toBeNull();
  });

  // 【補足】同じシードなら 1 万回のブートストラップ結果が完全に一致すること（再現性）、
  // および candidate が一貫して約 30ms 速いデータで CI が 0 未満となり improved と判定されることを確認する。
  it('produces deterministic seeded 10,000-iteration bootstrap statistics', () => {
    const samples: PairedMetricSample[] = [
      {
        order: 'AB',
        valid: true,
        controlMs: 120,
        candidateMs: 90,
      },
      {
        order: 'BA',
        valid: true,
        controlMs: 125,
        candidateMs: 92,
      },
      {
        order: 'AB',
        valid: true,
        controlMs: 115,
        candidateMs: 91,
      },
      {
        order: 'BA',
        valid: true,
        controlMs: 130,
        candidateMs: 95,
      },
    ];

    const first = pairedCandidateControlStats(samples, { seed: 7264 });
    const second = pairedCandidateControlStats(samples, { seed: 7264 });

    expect(first).toEqual(second);
    expect(first.bootstrapMedianCi95).toMatchObject({
      lowMs: -35,
      highMs: -24,
      iterations: DEFAULT_BOOTSTRAP_ITERATIONS,
      seed: 7264,
    });
    expect(first).toMatchObject({
      control: { p50: 120, p90: 130, p99: 130, mean: 122.5 },
      candidate: { p50: 91, p90: 95, p99: 95, mean: 92 },
      medianDeltaMs: -31.5,
      meanDeltaMs: -30.5,
      candidateWins: 4,
      controlWins: 0,
      ties: 0,
      orderSensitivity: {
        abMedianDeltaMs: -27,
        baMedianDeltaMs: -34,
      },
      decision: 'improved',
    });
  });

  // 【補足】AB 順では candidate が速く、BA 順では遅いという「実行順で結論が逆転する」データでは、
  // 順序効果ありとして inconclusive にすることを確認する（ウォームアップ等の順序依存のバイアスを結論に混ぜない）。
  it('detects material AB/BA direction reversal and makes the decision inconclusive', () => {
    const stats = pairedCandidateControlStats(
      [
        {
          order: 'AB',
          valid: true,
          controlMs: 100,
          candidateMs: 80,
        },
        {
          order: 'AB',
          valid: true,
          controlMs: 100,
          candidateMs: 82,
        },
        {
          order: 'BA',
          valid: true,
          controlMs: 100,
          candidateMs: 101,
        },
        {
          order: 'BA',
          valid: true,
          controlMs: 100,
          candidateMs: 102,
        },
      ],
      { seed: 5 },
    );

    expect(stats.orderSensitivity).toEqual({
      abEligiblePairs: 2,
      baEligiblePairs: 2,
      abMedianDeltaMs: -19,
      baMedianDeltaMs: 1.5,
      thresholdMs: 10,
      orderSensitive: true,
    });
    expect(stats.decision).toBe('inconclusive');
  });

  // 【補足】無効ペアは件数として残し、有効でも値が欠けたペアは missingMetricPairs として集計から除外されることを確認する。
  it('preserves invalid pairs and omits valid pairs missing a nullable metric', () => {
    const stats = pairedCandidateControlStats(
      [
        {
          order: 'AB',
          valid: false,
          controlMs: 100,
          candidateMs: 90,
        },
        {
          order: 'BA',
          valid: true,
          controlMs: 100,
          candidateMs: null,
        },
      ],
      { seed: 1 },
    );

    expect(stats).toMatchObject({
      totalPairs: 2,
      validPairs: 1,
      invalidPairs: 1,
      eligiblePairs: 0,
      missingMetricPairs: 1,
      decision: 'invalid',
    });
  });

  // 【補足】残りの有効ペアだけなら明らかに改善していても、無効ペアが 1 つでもあれば invalid とし、
  // 都合のよい部分集合だけで結論を出さないことを確認する。
  it('never promotes a partial comparison when any pair is invalid', () => {
    const stats = pairedCandidateControlStats(
      [
        {
          order: 'AB',
          valid: false,
          controlMs: 100,
          candidateMs: 80,
        },
        {
          order: 'AB',
          valid: true,
          controlMs: 100,
          candidateMs: 70,
        },
        {
          order: 'BA',
          valid: true,
          controlMs: 100,
          candidateMs: 70,
        },
      ],
      { seed: 1 },
    );

    expect(stats).toMatchObject({
      validPairs: 2,
      invalidPairs: 1,
      medianDeltaMs: -30,
      decision: 'invalid',
      decisionReason: 'At least one pair is invalid',
    });
  });
});

// 【補足】ランナーが依存する判定契約（プロンプト受理応答の検証、プロトタイプゲート、最終回答の検証）の検証。
describe('runner decision contracts', () => {
  // 【補足】正しい 202 応答は accepted、stopReason だけの旧形式は legacy_prompt_response、
  // 空の promptId・負/小数/NaN の lastEventId などの不正な応答は prompt_rejected になることを確認する。
  it('distinguishes accepted, legacy, and malformed prompt responses', () => {
    expect(
      validatePromptAcceptance({ promptId: 'prompt-1', lastEventId: 0 }),
    ).toEqual({
      kind: 'accepted',
      promptId: 'prompt-1',
      lastEventId: 0,
    });
    expect(validatePromptAcceptance({ stopReason: 'end_turn' })).toMatchObject({
      kind: 'failure',
      failure: { code: 'legacy_prompt_response' },
    });
    for (const malformed of [
      null,
      {},
      { promptId: '', lastEventId: 0 },
      { promptId: 'prompt-1', lastEventId: -1 },
      { promptId: 'prompt-1', lastEventId: 1.5 },
      { promptId: 'prompt-1', lastEventId: Number.NaN },
      { stopReason: 'end_turn', promptId: '' },
    ]) {
      expect(validatePromptAcceptance(malformed)).toMatchObject({
        kind: 'failure',
        failure: { code: 'prompt_rejected' },
      });
    }
  });

  // 【補足】プロトタイプゲートの境界値の検証。tightAround(c) は c の前後 ±1 に密集した 30 サンプルを作る。
  // サンプル無し → 不合格、30ms 前後（絶対しきい値 25ms 超）→ 合格、12ms で最初の出力 P50 が 100ms
  // （相対しきい値 10% = 10ms 超）→ 合格、9ms → 不合格、計測が完了していない（complete: false）→ 不合格。
  it('applies the absolute and relative prototype gates only to complete baselines', () => {
    const tightAround = (centre: number) =>
      Array.from({ length: 30 }, (_, index) => centre - 1 + (index % 3));

    expect(
      evaluateSingleBundlePrototypeGate({
        complete: true,
        coldWarmPairedDeltasMs: [],
        seed: 7264,
        coldPromptToProviderRequestP50Ms: 200,
        warmPromptToProviderRequestP50Ms: 100,
        coldPromptToFirstModelOutputP50Ms: 400,
      }),
    ).toMatchObject({
      passed: false,
      pairedMedianDeltaMs: null,
      bootstrapMedianCi95: null,
    });
    expect(
      evaluateSingleBundlePrototypeGate({
        complete: true,
        coldWarmPairedDeltasMs: tightAround(30),
        seed: 7264,
        coldPromptToProviderRequestP50Ms: 200,
        warmPromptToProviderRequestP50Ms: 100,
        coldPromptToFirstModelOutputP50Ms: 400,
      }),
    ).toMatchObject({
      passed: true,
      providerDeltaMs: 100,
      pairedMedianDeltaMs: 30,
    });
    expect(
      evaluateSingleBundlePrototypeGate({
        complete: true,
        coldWarmPairedDeltasMs: tightAround(12),
        seed: 7264,
        coldPromptToProviderRequestP50Ms: 112,
        warmPromptToProviderRequestP50Ms: 100,
        coldPromptToFirstModelOutputP50Ms: 100,
      }),
    ).toMatchObject({ passed: true, pairedMedianDeltaMs: 12 });
    expect(
      evaluateSingleBundlePrototypeGate({
        complete: true,
        coldWarmPairedDeltasMs: tightAround(9),
        seed: 7264,
        coldPromptToProviderRequestP50Ms: 109,
        warmPromptToProviderRequestP50Ms: 100,
        coldPromptToFirstModelOutputP50Ms: 100,
      }),
    ).toMatchObject({ passed: false, pairedMedianDeltaMs: 9 });
    expect(
      evaluateSingleBundlePrototypeGate({
        complete: false,
        coldWarmPairedDeltasMs: tightAround(30),
        seed: 7264,
        coldPromptToProviderRequestP50Ms: 130,
        warmPromptToProviderRequestP50Ms: 100,
        coldPromptToFirstModelOutputP50Ms: 100,
      }),
    ).toMatchObject({ passed: false });
  });

  it('fails the prototype gate when a passing point estimate has a CI that crosses the threshold', () => {
    // Median 30 ms, but the samples are bimodal at -40 and 100 ms.
    // 中央値は 30ms だが、サンプルは −40ms と 100ms の二峰性（bimodal）。
    // 【補足】点推定（中央値 30ms）はしきい値 25ms を超えるが、CI 下限が 25ms 未満なので不合格になるべき。
    const noisy = Array.from({ length: 30 }, (_, index) =>
      index % 2 === 0 ? -40 : 100,
    );
    const gate = evaluateSingleBundlePrototypeGate({
      complete: true,
      coldWarmPairedDeltasMs: noisy,
      seed: 7264,
      coldPromptToProviderRequestP50Ms: 130,
      warmPromptToProviderRequestP50Ms: 100,
      coldPromptToFirstModelOutputP50Ms: 400,
    });

    expect(gate.providerDeltaMs).toBe(30);
    expect(gate.pairedMedianDeltaMs).toBe(30);
    expect(gate.bootstrapMedianCi95?.lowMs).toBeLessThan(25);
    expect(gate.passed).toBe(false);
  });

  // 【補足】固定シードではゲートの信頼区間が毎回同じになり、シードを変えると区間も変わる（乱数が実際に効いている）ことを確認する。
  it('produces a deterministic prototype-gate interval for a fixed seed', () => {
    const deltas = Array.from({ length: 30 }, (_, index) => index);
    const input = {
      complete: true,
      coldWarmPairedDeltasMs: deltas,
      seed: 7264,
      bootstrapIterations: 200,
      coldPromptToProviderRequestP50Ms: 130,
      warmPromptToProviderRequestP50Ms: 100,
      coldPromptToFirstModelOutputP50Ms: 400,
    };

    const first = evaluateSingleBundlePrototypeGate(input);
    const second = evaluateSingleBundlePrototypeGate(input);
    expect(first).toEqual(second);
    expect(first.bootstrapMedianCi95).toMatchObject({
      lowMs: 9,
      highMs: 19.5,
      iterations: 200,
      seed: 7264,
    });

    const differentSeed = evaluateSingleBundlePrototypeGate({
      ...input,
      seed: 99,
    });
    expect(differentSeed.bootstrapMedianCi95).not.toEqual(
      first.bootstrapMedianCi95,
    );
  });

  // 【補足】反復回数 0、NaN のシード、NaN を含む差分といった不正入力は、サンプリング前に TypeError で拒否されることを確認する。
  it('rejects invalid prototype-gate inputs before sampling', () => {
    const validInput = {
      complete: true,
      coldWarmPairedDeltasMs: [30, 31, 29],
      seed: 7264,
      coldPromptToProviderRequestP50Ms: 200,
      warmPromptToProviderRequestP50Ms: 100,
      coldPromptToFirstModelOutputP50Ms: 400,
    };
    expect(() =>
      evaluateSingleBundlePrototypeGate({
        ...validInput,
        bootstrapIterations: 0,
      }),
    ).toThrow('bootstrapIterations must be a positive integer');
    expect(() =>
      evaluateSingleBundlePrototypeGate({ ...validInput, seed: Number.NaN }),
    ).toThrow('seed must be finite');
    expect(() =>
      evaluateSingleBundlePrototypeGate({
        ...validInput,
        coldWarmPairedDeltasMs: [Number.NaN],
      }),
    ).toThrow('coldWarmPairedDeltasMs must all be finite');
  });

  // 【補足】最終回答が期待と一致すれば null、異なれば安定した失敗コード wrong_final_text を返すことを確認する。
  it('maps a mismatched final answer to the stable failure code', () => {
    expect(validateExpectedFinalText('expected', 'expected')).toBeNull();
    expect(validateExpectedFinalText('actual', 'expected')).toEqual({
      code: 'wrong_final_text',
      message: 'Unexpected final answer: "actual".',
    });
  });
});

// 【補足】Markdown レポート生成の検証。`satisfies FirstOutputBenchmarkArtifactV2` は、変数の推論型を保ったまま
// その型に適合するかをコンパイル時に検査する TypeScript の構文（型注釈と違い、型を広げない）。
describe('artifact rendering', () => {
  // 【補足】paired モードのアーティファクトから判定・指標表・分布・勝敗・失敗集計が出力されること、
  // レンダリングで入力オブジェクトが変更されない（JSON 文字列が前後で同一）ことを確認する。
  // 【注意: 実装との差異】テスト名は "v1" だが、使っているのは FIRST_OUTPUT_BENCHMARK_VERSION（= 2）の V2 アーティファクト。
  it('renders v1 metric and failure summaries without mutating the artifact', () => {
    const stats = pairedCandidateControlStats(
      [
        {
          order: 'AB',
          valid: true,
          controlMs: 100,
          candidateMs: 80,
        },
      ],
      { seed: 1 },
    );
    const artifact = {
      version: FIRST_OUTPUT_BENCHMARK_VERSION,
      benchmark: 'daemon-first-output',
      mode: 'paired',
      capturedAt: '2026-07-27T00:00:00.000Z',
      harnessGitCommit: null,
      platform: {
        os: 'darwin',
        arch: 'arm64',
        nodeVersion: 'v22.0.0',
        cpuModel: 'test',
        logicalCpuCount: 8,
        availableCpuCount: 8,
        totalMemoryBytes: 1,
        loadAverage: [0, 0, 0],
      },
      config: {
        seed: 1,
        warmupPairs: 0,
        measuredPairs: 1,
        bootstrapIterations: DEFAULT_BOOTSTRAP_ITERATIONS,
        materialThresholdMs: 10,
        orderSensitivityThresholdMs: 10,
        providerDelayMs: 50,
        providerConnection: 'close-per-response',
        postSessionDwellMs: 0,
        promptShape: 'reply',
        expectedAnswer: 'ok',
        maxBufferedEvents: 256,
        providerRequestsPerSession: 1,
        timeoutsMs: {},
        variants: {
          control: {
            cliPath: '/control',
            realpath: '/control',
            sha256: 'control-hash',
            compileCache: {
              policy: 'fixed-private-per-variant-warmed',
              directory: '/cache/control',
            },
          },
          candidate: {
            cliPath: '/candidate',
            realpath: '/candidate',
            sha256: 'candidate-hash',
            compileCache: {
              policy: 'fixed-private-per-variant-warmed',
              directory: '/cache/candidate',
            },
          },
        },
      },
      warmups: [],
      pairs: [],
      summary: {
        expectedPairs: 1,
        validPairs: 1,
        invalidPairs: 0,
        failuresByCode: { turn_error: 1 },
        metrics: {
          promptToFirstModelOutputMs: {
            all: null,
            bySession: { session_1: stats },
          },
        },
        decision: {
          outcome: 'improved',
          scope: 'primary_metric_only',
          publicationGateEvaluated: false,
          primaryMetric: 'processToFirstModelOutputMs',
          primarySession: 1,
          reasons: ['Candidate is faster'],
        },
      },
    } satisfies FirstOutputBenchmarkArtifactV2;
    const before = JSON.stringify(artifact);

    const markdown = renderFirstOutputBenchmarkMarkdown(artifact);

    expect(markdown).toContain('Primary metric decision: **improved**');
    expect(markdown).toContain('| promptToFirstModelOutputMs |');
    expect(markdown).toContain('Control p50/p90/p99/mean');
    expect(markdown).toContain('Wins candidate/control/ties');
    expect(markdown).toContain('80.0/80.0/80.0/80.0');
    expect(markdown).toContain('- turn_error: 1');
    expect(JSON.stringify(artifact)).toBe(before);
  });

  // 【補足】設定エラーで計測自体ができなかった failed モードのアーティファクトでも、失敗コードを含むレポートが出せることを確認する。
  it('renders a fatal configuration artifact', () => {
    const artifact = {
      version: FIRST_OUTPUT_BENCHMARK_VERSION,
      benchmark: 'daemon-first-output',
      mode: 'failed',
      capturedAt: '2026-07-27T00:00:00.000Z',
      harnessGitCommit: null,
      platform: {
        os: 'linux',
        arch: 'x64',
        nodeVersion: 'v22.0.0',
        cpuModel: 'test',
        logicalCpuCount: 2,
        availableCpuCount: 2,
        totalMemoryBytes: 1,
        loadAverage: [0, 0, 0],
      },
      config: { requestedMode: 'unknown' },
      failure: {
        code: 'invalid_configuration',
        message: 'bundle path is missing',
      },
      summary: {
        failuresByCode: { invalid_configuration: 1 },
        decision: {
          outcome: 'invalid',
          reasons: ['bundle path is missing'],
        },
      },
    } satisfies FirstOutputBenchmarkArtifactV2;

    expect(renderFirstOutputBenchmarkMarkdown(artifact)).toContain(
      'Failure: invalid_configuration',
    );
  });
});

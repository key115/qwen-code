/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: log-to-span-processor.ts の LogToSpanProcessor（ログレコード→スパン変換ブリッジ）の単体テスト。
// LogToSpanProcessor は「トレース用エンドポイントはあるがログ用エンドポイントが無い」構成で
// sdk-exporters-http.ts の createHttpExporters() が生成し、loggers.ts が出すイベントログを
// OpenTelemetry（OTel）のスパンに変換して SpanExporter へ送る。
// 主な検証観点:
//   1. 変換内容（スパン名・属性・開始/終了時刻・ステータス）
//   2. 機密属性（プロンプト本文・ツール引数・エラーメッセージ）の除去
//   3. traceId をセッション ID から導出する規則と、セッション ID の優先順位
//   4. バッファ上限超過時に古いスパンから捨てる挙動と、その警告
//   5. エクスポート失敗・タイムアウト・例外時の診断メッセージ（1 行に収める等）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  type HrTime,
  type SpanContext,
} from '@opentelemetry/api';
import { LogToSpanProcessor } from './log-to-span-processor.js';
import { deriveTraceId } from './trace-id-utils.js';
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs';
import type { SpanExporter } from '@opentelemetry/sdk-trace-base';
import { sessionIdContext } from '../utils/sessionIdContext.js';

// 【補足】vi.mock() のファクトリから参照するモックの状態。各テストで値を書き換えて
// 「グローバルなセッション ID」「OTel コンテキストに紐づくセッション ID」「ネイティブなサブエージェントスパン内か」を切り替える。
// （vi.mock はファイル先頭に巻き上げ（hoist）られるが、ファクトリ内の関数は呼び出し時に変数を読むので後から書き換えても効く）
let mockCurrentSessionId: string | undefined = undefined;
let mockScopedSessionId: string | undefined = undefined;
let mockIsInNativeSubagentSpan = false;

vi.mock('./session-context.js', () => ({
  getCurrentSessionId: () => mockCurrentSessionId,
  getSessionIdFromContext: () => mockScopedSessionId,
}));

vi.mock('./session-tracing.js', () => ({
  isInNativeSubagentSpan: () => mockIsInNativeSubagentSpan,
}));

// 【補足】エクスポーターに渡されたスパンのうち、テストで参照するフィールドだけを型として定義したもの。
interface ExportedSpan {
  name: string;
  kind: number;
  spanContext: () => { traceId: string; spanId: string; traceFlags: number };
  startTime: HrTime;
  endTime: HrTime;
  attributes: Record<string, string | number | boolean>;
  status: { code: number; message?: string };
  parentSpanContext?: SpanContext;
}

// A log record at hrTime [1000, 0] unless `extra` overrides it.
// `extra` で上書きしない限り、hrTime（[秒, ナノ秒] 形式の高精度時刻）が [1000, 0] のログレコードを作るヘルパー。
const logRec = (
  body: string | undefined,
  attributes: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) =>
  ({
    body,
    hrTime: [1000, 0],
    attributes,
    ...extra,
  }) as unknown as ReadableLogRecord;

// A record whose event.name repeats its body.
// event.name 属性が本文（body）と同じ値になるレコードを作るヘルパー。
const named = (name: string, seconds = 1000) =>
  logRec(name, { 'event.name': name }, { hrTime: [seconds, 0] });

// 【補足】SpanExporter のモック。export(spans, callback) の挙動は引数で差し替えられる。
const makeExporter = (exportMock: Mock = vi.fn()) =>
  ({
    export: exportMock,
    shutdown: vi.fn().mockResolvedValue(undefined),
    forceFlush: vi.fn().mockResolvedValue(undefined),
  }) as unknown as SpanExporter;

// 【補足】process.stderr.write をスパイして出力を抑止する。診断メッセージ（警告・エラー）は既定で stderr に書かれるため。
const spyStderr = () =>
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
type StderrSpy = ReturnType<typeof spyStderr>;

// Runs `body` with stderr stubbed, restoring it afterwards.
// stderr をスタブ化した状態で `body` を実行し、終了後（例外時も）に元へ戻す。
async function withStderr(
  body: (stderrWrite: StderrSpy) => Promise<void> | void,
) {
  const stderrWrite = spyStderr();
  try {
    await body(stderrWrite);
  } finally {
    stderrWrite.mockRestore();
  }
}

// 【補足】バッファ溢れ警告の文言に一致する matcher。「前回警告以降に 1 件捨てた、累計 total 件」を表す。
const dropped = (total: number) =>
  expect.stringContaining(
    `dropped 1 oldest span(s) since last warning, ${total} total`,
  );

// 【補足】機密扱いでスパン属性から除去されるべき属性キーとその値（実装の SENSITIVE_ATTRIBUTE_KEYS に対応）。
const SENSITIVE = {
  error: 'secret error',
  ['error.message']: 'secret error message',
  error_message: 'secret upstream error',
  prompt: 'secret prompt',
  function_args: '{"token":"secret"}',
  request_text: 'secret request',
  response_text: 'secret response',
};

describe('LogToSpanProcessor', () => {
  let processor: LogToSpanProcessor;
  let mockExporter: SpanExporter;
  let exportedSpans: ExportedSpan[];

  // Emits one record, flushes, and returns the first exported span.
  // レコードを 1 件送り、flush して、最初にエクスポートされたスパンを返す。
  const bridge = async (...args: Parameters<typeof logRec>) => {
    processor.onEmit(logRec(...args));
    await processor.forceFlush();
    return exportedSpans[0];
  };

  const emitNamed = (...names: string[]) => {
    for (const name of names) processor.onEmit(named(name));
  };

  // Swaps in a processor capped at `maxBufferSize` and runs `body` with
  // stderr stubbed.
  // バッファ上限を `maxBufferSize` にしたプロセッサに差し替え、stderr をスタブ化した状態で `body` を実行する。
  const withBufferLimit = async (
    maxBufferSize: number,
    body: (stderrWrite: StderrSpy) => Promise<void> | void,
  ) => {
    await processor.shutdown();
    processor = new LogToSpanProcessor(mockExporter, 60000, maxBufferSize);
    await withStderr(body);
  };

  // Flushes event1 and event2 (one second apart) and returns their contexts.
  // 1 秒ずらした event1 と event2 を flush し、それぞれのスパンコンテキスト（traceId/spanId）を返す。
  const traceContexts = async (
    first: Record<string, unknown>,
    second: Record<string, unknown>,
  ) => {
    processor.onEmit(logRec('event1', first));
    processor.onEmit(logRec('event2', second, { hrTime: [1001, 0] }));
    await processor.forceFlush();
    return [exportedSpans[0].spanContext(), exportedSpans[1].spanContext()];
  };

  // 【補足】スパンに session.id 属性が付き、traceId がそのセッション ID から決定的に導出された値であることを確認する。
  const expectSession = (span: ExportedSpan, sessionId: string) => {
    expect(span.attributes['session.id']).toBe(sessionId);
    expect(span.spanContext().traceId).toBe(deriveTraceId(sessionId));
  };

  // 【補足】各テストの前にモック状態をリセットし、export されたスパンを exportedSpans に集めるエクスポーターで
  // 新しいプロセッサを作る。flush 間隔を 60 秒にしているのは、テスト中に定期 flush が勝手に走らないようにするため。
  beforeEach(() => {
    exportedSpans = [];
    mockCurrentSessionId = undefined;
    mockScopedSessionId = undefined;
    mockIsInNativeSubagentSpan = false;
    mockExporter = makeExporter(
      vi.fn((spans, cb) => {
        exportedSpans.push(...spans);
        cb({ code: 0 });
      }),
    );
    processor = new LogToSpanProcessor(mockExporter, 60000);
  });

  afterEach(async () => {
    await processor.shutdown();
  });

  // 【補足】基本変換: event.name がスパン名に、ログ属性がスパン属性になり、log.bridge=true の目印が付く。
  // duration_ms が無ければ開始時刻＝終了時刻（長さ 0 のスパン）で、ステータスは OK。
  it('converts a log record to a span on flush', async () => {
    const span = await bridge(
      'test event',
      { 'event.name': 'test_event', key1: 'value1', key2: 42, key3: true },
      { hrTime: [1000, 500000000] },
    );

    expect(exportedSpans).toHaveLength(1);
    expect(span.name).toBe('test_event');
    expect(span.kind).toBe(SpanKind.INTERNAL);
    expect(span.attributes['key1']).toBe('value1');
    expect(span.attributes['key2']).toBe(42);
    expect(span.attributes['key3']).toBe(true);
    expect(span.attributes['log.bridge']).toBe(true);
    expect(span.startTime).toEqual([1000, 500000000]);
    expect(span.endTime).toEqual([1000, 500000000]);
    expect(span.spanContext().traceFlags).toBe(TraceFlags.SAMPLED);
    expect(span.status.code).toBe(SpanStatusCode.OK);
  });

  // 【補足】duration_ms 属性があれば「開始時刻 + duration_ms」を終了時刻にする（250ms → [1000, 250000000]）。
  it('uses duration_ms to compute span end time', async () => {
    const span = await bridge('api response', { duration_ms: 250 });

    expect(span.endTime).toEqual([1000, 250000000]);
  });

  // 【補足】Infinity などの非有限値は無視して長さ 0 のスパンにする（不正な時刻でエクスポートが壊れるのを防ぐ）。
  it('ignores non-finite duration_ms values', async () => {
    const span = await bridge('api response', { duration_ms: Infinity });

    expect(span.endTime).toEqual([1000, 0]);
  });

  // 【補足】ナノ秒部分が 1 秒を超えたら秒へ繰り上がること（0.9 秒 + 500ms = 1001 秒 + 0.4 秒）。
  it('handles duration_ms that causes second rollover', async () => {
    const span = await bridge(
      'long operation',
      { duration_ms: 500 },
      { hrTime: [1000, 900000000] },
    );

    expect(span.endTime).toEqual([1001, 400000000]);
  });

  // 【補足】OTel の属性値はプリミティブしか許されないため、オブジェクトは JSON 文字列に変換される。
  it('serializes object attributes to JSON', async () => {
    const span = await bridge('event with object', {
      metadata: { nested: true },
    });

    expect(span.attributes['metadata']).toBe('{"nested":true}');
  });

  // 【補足】循環参照などで JSON 化できない値は例外にせず '[unserializable]' に置き換える。
  it('handles unserializable object attributes safely', async () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    const span = await bridge('event', { bad: circular });

    expect(span.attributes['bad']).toBe('[unserializable]');
  });

  // 【補足】既定では機密属性（SENSITIVE の各キー）はスパンに含めない。error_type のような分類情報は残す。
  // トレース基盤にプロンプトやトークンが漏れるのを防ぐためのプライバシー保護。
  it('drops sensitive attributes before exporting bridged spans', async () => {
    const { attributes: attrs } = await bridge('event', {
      ...SENSITIVE,
      error_type: 'RateLimitError',
      safe: 'visible',
    });

    for (const key of Object.keys(SENSITIVE)) {
      expect(attrs).not.toHaveProperty(key);
    }
    expect(attrs['error_type']).toBe('RateLimitError');
    expect(attrs['safe']).toBe('visible');
    expect(attrs['log.bridge']).toBe(true);
  });

  // 【補足】includeSensitiveSpanAttributes: true を明示した場合だけ機密属性もそのまま残す（オプトイン）。
  // コンストラクタの第 2 引数は数値（flush 間隔）とオプションオブジェクトの両方を受け付ける。
  it('keeps sensitive attributes when explicitly enabled', async () => {
    await processor.shutdown();
    exportedSpans = [];
    processor = new LogToSpanProcessor(mockExporter, {
      flushIntervalMs: 60000,
      includeSensitiveSpanAttributes: true,
    });

    const { attributes: attrs } = await bridge('event', {
      ...SENSITIVE,
      safe: 'visible',
    });

    for (const [key, value] of Object.entries(SENSITIVE)) {
      expect(attrs[key]).toBe(value);
    }
    expect(attrs['safe']).toBe('visible');
    expect(attrs['log.bridge']).toBe(true);
  });

  // 【補足】null / undefined の属性はスパンにコピーしない。
  it('skips null and undefined attributes', async () => {
    const { attributes: attrs } = await bridge('event', {
      valid: 'yes',
      nullVal: null,
      undefinedVal: undefined,
    });

    expect(attrs['valid']).toBe('yes');
    expect(attrs).not.toHaveProperty('nullVal');
    expect(attrs).not.toHaveProperty('undefinedVal');
    expect(attrs['log.bridge']).toBe(true);
  });

  // 【補足】event.name も本文も無い場合のスパン名は既定値 'log.event'。
  it('uses a safe fallback span name when event name is missing', async () => {
    const span = await bridge(undefined);

    expect(span.name).toBe('log.event');
  });

  // 【補足】スパン名は 128 文字で切り詰めて '...' を付ける。
  it('truncates long span names', async () => {
    const longName = 'x'.repeat(200);

    const span = await bridge('body is not used for span name', {
      'event.name': longName,
    });

    expect(span.name).toBe(`${'x'.repeat(128)}...`);
  });

  // 【補足】スパン名にはログ本文ではなく event.name を使う。本文にはエラー詳細などの機密が含まれうるため。
  it('uses event.name instead of raw log body for span names', async () => {
    const span = await bridge(
      'API error for test-model. Error: secret upstream failure.',
      { 'event.name': 'api_error', error_message: 'secret upstream failure' },
    );

    expect(span.name).toBe('api_error');
    expect(span.name).not.toContain('secret upstream failure');
  });

  // 【補足】セッション ID が無ければ traceId（32 桁 16 進）はランダムで、スパンごとに異なる。spanId は 16 桁。
  it('generates unique trace IDs without session.id', async () => {
    const [ctx1, ctx2] = await traceContexts({}, {});

    expect(ctx1.traceId).toHaveLength(32);
    expect(ctx1.spanId).toHaveLength(16);
    expect(ctx1.traceId).not.toBe(ctx2.traceId);
  });

  // 【補足】同じセッション ID なら traceId も同じになる（deriveTraceId による決定的導出）。
  // これにより 1 セッション内のイベントがトレース UI 上で 1 本のトレースにまとまる。spanId は別々。
  it('derives same traceId from same session.id', async () => {
    const [ctx1, ctx2] = await traceContexts(
      { 'session.id': 'session-abc' },
      { 'session.id': 'session-abc' },
    );

    expect(ctx1.traceId).toBe(ctx2.traceId);
    expect(ctx1.spanId).not.toBe(ctx2.spanId);
  });

  // 【補足】セッションが違えば traceId も違う。
  it('derives different traceIds from different session.ids', async () => {
    const [ctx1, ctx2] = await traceContexts(
      { 'session.id': 'session-abc' },
      { 'session.id': 'session-xyz' },
    );

    expect(ctx1.traceId).not.toBe(ctx2.traceId);
  });

  // 【補足】ログレコードがスパンコンテキスト（ログ出力時にアクティブだったスパン）を持っていれば、
  // セッション ID 由来ではなくその traceId を使い、そのスパンを親にする（既存トレースツリーにぶら下げる）。
  it('uses the log record span context as parent when available', async () => {
    const parentSpanContext: SpanContext = {
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      traceFlags: TraceFlags.SAMPLED,
    };

    const span = await bridge(
      'event',
      { 'event.name': 'child_event', 'session.id': 'session-abc' },
      { spanContext: parentSpanContext },
    );

    expect(span.spanContext().traceId).toBe(parentSpanContext.traceId);
    expect(span.parentSpanContext).toBe(parentSpanContext);
  });

  // 【補足】バッファ上限 2 に 3 件積むと、最も古い event1 が捨てられ、stderr に警告が出る（メモリの無制限増加を防ぐ）。
  it('drops the oldest spans when the buffer exceeds the configured limit', () =>
    withBufferLimit(2, async (stderrWrite) => {
      processor.onEmit(named('event1'));
      processor.onEmit(named('event2', 1001));
      processor.onEmit(named('event3', 1002));

      expect(stderrWrite).toHaveBeenCalledWith(dropped(1));

      await processor.forceFlush();

      expect(exportedSpans.map((span) => span.name)).toEqual([
        'event2',
        'event3',
      ]);
    }));

  // 【補足】0 のような不正な上限値は無視して既定値（10,000）を使うので、3 件では何も捨てない。
  it('falls back to the default buffer size for invalid configured limits', () =>
    withBufferLimit(0, async (stderrWrite) => {
      emitNamed('event1', 'event2', 'event3');

      await processor.forceFlush();

      expect(exportedSpans.map((span) => span.name)).toEqual([
        'event1',
        'event2',
        'event3',
      ]);
      expect(stderrWrite).not.toHaveBeenCalledWith(
        expect.stringContaining('buffer exceeded max size'),
      );
    }));

  // 【補足】小数の上限 2.9 は切り捨てて 2 として扱う。
  it('floors fractional configured buffer limits', () =>
    withBufferLimit(2.9, async (stderrWrite) => {
      emitNamed('event1', 'event2', 'event3');

      await processor.forceFlush();

      expect(exportedSpans.map((span) => span.name)).toEqual([
        'event2',
        'event3',
      ]);
      expect(stderrWrite).toHaveBeenCalledWith(dropped(1));
    }));

  // 【補足】Date.now をモックして、2 回目の溢れ時点で警告間隔（30 秒）が経過したことにする。
  // 各警告には「前回以降に捨てた件数」と「累計件数」が含まれる（1 回目: 累計 1、2 回目: 累計 2）。
  it('reports total dropped spans across overflow warnings', () =>
    withBufferLimit(2, (stderrWrite) => {
      const dateNow = vi
        .spyOn(Date, 'now')
        .mockReturnValueOnce(1000)
        .mockReturnValueOnce(31_001);
      try {
        emitNamed('event1', 'event2', 'event3', 'event4');

        expect(stderrWrite).toHaveBeenNthCalledWith(1, dropped(1));
        expect(stderrWrite).toHaveBeenNthCalledWith(2, dropped(2));
      } finally {
        dateNow.mockRestore();
      }
    }));

  // 【補足】時刻を固定すると 2 回目の溢れは警告間隔内なので保留される。保留された件数は shutdown 時に出力され、
  // 捨てた事実が失われないこと。
  it('emits pending dropped-span count during shutdown', () =>
    withBufferLimit(2, async (stderrWrite) => {
      const dateNow = vi.spyOn(Date, 'now').mockReturnValue(1000);
      try {
        emitNamed('event1', 'event2', 'event3', 'event4');

        expect(stderrWrite).toHaveBeenCalledTimes(1);
        expect(stderrWrite).toHaveBeenNthCalledWith(1, dropped(1));

        await processor.shutdown();

        expect(stderrWrite).toHaveBeenCalledTimes(2);
        expect(stderrWrite).toHaveBeenNthCalledWith(2, dropped(2));
      } finally {
        dateNow.mockRestore();
      }
    }));

  // 【補足】error / error.message / error_message のいずれかが真値ならステータスは ERROR。
  // ただしステータスメッセージは固定文言で、エラー本文（機密になりうる）はステータスにも属性にも残さない。
  it('sets ERROR status for truthy error attributes', async () => {
    const span = await bridge('api error', {
      error: 'raw error',
      ['error.message']: 'connection refused',
      error_message: 'connection refused',
      error_type: 'NETWORK',
    });

    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.status.message).toBe('Log event recorded error');
    expect(span.attributes).not.toHaveProperty('error');
    expect(span.attributes).not.toHaveProperty('error.message');
    expect(span.attributes).not.toHaveProperty('error_message');
    expect(span.attributes['error_type']).toBe('NETWORK');
    expect(JSON.stringify(span.status)).not.toContain('connection refused');
  });

  // 【補足】success: false だけではエラー扱いしない。ユーザーがツール実行を拒否した等の正常な結果のため。
  it('does not set ERROR for success: false (normal decline)', async () => {
    const span = await bridge('tool call declined', {
      success: false,
      function_name: 'bash',
    });

    expect(span.status.code).toBe(SpanStatusCode.OK);
  });

  // 【補足】キャンセルされたツール呼び出しは、古い形式の error 属性が付いていても UNSET（成否未確定）にする。
  // キャンセルを失敗として集計しないため。
  it('keeps cancelled tool calls UNSET even when legacy errors are present', async () => {
    const span = await bridge('tool call cancelled', {
      'event.name': 'qwen-code.tool_call',
      status: 'cancelled',
      success: false,
      error: 'cancelled by user',
      error_type: 'unhandled_exception',
    });

    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  // 【補足】上記の例外はツール呼び出しイベント限定。認証など他のイベントはキャンセルでもエラーがあれば ERROR。
  it('keeps ERROR for cancelled non-tool events that carry an error', async () => {
    const span = await bridge('auth cancelled with error', {
      'event.name': 'qwen-code.auth',
      status: 'cancelled',
      error_message: 'auth flow failed',
    });

    expect(span.status.code).toBe(SpanStatusCode.ERROR);
  });

  // 【補足】null や空文字のエラー属性はエラーとみなさない。
  it('does not set ERROR for falsy error attributes', async () => {
    const span = await bridge('ok event', {
      error: null,
      error_message: '',
      error_type: '',
    });

    expect(span.status.code).toBe(SpanStatusCode.OK);
  });

  // 【補足】OTel のセマンティック規約（semantic convention）のキー error.message だけでも ERROR になる。
  it('sets ERROR when only error.message is present (OTel semantic convention)', async () => {
    const span = await bridge('otel error', {
      ['error.message']: 'upstream timeout',
    });

    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes).not.toHaveProperty('error.message');
  });

  // 【補足】ログの重要度（severityNumber / severityText）は log.severity_* 属性として残す。
  it('preserves severity attributes', async () => {
    const span = await bridge(
      'event',
      {},
      { severityNumber: 9, severityText: 'INFO' },
    );

    expect(span.attributes['log.severity_number']).toBe(9);
    expect(span.attributes['log.severity_text']).toBe('INFO');
  });

  // 【補足】並行 flush の制御を検証する。
  //   1. 1 回目の export はコールバックを保留して「送信中（in-flight）」のままにする
  //   2. その間に 2 件目を積んで再度 forceFlush しても、export は同時に 2 本走らない（呼び出し 1 回のまま）
  //   3. 1 回目を完了させると、待っていた 2 件目が続けて送られる
  // await Promise.resolve() はマイクロタスクを 1 回進めて非同期処理を開始させるための待機。
  it('reuses in-flight exports and flushes queued spans afterwards', async () => {
    await processor.shutdown();
    exportedSpans = [];
    const exportCallbacks: Array<(result: { code: number }) => void> = [];
    let exportCallCount = 0;
    mockExporter = makeExporter(
      vi.fn((spans, cb) => {
        exportCallCount += 1;
        exportedSpans.push(...spans);
        if (exportCallCount === 1) {
          exportCallbacks.push(cb);
        } else {
          cb({ code: 0 });
        }
      }),
    );
    processor = new LogToSpanProcessor(mockExporter, 60000);

    processor.onEmit(named('first'));
    const firstFlush = processor.forceFlush();
    await Promise.resolve();

    processor.onEmit(named('second', 1001));
    const secondFlush = processor.forceFlush();
    await Promise.resolve();

    expect(mockExporter.export).toHaveBeenCalledTimes(1);
    expect(exportedSpans.map((span) => span.name)).toEqual(['first']);

    exportCallbacks[0]({ code: 0 });
    await Promise.all([firstFlush, secondFlush]);

    expect(mockExporter.export).toHaveBeenCalledTimes(2);
    expect(exportedSpans.map((span) => span.name)).toEqual(['first', 'second']);
  });

  // 【補足】shutdown 時は残りのスパンを送り切ってからエクスポーターも停止する（終了時のデータ欠落防止）。
  it('shutdown flushes remaining spans and shuts down exporter', async () => {
    processor.onEmit(logRec('final event'));
    await processor.shutdown();

    expect(exportedSpans).toHaveLength(1);
    expect(mockExporter.shutdown).toHaveBeenCalled();
  });

  // 【補足】shutdown 後のログは受け付けず、エクスポーターにも触らない。
  it('does not collect or flush spans after shutdown', async () => {
    await processor.shutdown();

    processor.onEmit(logRec('late event'));
    await processor.forceFlush();

    expect(exportedSpans).toHaveLength(0);
    expect(mockExporter.export).not.toHaveBeenCalled();
    expect(mockExporter.forceFlush).not.toHaveBeenCalled();
    expect(mockExporter.shutdown).toHaveBeenCalledTimes(1);
  });

  // 【補足】shutdown を 2 回呼んでもエクスポーターの停止は 1 回だけ（冪等性（idempotent））。
  it('shutdown is idempotent', async () => {
    await processor.shutdown();
    await processor.shutdown();

    expect(mockExporter.shutdown).toHaveBeenCalledTimes(1);
  });

  // 【補足】セッション ID の優先順位の検証（以下 4 テスト）:
  //   ログ属性の session.id ＞ OTel コンテキストのセッション ＞ リクエスト単位の sessionIdContext ＞ グローバルな getCurrentSessionId()
  // ここでは他が無い場合にグローバルな値が使われることを確認する。
  it('falls back to getCurrentSessionId when log record has no session.id', async () => {
    mockCurrentSessionId = 'session-from-context';

    const span = await bridge('event without session attr');

    // The traceId should be derived from the fallback session ID,
    // not a random one.
    // traceId はランダムではなく、フォールバックのセッション ID から導出されるべき。
    expectSession(span, 'session-from-context');
  });

  // 【補足】onEmit の第 2 引数（OTel Context）から取れるセッションがグローバル値より優先され、session.id 属性にも書き込まれる。
  it('prefers and stamps the scoped OTel session over the global fallback', async () => {
    mockCurrentSessionId = 'stale-session';
    mockScopedSessionId = 'scoped-session';

    processor.onEmit(logRec('scoped event'), ROOT_CONTEXT);
    await processor.forceFlush();

    expectSession(exportedSpans[0], 'scoped-session');
  });

  // 【補足】sessionIdContext.run()（AsyncLocalStorage）で張ったリクエスト単位のセッションがグローバル値より優先される。
  // 複数セッションを 1 プロセスで扱うサーバー用途で、別セッションのトレースに混ざるのを防ぐ。
  it('uses the per-request session before the global fallback', async () => {
    mockCurrentSessionId = 'stale-session';
    const logRecord = logRec('request-scoped event');

    sessionIdContext.run('request-session', () => processor.onEmit(logRecord));
    await processor.forceFlush();

    expectSession(exportedSpans[0], 'request-session');
  });

  // 【補足】ログ属性に session.id があれば、それが最優先。
  it('prefers log record session.id over getCurrentSessionId', async () => {
    mockCurrentSessionId = 'stale-session';
    mockScopedSessionId = 'wrong-scoped-session';

    const span = await bridge('event with session attr', {
      'session.id': 'fresh-session',
    });

    expectSession(span, 'fresh-session');
  });

  // 【補足】ブリッジ除外リストの検証。サブエージェント実行は session-tracing.ts 側でネイティブなスパンを作るため、
  // その中で出たログまでスパン化すると重複する。ネイティブスパンが無い場合だけブリッジする。
  describe('bridge skip-list (#3731 Phase 3)', () => {
    // 【補足】ネイティブなサブエージェントスパン内（isInNativeSubagentSpan()=true）ではスパンを作らない。
    it('skips qwen-code.subagent_execution when native subagent span is active', async () => {
      mockIsInNativeSubagentSpan = true;

      await bridge(
        'subagent started',
        {
          'event.name': 'qwen-code.subagent_execution',
          subagent_name: 'Explore',
          status: 'started',
        },
        { hrTime: [2000, 0] },
      );

      expect(exportedSpans).toHaveLength(0);
      mockIsInNativeSubagentSpan = false;
    });

    // 【補足】ネイティブスパンが無い経路（runForkedAgent 等）ではブリッジしてトレースから消えないようにする。
    it('bridges subagent_execution when no native span is active (e.g. runForkedAgent)', async () => {
      mockIsInNativeSubagentSpan = false;

      await bridge(
        'forked agent started',
        {
          'event.name': 'qwen-code.subagent_execution',
          subagent_name: 'dreamAgent',
          status: 'started',
        },
        { hrTime: [2500, 0] },
      );

      expect(exportedSpans).toHaveLength(1);
      expect(exportedSpans[0].name).toBe('qwen-code.subagent_execution');
    });

    it('still bridges other events normally (e.g. qwen-code.tool_call)', async () => {
      await bridge(
        'tool call',
        { 'event.name': 'qwen-code.tool_call', tool_name: 'read_file' },
        { hrTime: [3000, 0] },
      );

      // Sanity check: skip list is narrow — non-listed events still bridge.
      // 健全性チェック: 除外リストは狭く、リストに無いイベントは通常どおりブリッジされる。
      expect(exportedSpans).toHaveLength(1);
      expect(exportedSpans[0].name).toBe('qwen-code.tool_call');
    });
  });

  // 【補足】エクスポート失敗時の診断メッセージの検証。メッセージは 1 行に収め（ログ解析しやすいように）、
  // HTTP ステータスや応答本文の一部を含めて原因を特定しやすくする。出力先は既定で stderr、diagnosticsSink で差し替え可能。
  describe('export failure diagnostics', () => {
    const flushOne = () => bridge('event', { 'event.name': 'event' });

    // Swaps in a processor whose exporter fails with `error`, flushes one
    // record with stderr stubbed, and hands the spy and its first line to
    // `check`.
    // エクスポーターが `error` で失敗するプロセッサに差し替え、stderr をスタブ化して 1 件 flush し、
    // スパイと最初の出力行を `check` に渡す。
    const failWith = async (
      error: Error | undefined,
      check: (stderrWrite: StderrSpy, msg: string) => void,
    ) => {
      await processor.shutdown();
      processor = new LogToSpanProcessor(
        makeExporter(vi.fn((_spans, cb) => cb({ code: 1, error }))),
        60000,
      );
      await withStderr(async (stderrWrite) => {
        await flushOne();
        check(stderrWrite, stderrWrite.mock.calls[0]?.[0] as string);
      });
    };

    // Swaps in a processor exporting through `exportMock` whose diagnostics
    // go to `sink`.
    // `exportMock` でエクスポートし、診断メッセージを `sink` に送るプロセッサに差し替える。
    const installSink = async (
      exportMock: Mock,
      options: { maxBufferSize?: number } = {},
      sink: Mock = vi.fn(),
    ) => {
      await processor.shutdown();
      processor = new LogToSpanProcessor(makeExporter(exportMock), {
        flushIntervalMs: 60000,
        diagnosticsSink: sink,
        ...options,
      });
      return sink;
    };

    // Flushes one record through an exporter whose export() throws `thrown`.
    // export() が `thrown` を同期的に投げるエクスポーター経由で 1 件 flush する。
    const sinkAfterThrow = async (thrown: unknown) => {
      const sink = await installSink(
        vi.fn(() => {
          throw thrown;
        }),
      );
      await flushOne();
      return sink;
    };

    // 【補足】HTTP/2 では理由句（reason phrase）が無くエラーメッセージが空になりうるため、その場合は error.name を使う。
    // code が数値なら httpCode として、data が文字列なら応答本文として出力する。
    it('falls back to error.name when message is empty (HTTP/2 / stripped reason phrase)', () =>
      failWith(
        Object.assign(new Error(''), {
          name: 'OTLPExporterError',
          code: 403,
          data: 'Forbidden: invalid license',
        }),
        (stderrWrite) => {
          expect(stderrWrite).toHaveBeenCalledWith(
            '[LogToSpan] export failed: code=1 error="OTLPExporterError" httpCode=403 data="Forbidden: invalid license"\n',
          );
        },
      ));

    // 【補足】メッセージや data 内の改行は JSON エスケープ（\n）して、診断出力を 1 行に保つ。
    it('JSON-escapes embedded newlines in message and data so the record stays on one line', async () => {
      const err = Object.assign(new Error('line1\nline2'), {
        name: 'OTLPExporterError',
        code: 500,
        data: '{\n  "error": "boom"\n}',
      });
      const sink = await installSink(
        vi.fn((_s, cb) => cb({ code: 1, error: err })),
      );

      await flushOne();
      const msg = sink.mock.calls[0][0] as string;
      expect(msg).not.toContain('\n');
      expect(msg).toContain('error="line1\\nline2"');
      expect(msg).toContain('data="{\\n  \\"error\\": \\"boom\\"\\n}"');
    });

    // 【補足】応答本文は 200 文字で切り詰める（巨大なレスポンスでログが溢れないように）。
    it('truncates response data snippets to 200 characters before stringifying', () =>
      failWith(
        Object.assign(new Error(''), {
          name: 'OTLPExporterError',
          code: 500,
          data: 'x'.repeat(500),
        }),
        (_, msg) => {
          expect(msg).toContain('httpCode=500');
          expect(msg).toContain(`data="${'x'.repeat(200)}"`);
          expect(msg).not.toContain('x'.repeat(201));
        },
      ));

    // 【補足】Node.js のネットワークエラーは code が 'ECONNREFUSED' のような文字列なので、httpCode として出さない。
    it('omits httpCode when err.code is a non-numeric networking code (ECONNREFUSED)', () =>
      failWith(
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), {
          code: 'ECONNREFUSED',
        }),
        (_, msg) => {
          expect(msg).not.toContain('httpCode=');
          expect(msg).toContain('error="connect ECONNREFUSED 127.0.0.1"');
        },
      ));

    // 【補足】失敗結果にエラーオブジェクトが無い場合は error="unknown"。
    it('reports error="unknown" when result.error is missing', () =>
      failWith(undefined, (stderrWrite) => {
        expect(stderrWrite).toHaveBeenCalledWith(
          '[LogToSpan] export failed: code=1 error="unknown"\n',
        );
      }));

    // 【補足】data が Buffer など文字列以外なら出力しない（バイナリをログに出さない）。
    it('omits data field when err.data is a non-string truthy value (e.g. Buffer)', () =>
      failWith(
        Object.assign(new Error('fail'), {
          code: 500,
          data: Buffer.from('binary'),
        }),
        (_, msg) => {
          expect(msg).toContain('httpCode=500');
          expect(msg).not.toContain('data=');
        },
      ));

    // 【補足】message も name も空（minify されたコード等）なら "unknown"。
    it('falls back to "unknown" when both message and name are empty (e.g. minified Error)', () =>
      failWith(Object.assign(new Error(''), { name: '' }), (stderrWrite) => {
        expect(stderrWrite).toHaveBeenCalledWith(
          '[LogToSpan] export failed: code=1 error="unknown"\n',
        );
      }));

    // 【補足】空文字の data も出力しない（実装の length>0 判定が緩められた時に検知するためのガード）。
    it('omits data field when err.data is an empty string (guards against length>0 loosening)', () =>
      failWith(
        Object.assign(new Error('fail'), { code: 500, data: '' }),
        (_, msg) => {
          expect(msg).toContain('httpCode=500');
          expect(msg).not.toContain('data=');
        },
      ));

    // 【補足】diagnosticsSink を注入すると診断は sink にだけ送られ stderr には書かれない（TUI 表示を乱さないため等【推測】）。
    // sink 宛てのメッセージには末尾の改行が付かない点も stderr 版との違い。
    it('routes diagnostics to an injected sink without touching stderr', async () => {
      const sink = await installSink(
        vi.fn((_spans, cb) => cb({ code: 1, error: new Error('boom') })),
      );

      await withStderr(async (stderrWrite) => {
        await flushOne();
        expect(sink).toHaveBeenCalledWith(
          '[LogToSpan] export failed: code=1 error="boom"',
        );
        expect(stderrWrite).not.toHaveBeenCalled();
      });
    });

    // 【補足】バッファ溢れ警告も sink 経由になる。
    it('routes buffer-overflow warnings through the injected sink', async () => {
      const sink = await installSink(
        vi.fn((_s, cb) => cb({ code: 0 })),
        {
          maxBufferSize: 2,
        },
      );

      emitNamed('a', 'b', 'c');

      expect(sink).toHaveBeenCalledWith(
        expect.stringContaining('[LogToSpan] buffer exceeded max size'),
      );
    });

    // 【補足】export のコールバックが永遠に呼ばれない場合、30 秒（EXPORT_TIMEOUT_MS）でタイムアウトし、その旨を sink に通知する。
    // フェイクタイマーで 31 秒進めて再現する。タイムアウトが無いと flush が永久に終わらず、終了処理が固まる。
    it('routes export timeout through the injected sink', async () => {
      await processor.shutdown();
      vi.useFakeTimers();
      const sink = vi.fn();
      try {
        processor = new LogToSpanProcessor(
          // Never invoke the callback — force the timeout branch.
          // コールバックを一切呼ばない — タイムアウトの分岐を強制的に通す。
          makeExporter(vi.fn()),
          { flushIntervalMs: 60000, diagnosticsSink: sink },
        );
        processor.onEmit(named('event'));

        const flushPromise = processor.forceFlush();
        // EXPORT_TIMEOUT_MS is 30_000 — advance past it.
        // EXPORT_TIMEOUT_MS は 30_000 なので、それを超えるまで時間を進める。
        await vi.advanceTimersByTimeAsync(31_000);
        await flushPromise;

        expect(sink).toHaveBeenCalledWith(
          expect.stringMatching(
            /^\[LogToSpan] export timeout after \d+ms \(\d+ span\(s\)\)$/,
          ),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】export() がコールバックを使わず同期的に例外を投げた場合も捕捉し、"export threw" として sink に通知する。
    it('routes export-threw (synchronous exporter exception) through the injected sink', async () => {
      const sink = await sinkAfterThrow(
        new Error('exporter exploded synchronously'),
      );

      expect(sink).toHaveBeenCalledWith(
        '[LogToSpan] export threw: error="exporter exploded synchronously"',
      );
    });

    // 【補足】同期例外が OTLPExporterError の code / data を持っていれば、それも出力する。
    it('surfaces httpCode/data when a sync-thrown error carries OTLPExporterError fields', async () => {
      const sink = await sinkAfterThrow(
        Object.assign(new Error('Bad Request'), {
          name: 'OTLPExporterError',
          code: 400,
          data: 'malformed payload',
        }),
      );

      expect(sink).toHaveBeenCalledWith(
        '[LogToSpan] export threw: error="Bad Request" httpCode=400 data="malformed payload"',
      );
    });

    // 【補足】同期例外のメッセージも改行をエスケープして 1 行に保つ。
    it('JSON-escapes export-threw payloads with embedded newlines (single-line invariant)', async () => {
      const sink = await sinkAfterThrow(new Error('line1\nline2'));

      const msg = sink.mock.calls[0][0] as string;
      expect(msg).not.toContain('\n');
      expect(msg).toBe('[LogToSpan] export threw: error="line1\\nline2"');
    });

    it('handles non-Error throws (e.g. throw "string") in the export-threw path', async () => {
      // Deliberate non-Error throw to exercise the String(err) branch.
      // String(err) の分岐を通すため、あえて Error 以外を throw する。
      const sink = await sinkAfterThrow('raw string thrown');

      expect(sink).toHaveBeenCalledWith(
        '[LogToSpan] export threw: error="raw string thrown"',
      );
    });

    // 【補足】sink 自体が例外を投げても握りつぶし、以後のエクスポートを続けられること（診断の失敗で計測全体を止めない）。
    it('keeps processing exports after the sink throws', async () => {
      const sink = vi.fn(() => {
        throw new Error('sink exploded');
      });
      const exportFn = vi.fn(
        (_spans, cb: (r: { code: number; error?: Error }) => void) =>
          cb({ code: 1, error: new Error('boom') }),
      );
      await installSink(exportFn, {}, sink);

      await flushOne();
      await flushOne();

      expect(exportFn).toHaveBeenCalledTimes(2);
      expect(sink).toHaveBeenCalledTimes(2);
    });
  });
});

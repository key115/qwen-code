/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tracer.ts（OpenTelemetry スパンを安全に作る薄いラッパー）のテスト。
// withSpan() は「スパン開始 → コールバック実行 → 成否に応じてステータス設定 → スパン終了」を一括で行い、
// packages/core/src/telemetry/session-tracing.ts などがツール実行・API 呼び出しの計測に使う。
// 検証観点:
//   1. 成功時は OK、例外時は汎用文言 'Operation failed' の ERROR を設定し、コールバックが設定した
//      ステータスは上書きしない
//   2. OTel 側の失敗（setStatus/end の例外）が本来の戻り値・例外を覆い隠さない（テレメトリで本処理を壊さない）
//   3. 警告ログのレート制限（30 秒に 1 回）
//   4. createSessionRootContext() のセッション由来 traceId とサンプリングフラグ（OTEL_TRACES_SAMPLER）
//   5. 親コンテキストに常に context.active() を使うこと
// @opentelemetry/api はモックに差し替え、作られたスパンの名前・属性・ステータス・終了状態を spans 配列に記録する。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SpanStatusCode, TraceFlags } from '@opentelemetry/api';
import {
  withSpan,
  startSpanWithContext,
  createSessionRootContext,
} from './tracer.js';
import { deriveTraceId } from './trace-id-utils.js';

// 【補足】モックの挙動を各テストから切り替えるための共有状態。vi.hoisted() で vi.mock より先に作る。
//   - getSpanReturn: trace.getSpan() の戻り値
//   - lastParentCtx: 直近のスパン作成時に渡された親コンテキスト（親選択の検証用）
//   - activeContext: context.active() の戻り値
//   - throwOnSetStatus / throwOnEnd: setStatus()/end() で例外を投げさせる（OTel 障害の再現）
//   - nonWritableSetStatus: setStatus を書き換え不可にする（tracer.ts がメソッドを差し替えて
//     ステータス設定を追跡できないケースの再現）
const mockState = vi.hoisted(() => ({
  getSpanReturn: undefined as unknown,
  lastParentCtx: undefined as unknown,
  activeContext: {} as unknown,
  throwOnSetStatus: false,
  throwOnEnd: false,
  nonWritableSetStatus: false,
}));
// 【補足】debugLogger.warn に渡された引数を溜める配列。警告のレート制限や内容の検証に使う。
const debugWarnCalls = vi.hoisted((): unknown[][] => []);

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: () => {},
    info: () => {},
    warn: (...args: unknown[]) => {
      debugWarnCalls.push(args);
    },
    error: () => {},
  }),
}));

// Collect span operations for assertions
// アサーション用にスパン操作を記録する。
interface SpanRecord {
  name: string;
  attributes: Record<string, string | number | boolean>;
  statuses: Array<{ code: number; message?: string }>;
  ended: boolean;
}

const spans: SpanRecord[] = [];

// Mock @opentelemetry/api to capture span behavior
// スパンの挙動を捕捉するため @opentelemetry/api をモックする。
// 【補足】vi.importActual で本物を読み込み、SpanStatusCode などの定数は本物を使い、
// trace（tracer の取得・スパン操作）と context（アクティブコンテキスト）だけを偽物に差し替える。
vi.mock('@opentelemetry/api', async () => {
  const actual =
    await vi.importActual<typeof import('@opentelemetry/api')>(
      '@opentelemetry/api',
    );

  function createMockSpan(
    name: string,
    attributes: Record<string, string | number | boolean>,
  ) {
    const record: SpanRecord = { name, attributes, statuses: [], ended: false };
    spans.push(record);
    const span = {
      ...record,
      spanContext: () => ({
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        traceFlags: TraceFlags.SAMPLED,
      }),
      setStatus(status: object) {
        if (mockState.throwOnSetStatus) {
          throw new Error('setStatus failed');
        }
        record.statuses.push(status as { code: number; message?: string });
      },
      setAttribute() {},
      end() {
        if (mockState.throwOnEnd) {
          throw new Error('end failed');
        }
        record.ended = true;
      },
    };
    if (mockState.nonWritableSetStatus) {
      Object.defineProperty(span, 'setStatus', { writable: false });
    }
    return span;
  }

  // 【補足】偽の tracer。startActiveSpan は渡された親コンテキストを記録し、スパンを作ってコールバックを即実行する。
  // startSpan はスパンを作って返すだけ（startSpanWithContext が使う）。
  const mockTracer = {
    startActiveSpan(
      name: string,
      options: { attributes?: Record<string, string | number | boolean> },
      ctx: unknown,
      fn: (span: ReturnType<typeof createMockSpan>) => unknown,
    ) {
      mockState.lastParentCtx = ctx;
      const span = createMockSpan(name, options.attributes ?? {});
      return fn(span);
    },
    startSpan(
      name: string,
      options: { attributes?: Record<string, string | number | boolean> },
      ctx?: unknown,
    ) {
      mockState.lastParentCtx = ctx;
      return createMockSpan(name, options.attributes ?? {});
    },
  };

  return {
    ...actual,
    SpanStatusCode: actual.SpanStatusCode,
    TraceFlags: actual.TraceFlags,
    trace: {
      getTracer: () => mockTracer,
      getSpan: () => mockState.getSpanReturn,
      setSpan: (_ctx: unknown, span: unknown) => span,
      wrapSpanContext: (ctx: unknown) => ctx,
    },
    context: {
      active: () => mockState.activeContext,
      with: (_ctx: unknown, fn: () => unknown) => fn(),
    },
  };
});

// 【補足】各テスト前に記録・モック状態をすべてリセットする（テスト間の独立性を保つため）。
beforeEach(() => {
  spans.length = 0;
  mockState.getSpanReturn = undefined;
  mockState.lastParentCtx = undefined;
  mockState.activeContext = {};
  mockState.throwOnSetStatus = false;
  mockState.throwOnEnd = false;
  mockState.nonWritableSetStatus = false;
  debugWarnCalls.length = 0;
});

const errorStatus = (message: string) => ({
  code: SpanStatusCode.ERROR,
  message,
});

// Asserts the single recorded span carries exactly `statuses` and has ended.
// 記録されたスパンが 1 つだけで、ステータスがちょうど `statuses` であり、終了済みであることを検証する。
function expectOnlySpan(statuses: SpanRecord['statuses']) {
  expect(spans).toHaveLength(1);
  expect(spans[0].statuses).toEqual(statuses);
  expect(spans[0].ended).toBe(true);
}

// Runs withSpan on a callback that throws `message`; asserts the rejection.
// 例外 `message` を投げるコールバックで withSpan を実行し、Promise が reject されることを検証する。
async function expectSpanRejects(
  name: string,
  message: string,
  options?: { autoOkOnSuccess?: boolean },
) {
  await expect(
    withSpan(
      name,
      {},
      async () => {
        throw new Error(message);
      },
      options,
    ),
  ).rejects.toThrow(message);
}

describe('withSpan', () => {
  // 【補足】setStatus が毎回失敗する状況で、警告ログが 30 秒に 1 回へ間引かれることを確認する。
  // 偽タイマー（vi.useFakeTimers）で時刻を操作: 時刻 0 で 3 回失敗 → 警告 1 件（2 件は抑止）、
  // 30 秒超過後に 4 回目 → 2 件目の警告に「suppressed 2 similar warning(s)」と抑止件数が付く。
  it('rate-limits repeated telemetry operation warnings and reports suppressed count', async () => {
    mockState.throwOnSetStatus = true;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);

      await withSpan('test.status-fail-1', {}, async () => 1);
      await withSpan('test.status-fail-2', {}, async () => 2);
      await withSpan('test.status-fail-3', {}, async () => 3);

      expect(debugWarnCalls).toHaveLength(1);
      expect(debugWarnCalls[0]?.[0]).toContain('OTel span setStatus failed');
      expect(debugWarnCalls[0]?.[0]).not.toContain('suppressed');

      vi.setSystemTime(30_001);
      await withSpan('test.status-fail-4', {}, async () => 4);

      expect(debugWarnCalls).toHaveLength(2);
      expect(debugWarnCalls[1]?.[0]).toContain(
        'suppressed 2 similar warning(s)',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('sets OK status when callback resolves without setting status', async () => {
    const result = await withSpan('test.op', { key: 'value' }, async () => 42);

    expect(result).toBe(42);
    expectOnlySpan([{ code: SpanStatusCode.OK }]);
    expect(spans[0].name).toBe('test.op');
  });

  it('preserves ERROR status set by callback (does not overwrite with OK)', async () => {
    // The callback returns normally; only its ERROR status may be present.
    // コールバックは正常に戻る。存在してよいのはコールバックが設定した ERROR ステータスだけ。
    // 【補足】例: フックがツール実行を拒否した場合など、例外にせず ERROR を記録するケース。
    await withSpan('test.handled-error', {}, async (span) => {
      span.setStatus(errorStatus('hook denied'));
    });

    expectOnlySpan([errorStatus('hook denied')]);
  });

  // 【補足】span.setStatus が書き換え不可でも、tracer.ts が「ステータス設定済みか」を別の方法で追跡し、
  // 自動 OK で上書きしないことを確認する。
  it('tracks explicit status without mutating non-writable spans', async () => {
    mockState.nonWritableSetStatus = true;

    await withSpan('test.non-writable-status', {}, async (span) => {
      span.setStatus(errorStatus('custom error'));
    });

    expectOnlySpan([errorStatus('custom error')]);
  });

  // 【補足】例外メッセージそのもの（機密を含みうる）はスパンに載せず、固定文言 'Operation failed' にする。
  it('sets ERROR status when callback throws and no status was set', async () => {
    await expectSpanRejects('test.throw', 'something failed');

    expectOnlySpan([errorStatus('Operation failed')]);
    expect(JSON.stringify(spans[0].statuses)).not.toContain('something failed');
  });

  it('does not overwrite ERROR when callback throws after setting status', async () => {
    await expect(
      withSpan('test.throw-after-status', {}, async (span) => {
        span.setStatus(errorStatus('custom error'));
        throw new Error('exception');
      }),
    ).rejects.toThrow('exception');

    // Only the callback's status should be present
    // コールバックが設定したステータスだけが存在すべき。
    expectOnlySpan([errorStatus('custom error')]);
  });

  it('ends the span even when callback throws', async () => {
    await expectSpanRejects('test.ensure-end', 'boom');

    expect(spans[0].ended).toBe(true);
  });

  // 【補足】以下 3 件: OTel 側の失敗（setStatus/end の例外）があっても、withSpan の戻り値や
  // 元の例外がそのまま呼び出し元に届くこと。テレメトリの不具合でエージェント本体の動作を壊さないための保証。
  it('does not let OK status failures mask a successful result', async () => {
    mockState.throwOnSetStatus = true;

    const result = await withSpan('test.status-fail', {}, async () => 42);

    expect(result).toBe(42);
    expect(spans[0].statuses).toEqual([]);
    expect(spans[0].ended).toBe(true);
    expect(debugWarnCalls[0]?.[0]).toContain('OTel span setStatus failed');
  });

  it('does not let ERROR status failures mask the original error', async () => {
    mockState.throwOnSetStatus = true;

    await expectSpanRejects('test.error-status-fail', 'original failure');

    expect(spans[0].statuses).toEqual([]);
    expect(spans[0].ended).toBe(true);
  });

  it('does not let span end failures mask the original error', async () => {
    mockState.throwOnEnd = true;

    await expectSpanRejects('test.end-fail', 'original failure');

    expect(spans[0].statuses).toEqual([errorStatus('Operation failed')]);
    expect(spans[0].ended).toBe(false);
  });

  it('passes attributes to the span', async () => {
    await withSpan(
      'test.attrs',
      { tool_name: 'read', call_id: '123' },
      async () => {},
    );

    expect(spans[0].attributes).toEqual({ tool_name: 'read', call_id: '123' });
  });

  // 【補足】autoOkOnSuccess: false のときは成功時に自動で OK を付けない（呼び出し側が自分でステータスを決める）。
  // ただし例外時の ERROR 設定は従来どおり行われる。
  describe('autoOkOnSuccess option', () => {
    it('does not auto-set OK when autoOkOnSuccess is false and callback resolves', async () => {
      await withSpan('test.no-auto-ok', {}, async () => 42, {
        autoOkOnSuccess: false,
      });

      expectOnlySpan([]);
    });

    it('still sets ERROR when callback throws and autoOkOnSuccess is false', async () => {
      await expectSpanRejects('test.throw-no-auto', 'fail', {
        autoOkOnSuccess: false,
      });

      expect(spans).toHaveLength(1);
      expect(spans[0].statuses).toEqual([errorStatus('Operation failed')]);
    });

    it('preserves caller-set ERROR with autoOkOnSuccess false', async () => {
      await withSpan(
        'test.error-no-auto',
        {},
        async (span) => {
          span.setStatus(errorStatus('hook denied'));
        },
        { autoOkOnSuccess: false },
      );

      expect(spans).toHaveLength(1);
      expect(spans[0].statuses).toEqual([errorStatus('hook denied')]);
    });

    it('allows caller to set OK explicitly with autoOkOnSuccess false', async () => {
      await withSpan(
        'test.explicit-ok',
        {},
        async (span) => {
          span.setStatus({ code: SpanStatusCode.OK });
          return 'done';
        },
        { autoOkOnSuccess: false },
      );

      expect(spans).toHaveLength(1);
      expect(spans[0].statuses).toEqual([{ code: SpanStatusCode.OK }]);
    });
  });
});

// 【補足】startSpanWithContext: スパンを手動で開始し、そのスパンを親とするコンテキストで関数を実行する
// runInContext を返す（終了は呼び出し側が行う）。ストリーミングなど withSpan の枠に収まらない処理用。
describe('startSpanWithContext', () => {
  it('returns a span and runInContext function', () => {
    const { span, runInContext } = startSpanWithContext('test.manual', {
      key: 'val',
    });

    expect(span).toBeDefined();
    expect(typeof runInContext).toBe('function');
  });

  it('runInContext executes the function and returns its result', () => {
    const { runInContext } = startSpanWithContext('test.ctx', {});
    const result = runInContext(() => 'hello');
    expect(result).toBe('hello');
  });
});

describe('createSessionRootContext', () => {
  // モックの trace.setSpan / wrapSpanContext はスパンコンテキストそのものを返す。
  // 【補足】そのため createSessionRootContext() の戻り値をスパンコンテキスト（traceId 等）として直接読める。
  // The mocked trace.setSpan/wrapSpanContext return the span context itself.
  const rootContext = (sessionId: string) =>
    createSessionRootContext(sessionId) as unknown as {
      traceId: string;
      spanId: string;
      traceFlags: number;
      isRemote: boolean;
    };

  it('derives a deterministic traceId from session ID (spanId is random)', () => {
    expect(rootContext('session-123').traceId).toBe(
      deriveTraceId('session-123'),
    );
  });

  // 【補足】OTEL_TRACES_SAMPLER 環境変数ごとに、セッションルートの traceFlags（SAMPLED/NONE）を検証する表駆動テスト。
  // parentbased_* 系サンプラーは親のフラグに従うため、ルートが SAMPLED でないと子スパンが 1 つも記録されない。
  // そのため未設定・parentbased_*（always_off 以外）・always_on では SAMPLED、それ以外では NONE になる。
  // it.each は配列の各行を引数としてテストを生成し、'%s' に 1 列目のタイトルが入る。
  it.each([
    [
      'uses TraceFlags.SAMPLED by default (no OTEL_TRACES_SAMPLER)',
      undefined,
      'session-123',
      TraceFlags.SAMPLED,
    ],
    [
      'uses TraceFlags.NONE when a custom sampler is configured',
      'traceidratio',
      'session-456',
      TraceFlags.NONE,
    ],
    [
      'uses TraceFlags.SAMPLED when OTEL_TRACES_SAMPLER=always_on',
      'always_on',
      'session-ao',
      TraceFlags.SAMPLED,
    ],
    [
      'uses TraceFlags.NONE when OTEL_TRACES_SAMPLER=always_off',
      'always_off',
      'session-aoff',
      TraceFlags.NONE,
    ],
    [
      'uses TraceFlags.SAMPLED when OTEL_TRACES_SAMPLER=parentbased_always_on',
      'parentbased_always_on',
      'session-789',
      TraceFlags.SAMPLED,
    ],
    [
      'uses TraceFlags.NONE when OTEL_TRACES_SAMPLER=parentbased_always_off',
      'parentbased_always_off',
      'session-off',
      TraceFlags.NONE,
    ],
    [
      'uses TraceFlags.SAMPLED for parentbased_traceidratio (parent flag gates children)',
      'parentbased_traceidratio',
      'session-pb-ratio',
      TraceFlags.SAMPLED,
    ],
  ])('%s', (_title, sampler, sessionId, expected) => {
    // 【補足】process.env を書き換えるので、finally で必ず元の値へ戻す（他テストへの影響防止）。
    const original = process.env['OTEL_TRACES_SAMPLER'];
    if (sampler === undefined) delete process.env['OTEL_TRACES_SAMPLER'];
    else process.env['OTEL_TRACES_SAMPLER'] = sampler;
    try {
      expect(rootContext(sessionId).traceFlags).toBe(expected);
    } finally {
      if (original !== undefined) process.env['OTEL_TRACES_SAMPLER'] = original;
      else delete process.env['OTEL_TRACES_SAMPLER'];
    }
  });

  it('generates a valid 16-char hex spanId', () => {
    expect(rootContext('session-123').spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('produces same traceId for same session ID', () => {
    expect(rootContext('session-abc').traceId).toBe(
      rootContext('session-abc').traceId,
    );
  });

  it('produces different traceId for different session IDs', () => {
    expect(rootContext('session-abc').traceId).not.toBe(
      rootContext('session-xyz').traceId,
    );
  });
});

// 【補足】新しいスパンの親として、getSpan の結果に関係なく常に context.active()（現在の非同期コンテキスト）を
// 使うことを確認する。AsyncLocalStorage で伝わる現在の文脈に正しくぶら下げるため。
describe('parent context selection', () => {
  it('always uses context.active() as parent', async () => {
    mockState.activeContext = { _sentinel: 'active' };

    await withSpan('test.active-parent', {}, async () => {});

    expect(mockState.lastParentCtx).toBe(mockState.activeContext);
  });

  it('uses context.active() even when no active span exists', async () => {
    const activeCtx = { _sentinel: 'empty-context' };
    mockState.getSpanReturn = undefined;
    mockState.activeContext = activeCtx;

    await withSpan('test.fallback', {}, async () => {});

    expect(mockState.lastParentCtx).toBe(activeCtx);
  });

  it('applies the same parent context logic for startSpanWithContext', () => {
    mockState.activeContext = { _sentinel: 'active-for-manual' };

    startSpanWithContext('test.manual', {});

    expect(mockState.lastParentCtx).toBe(mockState.activeContext);
  });
});

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: trace-context.ts（現在の OpenTelemetry トレース文脈を取り出すユーティリティ）のテスト。
// 取り出した traceId/spanId はログとトレースの相関や、シェルコマンドへの TRACEPARENT 伝播に使われる。
// 検証観点:
//   1. アクティブスパン → セッションルートスパンの優先順位で文脈を取ること
//   2. 無効な ID（全ゼロ）・スパンなし・OTel API の例外では null を返す（テレメトリ不具合で本処理を落とさない）こと
//   3. W3C traceparent 形式（`00-<traceId>-<spanId>-<flags>`）への整形
//   4. シェルへのトレース伝播フラグの ON/OFF
// @opentelemetry/api と session-context.js はモックに置き換え、スパンの有無を自由に作り出している。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { trace } from '@opentelemetry/api';
import type { Span, Context } from '@opentelemetry/api';
import { getSessionContext } from './session-context.js';
import {
  getActiveSpanTraceContext,
  getSessionRootTraceContext,
  getTraceContext,
  formatTraceparent,
  setShellTracePropagation,
  isShellTracePropagationEnabled,
  ZERO_TRACE_ID,
} from './trace-context.js';

// 【補足】vi.hoisted() は vi.mock() と同様にファイル先頭へ巻き上げられて実行される。
// 下の vi.mock() ファクトリ内で使う定数は、こうして先に用意しないと「初期化前参照」になる。
// 全ゼロの traceId（32 桁）/ spanId（16 桁）は OTel で「無効」を意味する値。
const { INVALID_TRACE, INVALID_SPAN } = vi.hoisted(() => ({
  INVALID_TRACE: '0'.repeat(32),
  INVALID_SPAN: '0'.repeat(16),
}));

// 【補足】OTel API のうち trace-context.ts が使う部分だけを偽物にする。
// isSpanContextValid は本物と同様に「traceId・spanId どちらも全ゼロでない」ときだけ有効と判定する。
vi.mock('@opentelemetry/api', () => ({
  trace: {
    getActiveSpan: vi.fn().mockReturnValue(undefined),
    getSpan: vi.fn().mockReturnValue(undefined),
  },
  INVALID_TRACEID: INVALID_TRACE,
  isSpanContextValid: vi
    .fn()
    .mockImplementation(
      (ctx: { traceId: string; spanId: string }) =>
        ctx.traceId !== INVALID_TRACE && ctx.spanId !== INVALID_SPAN,
    ),
}));

vi.mock('./session-context.js', () => ({
  getSessionContext: vi.fn().mockReturnValue(undefined),
}));

// 【補足】spanContext() だけを持つ最小限の偽スパンを作るヘルパー。
function mockSpan(traceId: string, spanId: string, traceFlags: number): Span {
  return {
    spanContext: () => ({ traceId, spanId, traceFlags }),
  } as unknown as Span;
}

describe('trace-context', () => {
  // 【補足】各テストの前にモックを「スパンなし・セッション文脈なし・伝播 OFF」の初期状態へ戻す。
  // setShellTracePropagation はモジュール内グローバル状態なので、前のテストの影響を消す必要がある。
  beforeEach(() => {
    vi.mocked(trace.getActiveSpan).mockReturnValue(undefined);
    vi.mocked(trace.getSpan).mockReturnValue(undefined);
    vi.mocked(getSessionContext).mockReturnValue(undefined);
    setShellTracePropagation(false);
  });

  describe('getActiveSpanTraceContext', () => {
    it('returns trace context from active span', () => {
      vi.mocked(trace.getActiveSpan).mockReturnValue(
        mockSpan('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 1),
      );

      const ctx = getActiveSpanTraceContext();
      expect(ctx).toEqual({
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        spanId: 'bbbbbbbbbbbbbbbb',
        traceFlags: 1,
      });
    });

    // 【補足】OTel SDK 未初期化時はダミー（NOOP）スパンが返り、traceId が全ゼロになる。それを有効扱いしないこと。
    it('returns null for NOOP span with zero traceId', () => {
      vi.mocked(trace.getActiveSpan).mockReturnValue(
        mockSpan(ZERO_TRACE_ID, 'bbbbbbbbbbbbbbbb', 0),
      );

      expect(getActiveSpanTraceContext()).toBeNull();
    });

    it('returns null when no active span', () => {
      vi.mocked(trace.getActiveSpan).mockReturnValue(undefined);
      expect(getActiveSpanTraceContext()).toBeNull();
    });

    // 【補足】OTel 側の例外はテレメトリ補助処理の中で握りつぶし、呼び出し元へ伝播させないこと。
    it('returns null when getActiveSpan throws', () => {
      vi.mocked(trace.getActiveSpan).mockImplementation(() => {
        throw new Error('otel unavailable');
      });

      expect(getActiveSpanTraceContext()).toBeNull();
    });

    // 【補足】traceId だけ有効でも spanId が全ゼロなら無効な文脈として扱う。
    it('rejects span with valid traceId but zero spanId', () => {
      vi.mocked(trace.getActiveSpan).mockReturnValue(
        mockSpan('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', INVALID_SPAN, 1),
      );

      expect(getActiveSpanTraceContext()).toBeNull();
    });
  });

  // 【補足】セッションルートスパン: session-context.ts に保存されたセッション全体の親スパン。
  // getSessionContext() が返す Context から trace.getSpan() でスパンを取り出す流れを再現している。
  describe('getSessionRootTraceContext', () => {
    it('returns trace context from session root span', () => {
      const sessionCtx = {} as Context;
      vi.mocked(getSessionContext).mockReturnValue(sessionCtx);
      vi.mocked(trace.getSpan).mockImplementation((ctx) =>
        ctx === sessionCtx
          ? mockSpan('cccccccccccccccccccccccccccccccc', 'dddddddddddddddd', 1)
          : undefined,
      );

      const ctx = getSessionRootTraceContext();
      expect(ctx).toEqual({
        traceId: 'cccccccccccccccccccccccccccccccc',
        spanId: 'dddddddddddddddd',
        traceFlags: 1,
      });
    });

    it('returns null when no session context', () => {
      vi.mocked(getSessionContext).mockReturnValue(undefined);
      expect(getSessionRootTraceContext()).toBeNull();
    });

    it('returns null when getSessionContext throws', () => {
      vi.mocked(getSessionContext).mockImplementation(() => {
        throw new Error('session unavailable');
      });

      expect(getSessionRootTraceContext()).toBeNull();
    });

    it('returns null when session span has zero traceId', () => {
      const sessionCtx = {} as Context;
      vi.mocked(getSessionContext).mockReturnValue(sessionCtx);
      vi.mocked(trace.getSpan).mockReturnValue(
        mockSpan(ZERO_TRACE_ID, 'dddddddddddddddd', 0),
      );

      expect(getSessionRootTraceContext()).toBeNull();
    });
  });

  // 【補足】getTraceContext は「アクティブスパン優先、無ければセッションルート」の合成関数。
  describe('getTraceContext', () => {
    it('prefers active span over session root', () => {
      vi.mocked(trace.getActiveSpan).mockReturnValue(
        mockSpan('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 1),
      );
      const sessionCtx = {} as Context;
      vi.mocked(getSessionContext).mockReturnValue(sessionCtx);
      vi.mocked(trace.getSpan).mockReturnValue(
        mockSpan('cccccccccccccccccccccccccccccccc', 'dddddddddddddddd', 1),
      );

      const ctx = getTraceContext();
      expect(ctx?.traceId).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    });

    it('falls back to session root when no active span', () => {
      vi.mocked(trace.getActiveSpan).mockReturnValue(undefined);
      const sessionCtx = {} as Context;
      vi.mocked(getSessionContext).mockReturnValue(sessionCtx);
      vi.mocked(trace.getSpan).mockImplementation((ctx) =>
        ctx === sessionCtx
          ? mockSpan('cccccccccccccccccccccccccccccccc', 'dddddddddddddddd', 1)
          : undefined,
      );

      const ctx = getTraceContext();
      expect(ctx?.traceId).toBe('cccccccccccccccccccccccccccccccc');
    });

    it('returns null when neither source has context', () => {
      expect(getTraceContext()).toBeNull();
    });
  });

  // 【補足】W3C Trace Context 仕様の traceparent ヘッダー形式。末尾 2 桁が traceFlags の 16 進表記
  // （01 = サンプリング済み）。1 バイトを超える値は下位 8 ビットだけに切り詰める（0x1ff → ff）。
  describe('formatTraceparent', () => {
    it('formats with traceFlags=0', () => {
      expect(
        formatTraceparent({
          traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          spanId: 'bbbbbbbbbbbbbbbb',
          traceFlags: 0,
        }),
      ).toBe('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-00');
    });

    it('formats with traceFlags=1 (sampled)', () => {
      expect(
        formatTraceparent({
          traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          spanId: 'bbbbbbbbbbbbbbbb',
          traceFlags: 1,
        }),
      ).toBe('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
    });

    it('formats with traceFlags=255', () => {
      expect(
        formatTraceparent({
          traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          spanId: 'bbbbbbbbbbbbbbbb',
          traceFlags: 255,
        }),
      ).toBe('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-ff');
    });

    it('masks traceFlags to one byte', () => {
      expect(
        formatTraceparent({
          traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          spanId: 'bbbbbbbbbbbbbbbb',
          traceFlags: 0x1ff,
        }),
      ).toBe('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-ff');
    });
  });

  // 【補足】シェルツールが子プロセスへ TRACEPARENT 環境変数を渡すかどうかのフラグ。既定は無効。
  // packages/core/src/services/shellContextEnv.ts がこのフラグを見て getTraceContext() の結果を渡す。
  describe('shellTracePropagation', () => {
    it('defaults to false', () => {
      expect(isShellTracePropagationEnabled()).toBe(false);
    });

    it('can be enabled and disabled', () => {
      setShellTracePropagation(true);
      expect(isShellTracePropagationEnabled()).toBe(true);

      setShellTracePropagation(false);
      expect(isShellTracePropagationEnabled()).toBe(false);
    });
  });
});

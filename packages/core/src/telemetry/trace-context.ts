/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTelemetry（OTel）の現在のトレース文脈（traceId/spanId）を取り出し、
// W3C Trace Context の `traceparent` 形式に整形するユーティリティ。
// 主な利用箇所:
//   - packages/core/src/services/shellContextEnv.ts: シェル実行時に TRACEPARENT 環境変数として子プロセスへ伝播
//   - packages/core/src/utils/debugLogger.ts: デバッグログへ traceId を付与
//   - packages/core/src/telemetry/daemon-tracing.ts: デーモン通信のメタデータへ traceparent を付与
// シェルへの伝播可否フラグは packages/core/src/telemetry/sdk.ts の初期化/終了処理で設定される。
import { trace, isSpanContextValid, INVALID_TRACEID } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import { getSessionContext } from './session-context.js';

// 【補足】全ゼロの無効な traceId（'000...0'）。「トレースなし」を表す番兵値として外部で比較に使う。
export const ZERO_TRACE_ID = INVALID_TRACEID;

// 【補足】ログ相関に必要な最小限のスパン情報。traceFlags の下位ビット 0x01 はサンプリング済みを表す。
export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
}

// 【補足】スパンから有効なコンテキストだけを取り出す。span が無い、または traceId/spanId が
// 無効（全ゼロ等）なら null。`span?.spanContext()` はオプショナルチェーンで、span が undefined なら
// 呼び出さずに undefined を返す（Java の null チェック付き呼び出しの省略形）。
function extractTraceContext(span: Span | undefined): TraceContext | null {
  const ctx = span?.spanContext();
  if (ctx && isSpanContextValid(ctx)) {
    return {
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      traceFlags: ctx.traceFlags,
    };
  }
  return null;
}

// 【補足】現在アクティブなスパン（AsyncLocalStorage ベースの OTel コンテキスト上）の情報。
// テレメトリ処理の例外が本処理を壊さないよう、例外はすべて握りつぶして null を返す。
export function getActiveSpanTraceContext(): TraceContext | null {
  try {
    return extractTraceContext(trace.getActiveSpan());
  } catch {
    return null;
  }
}

// 【補足】セッション全体のルートスパン（session-context.ts の setSessionContext で保存されたもの）の情報。
// アクティブスパンが無い箇所（コールバック内など）でもセッション単位で相関できるようにするための代替手段。
export function getSessionRootTraceContext(): TraceContext | null {
  try {
    const sessionCtx = getSessionContext();
    return extractTraceContext(
      sessionCtx ? trace.getSpan(sessionCtx) : undefined,
    );
  } catch {
    return null;
  }
}

// 【補足】アクティブスパンを優先し、無ければセッションルートにフォールバックする。
// `??` は左辺が null/undefined のときだけ右辺を評価する演算子（Null 合体演算子）。
export function getTraceContext(): TraceContext | null {
  return getActiveSpanTraceContext() ?? getSessionRootTraceContext();
}

// 【補足】W3C traceparent ヘッダー形式 `version-traceId-spanId-flags` に整形する。
// 例: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01（version は常に 00、flags は 2 桁 16 進）。
export function formatTraceparent(ctx: TraceContext): string {
  const flags = (ctx.traceFlags & 0xff).toString(16).padStart(2, '0');
  return `00-${ctx.traceId}-${ctx.spanId}-${flags}`;
}

// 【補足】シェルコマンドへ TRACEPARENT を渡すかどうかのモジュール内グローバル状態。
// 設定 getOutboundCorrelationPropagateTraceContext() の値が sdk.ts の初期化時に反映され、終了時に false に戻る。
let shellTracePropagationEnabled = false;

export function setShellTracePropagation(enabled: boolean): void {
  shellTracePropagationEnabled = enabled;
}

export function isShellTracePropagationEnabled(): boolean {
  return shellTracePropagationEnabled;
}

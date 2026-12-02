/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContextKey, type Context } from '@opentelemetry/api';

// 【補足】このファイルの役割: テレメトリ（OpenTelemetry）用の「セッション」情報を保持する。
// 2 種類の仕組みがある:
// 1. モジュールレベル変数（sessionRootContext / currentSessionId）— プロセス全体で 1 つだけの
//    「現在のセッション」。packages/core/src/telemetry/sdk.ts の初期化・セッション切替時に
//    setSessionContext() で設定され、trace-context.ts が getSessionContext() で参照する。
// 2. OTel Context 上の値（sessionIdContextKey）— スパンの親子関係とともに伝搬する
//    セッション ID。1 プロセスで複数セッションを扱うデーモン（qwen serve）でも、
//    どのセッションのスパンかを正しく区別するために使う（session-tracing.ts、daemon-tracing.ts）。
// OTel の Context は不変（immutable）オブジェクトで、setValue は新しい Context を返す。

const sessionIdContextKey = createContextKey('qwen-code.telemetry.session-id');

let sessionRootContext: Context | undefined;
let currentSessionId: string | undefined;

// 【補足】セッションのルートトレースコンテキストとセッション ID を差し替える。
// undefined を渡すとクリアされる（テレメトリ終了時など）。
export function setSessionContext(
  ctx: Context | undefined,
  sessionId?: string,
): void {
  sessionRootContext = ctx;
  currentSessionId = sessionId;
}

export function getSessionContext(): Context | undefined {
  return sessionRootContext;
}

/**
 * Returns the most recent session ID passed to setSessionContext.
 * This remains the final compatibility fallback for single-session telemetry
 * paths that have no explicit owner or scoped context.
 *
 * 日本語
 * setSessionContext に最後に渡されたセッション ID を返す。
 * 明示的な所有者やスコープ付きコンテキストを持たない、単一セッション前提のテレメトリ経路
 * 向けに、互換性のための最終フォールバックとして残している。
 * 【補足】優先順位は session-tracing.ts / sdk-impl.ts で
 * 「Context 上の ID → sessionIdContext（AsyncLocalStorage）→ この値」の順になっている。
 */
export function getCurrentSessionId(): string | undefined {
  return currentSessionId;
}

// 【補足】ctx にセッション ID を載せた新しい Context を返す。sessionId が空なら ctx をそのまま返す。
export function setSessionIdOnContext(
  ctx: Context,
  sessionId: string | undefined,
): Context {
  if (!sessionId) return ctx;
  return ctx.setValue(sessionIdContextKey, sessionId);
}

// 【補足】Context に載ったセッション ID を取り出す。getValue の戻り値は unknown なので、
// 空でない文字列のときだけ返す（型ガードで安全に絞り込む）。
export function getSessionIdFromContext(ctx: Context): string | undefined {
  const sessionId = ctx.getValue(sessionIdContextKey);
  return typeof sessionId === 'string' && sessionId ? sessionId : undefined;
}

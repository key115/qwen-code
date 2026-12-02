/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionUsageStatsSnapshot } from '../artifacts/tokenUsageTotals';
import type { ManagedDiagnosticStats } from './managed-agent-provider';

// 【補足】このファイルの役割: Managed（サーバー管理型）セッションの診断統計を、
// 入力欄付近のトークン使用量表示（ComposerUsageStats）が使う共通形式
// SessionUsageStatsSnapshot（artifacts/tokenUsageTotals.ts）へ変換する。
// 主な呼び出し元: ManagedSessionsPage.tsx（managedDiagnosticStatsToUsageSnapshot(stats)）。
// ローカル（デーモン）セッションと Managed セッションで UI 部品を共通化するためのアダプター層。

/**
 * Projects a Managed session's diagnostic statistics envelope onto the
 * backend-neutral snapshot consumed by {@link ComposerUsageStats}.
 *
 * Fails closed when statistics are unsupported, unrecorded, or carry no known
 * token counts. Uses `statistics.totals` so truncated or omitted per-model
 * breakdowns still report complete session totals, leaves `promptCount` at `0`
 * (Managed tracks LLM requests rather than user turns), and marks
 * `cacheHitUnknown` when no request reported cached token counts.
 *
 * 日本語
 * Managed セッションの診断統計エンベロープを、{@link ComposerUsageStats} が利用する
 * バックエンド非依存のスナップショットへ射影（変換）する。
 *
 * 統計が非対応・未記録、または既知のトークン数を含まない場合は安全側に倒して（fail closed）
 * 空のスナップショットを返す。モデル別内訳が切り詰め・省略されていてもセッション全体の合計を
 * 正しく報告できるよう `statistics.totals` を使う。`promptCount` は `0` のままにする
 * （Managed はユーザーのターン数ではなく LLM リクエスト数を記録しているため）。
 * キャッシュ済みトークン数を報告したリクエストが 1 件もなければ `cacheHitUnknown` を立てる。
 *
 * 【補足】戻り値の models には実モデル名ではなく 'totals' という 1 キーだけを入れ、
 * 合計値を 1 モデル分として表示させている。
 */
export function managedDiagnosticStatsToUsageSnapshot(
  stats: ManagedDiagnosticStats,
): SessionUsageStatsSnapshot {
  const empty: SessionUsageStatsSnapshot = {
    sessionId: stats.sessionId,
    promptCount: 0,
    models: {},
  };
  if (
    stats.availability === 'unsupported' ||
    stats.availability === 'not_recorded' ||
    !stats.statistics
  ) {
    return empty;
  }
  const totals = stats.statistics.totals;
  const hasKnownTokens =
    totals.usageKnown.total > 0 ||
    totals.usageKnown.prompt > 0 ||
    totals.usageKnown.candidates > 0;
  if (totals.requests.total <= 0 || !hasKnownTokens) {
    return empty;
  }
  return {
    sessionId: stats.sessionId,
    promptCount: 0,
    cacheHitUnknown: totals.usageKnown.cached <= 0,
    models: {
      totals: {
        api: {
          totalRequests: totals.requests.total,
          totalErrors: totals.requests.error,
          totalLatencyMs: totals.latencyMs,
        },
        tokens: {
          prompt: totals.tokens.prompt,
          candidates: totals.tokens.candidates,
          total: totals.tokens.total,
          cached: totals.usageKnown.cached > 0 ? totals.tokens.cached : 0,
          thoughts: totals.tokens.thoughts,
        },
        // Managed exposes generation-window throughput timing rather than
        // full-request output-speed duration; omitting totalOutputSpeedDurationMs
        // selects the matching generation-window rate formula in outputSpeed.
        //
        // 日本語
        // Managed が提供するのはリクエスト全体の出力速度計測時間ではなく、生成区間（generation window）
        // のスループット計測値である。totalOutputSpeedDurationMs をあえて省略することで、
        // outputSpeed 側で生成区間ベースの対応する速度計算式が選ばれる。
        generation: {
          timedRequests: totals.timing.generationCount,
          totalTtftMs: totals.timing.totalTtftMs,
          totalGenerationDurationMs: totals.timing.totalGenerationMs,
          totalThroughputOutputTokens: totals.timing.throughputOutputTokens,
        },
      },
    },
  };
}

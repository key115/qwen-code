/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
// 【補足】このファイルの役割: retryWithBackoff（utils/retry.ts）が試行ごとに設定する「リトライ情報」を、
// 引数で受け渡さずに下位層（コンテンツ生成器やロギング）へ伝えるための AsyncLocalStorage を定義する。
// 設定側: packages/core/src/utils/retry.ts の retryWithBackoff()（retryContext.run(...)）。
// 参照側: LoggingContentGenerator（テレメトリーのスパン属性）、packages/core/src/qwen/qwenContentGenerator.ts、
// packages/core/src/core/anthropicContentGenerator/anthropicContentGenerator.ts、
// packages/core/src/core/openaiResponsesContentGenerator/responses-pipeline.ts（retryContext.getStore()?.singleAttempt）。

/**
 * Per-attempt retry context propagated through AsyncLocalStorage from
 * `retryWithBackoff` down to `LoggingContentGenerator`. Lets each per-attempt
 * `qwen-code.llm_request` span carry meaningful `attempt` / `request_setup_ms`
 * / `retry_total_delay_ms` attributes without changing the LLM API surface.
 *
 * See docs/design/telemetry-llm-request-timing-design.md (Phase 4b, D4).
 *
 * 日本語
 * 試行ごとのリトライコンテキスト。`retryWithBackoff` から `LoggingContentGenerator` まで
 * AsyncLocalStorage を通じて伝播される。これにより、LLM API のインターフェースを変えずに、
 * 試行ごとの `qwen-code.llm_request` スパンへ意味のある `attempt` / `request_setup_ms` /
 * `retry_total_delay_ms` 属性を付けられる。
 *
 * 詳細は docs/design/telemetry-llm-request-timing-design.md（Phase 4b, D4）を参照。
 */
export interface RetryAttemptContext {
  /**
   * 1-based monotonic iteration counter for the current `retryWithBackoff`
   * execution. Always reflects "this is the Nth time fn was called",
   * regardless of normal vs persistent retry mode. Unaffected by the
   * `attempt = maxAttempts - 1` clamping that keeps the persistent-mode loop
   * alive.
   *
   * 日本語
   * 現在の `retryWithBackoff` 実行における、1 始まりで単調増加する反復カウンター。
   * 通常モードか永続リトライモードかに関係なく、常に「fn を何回目に呼んだか」を表す。
   * 永続モードのループを続けるための `attempt = maxAttempts - 1` という頭打ち処理の影響を受けない。
   */
  readonly attempt: number;
  /**
   * Sum of all backoff delays BEFORE this attempt started (ms). 0 for attempt 1.
   * Accumulates across the retry loop.
   *
   * 日本語
   * この試行が始まるより前のバックオフ待機時間の合計（ミリ秒）。1 回目の試行では 0。
   * リトライループを通じて累積する。
   */
  readonly retryTotalDelayMs: number;
  /**
   * Time from `retryWithBackoff` entry to THIS attempt's start (ms). 0 for
   * attempt 1 of a no-retry success. For attempt N>1, equals cumulative time
   * spent in attempts 1..N-1 plus their backoff sleeps. Computed in `retry.ts`
   * immediately before `await fn()` to avoid measurement drift across layers.
   *
   * 日本語
   * `retryWithBackoff` に入ってからこの試行が始まるまでの時間（ミリ秒）。再試行なしで成功した
   * 1 回目の試行では 0。N>1 回目では、1〜N-1 回目の試行にかかった時間とそれらのバックオフ待機の
   * 合計に等しい。層をまたいだ計測のずれを避けるため、`retry.ts` で `await fn()` の直前に計算する。
   */
  readonly requestSetupMs: number;
  // 【補足】【推測】baseLlmClient.ts の isolatedRequest（独立した単発リクエスト）で true になる。
  // true のとき、各コンテンツ生成器は認証エラー時のトークン更新や自動復旧の再送を行わず、
  // 設定の extra_body による max_tokens 等の上書きも適用しない。
  /** Mod completion attempt. The wire also rejects redirects and keeps the call's request fields. （Mod の補完のための単発試行。通信（wire）側でもリダイレクトを拒否し、呼び出し側のリクエストフィールドを維持する） */
  readonly singleAttempt?: boolean;
}

// 【補足】AsyncLocalStorage は Java の ThreadLocal に相当する Node.js の仕組み。
// retryContext.run(ctx, fn) の中で実行された非同期処理からは retryContext.getStore() で ctx を取得できる。
export const retryContext = new AsyncLocalStorage<RetryAttemptContext>();

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Pipeline-state cleanup after compression completes.
 *
 * This is the pipeline half of post-compact cleanup. It covers state reachable
 * from the compression context:
 *   - query-scoped consecutiveFailures counter (auto-compact back-off)
 *   - MemoryContextManager.refresh() so nested-memory / AGENTS.md pick up
 *     file changes that happened during the compressed-away turns
 *
 * UI notification (scrollback row for "Conversation compacted") is NOT done
 * here — it is handled by `applyPostCompact`'s `onCompactionPersisted`
 * callback, which fires atomically with the transcript write so the banner
 * only appears when the compaction is actually on disk. Scoping via that
 * callback also prevents subagent pipelines (which don't pass it) from
 * leaking compactions into the parent's scrollback.
 *
 * The *attachment-context* half of cleanup lives in post-compact-recovery.ts
 * — it needs the AttachmentToolUseContext owned by QueryEngine, which is not
 * reachable from this pipeline stage. See that file's docblock for the
 * list of delta fields reset there and the recovery attachments built.
 *
 * Together these two files implement the single runPostCompactCleanup()
 * pattern, split along the pipeline vs. engine ownership boundary.
 *
 * 日本語
 * 圧縮完了後のパイプライン状態のクリーンアップ。
 *
 * 圧縮後クリーンアップのうち「パイプライン側」の半分。圧縮コンテキストから到達できる状態を扱う:
 *   - クエリ単位の consecutiveFailures カウンター（自動圧縮のバックオフ用）
 *   - MemoryContextManager.refresh()。圧縮で消えたターン中に起きたファイル変更を、
 *     ネストしたメモリ／AGENTS.md が拾えるようにする
 *
 * UI 通知（"Conversation compacted" のスクロールバック行）はここでは行わない。
 * `applyPostCompact` の `onCompactionPersisted` コールバックが担当し、トランスクリプト書き込みと
 * 不可分に発火するので、圧縮が実際にディスクへ保存されたときだけバナーが出る。
 * このコールバックで範囲を限定することで、（それを渡さない）サブエージェントのパイプラインの圧縮が
 * 親のスクロールバックに漏れるのも防いでいる。
 *
 * クリーンアップの「添付コンテキスト側」の半分は post-compact-recovery.ts にある。
 * QueryEngine が所有する AttachmentToolUseContext が必要で、このパイプライン段階からは到達できないためである。
 * そこでリセットされる差分フィールドや構築される復元用添付の一覧は、そのファイルの docblock を参照。
 *
 * この 2 ファイルが合わせて単一の runPostCompactCleanup() パターンを実装しており、
 * パイプラインとエンジンの所有権の境界に沿って分割されている。
 * 【注意: 実装との差異】このリポジトリには post-compact-recovery.ts も QueryEngine も存在しない。
 * 添付の復元は現在 apply-post-compact.ts / post-compact-finalize.ts が担っている（記述が古い）。
 *
 * 【補足】呼び出し元: pipeline.ts の CompressionPipeline（圧縮結果確定後に runCompressionCleanup を呼ぶ）。
 * 自動圧縮のサーキットブレーカー（連続失敗回数・blockedReason）の更新はこの関数だけが行う。
 */

import { CompressionStatus } from '../core/turn-events.js';
import { isBlockingCompactionFailureReason } from './types.js';
import type {
  CompressionPipelineResult,
  CompressionStageContext,
} from './types.js';

// 【補足】処理の流れ:
// 1. 成功（COMPRESSED / CONTENT_TRUNCATED）→ 失敗カウンターと理由をリセット。COMPRESSED ならメモリを再読込して終了。
// 2. 手動・リアクティブ（trigger !== 'auto'）の失敗は自動圧縮の失敗予算を消費しない。
// 3. キャンセル・プロバイダーへのアクセス失敗は「モデルが要約できない」証拠ではないので数えない。
// 4. トークン数計算エラーはローカルの問題なので 'local_error' でブロック。
// 5. モデルリクエスト失敗のうち再試行しても直らない理由（blocking）はブロック。
// 6. それ以外の失敗（トークン膨張・空要約・モデルリクエスト失敗）は consecutiveFailures を +1。
// tracking は参照で渡された可変オブジェクトなので、ここでの代入が呼び出し元の状態に反映される。
export async function runCompressionCleanup(
  result: CompressionPipelineResult,
  context: CompressionStageContext,
): Promise<void> {
  const { compressionStatus } = result.info;
  const tracking = context.input.autoCompactTracking;

  if (
    compressionStatus === CompressionStatus.COMPRESSED ||
    compressionStatus === CompressionStatus.CONTENT_TRUNCATED
  ) {
    tracking.consecutiveFailures = 0;
    delete tracking.lastFailureReason;
    delete tracking.blockedReason;
    if (compressionStatus === CompressionStatus.COMPRESSED) {
      // Refresh memory context so post-compact state picks up any
      // file changes that occurred during the compressed-away turns.
      // The compact refresh resets hook dedup inside the manager's queued
      // transaction so it cannot race with another in-flight refresh.
      //
      // 日本語
      // 圧縮で消えたターン中に起きたファイル変更を圧縮後の状態に反映するため、メモリコンテキストを再読込する。
      // compact 用の refresh は、マネージャーのキューに入ったトランザクション内でフックの重複排除状態をリセットするので、
      // 実行中の別の refresh と競合（race）しない。
      const mcm = context.input.config.getMemoryContextManager?.();
      if (mcm) {
        await mcm.refresh('compact');
      }
    }
    return;
  }

  // Manual and reactive compaction may clear the breaker on success, but their
  // failures must never consume the automatic retry budget.
  // 手動圧縮・リアクティブ圧縮は成功時にブレーカーを解除してよいが、
  // その失敗が自動圧縮の再試行予算を消費してはならない。
  if (context.input.trigger !== 'auto') {
    return;
  }

  if (
    context.input.abortSignal?.aborted ||
    result.info.failureReason === 'cancelled' ||
    // The request runner already bounded access waiting/retries. This failure
    // says nothing about the model's ability to summarize after access recovers.
    // リクエスト実行側がアクセス待ち／再試行をすでに上限付きで行っている。この失敗は、
    // アクセス回復後にモデルが要約できるかどうかについて何も示さない。
    result.info.failureReason === 'provider_access'
  ) {
    return;
  }

  const failureReason =
    result.info.failureReason ??
    CompressionStatus[compressionStatus].toLowerCase();

  if (
    compressionStatus === CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR
  ) {
    tracking.blockedReason = 'local_error';
    tracking.lastFailureReason = failureReason;
    return;
  }

  if (
    compressionStatus === CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST
  ) {
    // Blocking reasons (retrying can't repair them) short-circuit the breaker.
    // Membership is enforced against the shared union by the type guard, so
    // adding a blocking reason is a compile error at its table, not a silently
    // mis-counted breaker strike here.
    //
    // 日本語
    // ブロック対象の理由（再試行しても直らないもの）はブレーカーを即座に作動させる。
    // 対象かどうかは型ガードが共有のユニオン型に対して判定するので、ブロック理由を追加すると
    // ここで黙ってブレーカーの回数を数え間違えるのではなく、その定義表でコンパイルエラーになる。
    const reason = result.info.failureReason;
    if (isBlockingCompactionFailureReason(reason)) {
      tracking.blockedReason = reason;
      tracking.lastFailureReason = reason;
      return;
    }
  }

  if (
    compressionStatus ===
      CompressionStatus.COMPRESSION_FAILED_INFLATED_TOKEN_COUNT ||
    compressionStatus === CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY ||
    compressionStatus === CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST
  ) {
    tracking.consecutiveFailures += 1;
    tracking.lastFailureReason = failureReason;
  }
}

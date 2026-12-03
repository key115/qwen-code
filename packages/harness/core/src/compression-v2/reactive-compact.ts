/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reactive compact — triggered by a real API prompt-too-long error.
 *
 * Unlike auto-compact (which fires proactively before sending the request),
 * reactive compact fires *after* the API returns a genuine context-overflow
 * error.  It compresses the current history and signals the agent loop to
 * retry the API call with the compacted history.
 *
 * Design:
 *  - Single-shot per query iteration: the agent-loop guards the call site
 *    with `!state.hasAttemptedReactiveCompact` to prevent infinite retry loops.
 *  - Delegates to `CompressionPipeline.compress({ force: true, trigger: 'reactive' })`
 *    so the same fork-compact path are reused.
 *  - Does NOT fire the PreCompact hook (the hook was not designed for
 *    error-recovery scenarios; it is already fired by the pipeline internally).
 *
 * 日本語
 * リアクティブ圧縮 — API が実際に返した prompt-too-long（プロンプト過長）エラーを契機に起動する。
 *
 * 自動圧縮（リクエスト送信前に予防的に起動する）と異なり、リアクティブ圧縮は API が本物の
 * コンテキスト溢れエラーを返した「後」に起動する。現在の履歴を圧縮し、圧縮後の履歴で API 呼び出しを
 * 再試行するようエージェントループに知らせる。
 *
 * 設計:
 *  - クエリの 1 反復につき 1 回限り: 無限再試行ループを防ぐため、エージェントループ側が
 *    `!state.hasAttemptedReactiveCompact` で呼び出し箇所をガードする。
 *  - `CompressionPipeline.compress({ force: true, trigger: 'reactive' })` に委譲し、
 *    同じ fork-compact の経路を再利用する。
 *  - この関数自身は PreCompact フックを発火しない（このフックはエラー回復の場面向けに設計されておらず、
 *    パイプライン内部ですでに発火されるため）。
 *
 * 【補足】呼び出し元: packages/harness/core/src/event-bus/llm/request-preparation.ts（API エラー後の回復処理）。
 * ガードのフラグは core/query-runtime-state.ts の hasAttemptedReactiveCompact で、
 * event-bus/conversation/model-settled.ts で参照されている。
 */

import type { CompressionPipeline, CompressOptions } from './pipeline.js';
import type { Message } from './message-types.js';
import type { CompressionPipelineResult } from './types.js';
import { CompressionStatus } from '../core/turn-events.js';
import { isCancellationError } from '../utils/errors.js';
import { runLogger } from '../utils/runLogger.js';


export interface ReactiveCompactParams {
  /** Current message history (full, including boundary markers). （現在のメッセージ履歴。境界マーカーを含む全体。） */
  history: readonly Message[];
  /** The pipeline to delegate compression to. （圧縮を委譲するパイプライン。） */
  compressionPipeline: CompressionPipeline;
  /** Base compress options (minus `force`/`trigger`, which are overridden). （基本の圧縮オプション。`force`/`trigger` は上書きされるので除外している。） */
  // 【補足】Omit<T, K> は型 T からプロパティ K を取り除いた型を作るユーティリティ型。
  compressOptions: Omit<CompressOptions, 'force' | 'trigger'>;
}

/**
 * Attempt reactive compaction after a prompt-too-long API error.
 *
 * Returns the pipeline result when compaction succeeded, or `null` when
 * the pipeline produced no new history (NOOP or failure).
 *
 * Callers are responsible for ensuring this is only called once per query
 * iteration (guard with `!state.hasAttemptedReactiveCompact`).
 *
 * 日本語
 * prompt-too-long の API エラー後にリアクティブ圧縮を試みる。
 *
 * 圧縮に成功したらパイプラインの結果を返し、新しい履歴が作られなかった（NOOP または失敗）場合は `null` を返す。
 *
 * クエリの 1 反復につき 1 回だけ呼ばれることを保証するのは呼び出し側の責任
 * （`!state.hasAttemptedReactiveCompact` でガードする）。
 * 【補足】キャンセル（中断）による例外だけは再スローし、上位に中断を伝える。
 * それ以外の例外はログに出して null（＝回復できなかった）を返し、呼び出し側は元のエラーを扱う。
 */
export async function tryReactiveCompact(
  params: ReactiveCompactParams,
): Promise<CompressionPipelineResult | null> {
  const { history, compressionPipeline, compressOptions } = params;

  runLogger.debug(
    '[reactive-compact] API returned prompt-too-long — triggering forced compaction',
  );

  let result: CompressionPipelineResult;
  try {
    result = await compressionPipeline.compress(history, {
      ...compressOptions,
      force: true,
      trigger: 'reactive',
    });
  } catch (err) {
    if (isCancellationError(err, compressOptions.abortSignal)) {
      throw err;
    }
    runLogger.error('[reactive-compact] compress() threw:', err);
    return null;
  }

  if (
    result.newHistory === null ||
    result.info.compressionStatus !== CompressionStatus.COMPRESSED
  ) {
    runLogger.debug(
      '[reactive-compact] compression did not produce a new history — status:',
      result.info.compressionStatus,
    );
    return null;
  }

  runLogger.debug(
    `[reactive-compact] compacted: ${result.info.originalTokenCount} → ${result.info.newTokenCount} tokens`,
  );
  return result;
}

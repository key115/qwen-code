/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 圧縮の「境界マーカー」（system/compact_boundary メッセージ）の生成と検索。
// - createCompactBoundaryMessage: 圧縮成功時に新しい履歴の先頭へ置くマーカーを作る（compact-utils.ts から呼ばれる）。
// - findCompressionBoundary: 履歴から最新のマーカーを探し、「マーカーまで（prefix）」と
//   「その後ろの圧縮対象（contents）」に分ける（pipeline.ts の CompressionPipeline.compress() 冒頭で呼ばれる）。
// 境界情報を別ファイル（sidecar）に持たず、トランスクリプト自体から復元できるのがポイント。
import { randomUUID } from 'node:crypto';
import type {
  CompactMetadata,
  Message,
  SystemMessage,
} from '../protocol/transcript/message.js';
import type { CompressionBoundary } from './types.js';

/**
 * Constructs the in-memory `system/compact_boundary` marker that the
 * compression-v2 pipeline prepends to every successful compaction's
 * `newHistory`. The marker is what `findCompressionBoundary` scans for on
 * subsequent compressions — boundary state is reconstructed from the
 * transcript itself, with no sidecar lookup required.
 *
 * The transcript writer chains this marker to the last pre-compact entry
 * via its normal `parent` arg, so callers do not need to pre-compute
 * parent UUIDs here.
 *
 * 日本語
 * compression-v2 パイプラインが、圧縮に成功するたびに `newHistory` の先頭へ置く
 * メモリ上の `system/compact_boundary` マーカーを作る。以降の圧縮では `findCompressionBoundary` が
 * このマーカーを探す。境界の状態はトランスクリプト自体から再構築され、別ファイル（sidecar）の参照は不要。
 *
 * トランスクリプトの書き込み側（transcript writer）が通常の `parent` 引数でこのマーカーを
 * 圧縮前の最後のエントリに連結するので、呼び出し側がここで親 UUID を計算しておく必要はない。
 */
export function createCompactBoundaryMessage(
  metadata: CompactMetadata,
): SystemMessage {
  return {
    type: 'system',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    subtype: 'compact_boundary',
    content: 'Conversation compacted',
    level: 'info',
    // Marks the boundary as the chain-break point in the transcript writer:
    // `parentUuid` flips to null and `logicalParentUuid` points at the last
    // pre-compact entry, so resume-time reconstruction can choose whether
    // to walk into the pre-compact prefix or stop at the boundary.
    //
    // 日本語
    // このマーカーを transcript writer における「チェーンの切れ目」として示す:
    // `parentUuid` は null になり、`logicalParentUuid` が圧縮前の最後のエントリを指す。
    // これにより resume 時の再構築で、圧縮前の部分まで辿るか境界で止まるかを選べる。
    isCompactSummary: true,
    compactMetadata: metadata,
  };
}

/**
 * Locates the latest in-memory compression boundary by scanning the
 * unfiltered runtime history for the most recent
 * `system/compact_boundary` marker.
 *
 * The marker itself stays in `prefixContents`; `contents` is the slice
 * starting immediately after it, filtered to model-visible conversation
 * messages that participate in compression. Runtime attachment messages are
 * preserved because normalizeMessagesForAPI() expands them into the actual
 * prompt blocks sent to the model. Dropping them here makes compact forks
 * diverge from the parent request prefix and prevents prompt-cache reuse.
 *
 * 日本語
 * フィルタしていない実行時履歴を後ろから走査し、最新の `system/compact_boundary` マーカーを見つけて
 * メモリ上の最新の圧縮境界を特定する。
 *
 * マーカー自体は `prefixContents` 側に残る。`contents` はマーカー直後からのスライスで、
 * 圧縮に参加するモデル可視の会話メッセージだけに絞り込んだもの。実行時の添付（attachment）メッセージは残す。
 * normalizeMessagesForAPI() がそれらをモデルへ送る実際のプロンプトブロックに展開するためである。
 * ここで落とすと、圧縮用フォークのリクエストが親リクエストのプレフィックスと食い違い、
 * プロンプトキャッシュ（prompt cache）を再利用できなくなる。
 * 【補足】マーカーが無い（まだ一度も圧縮していない）場合は、履歴全体を contents とし source を 'initial_history' にする。
 */
export function findCompressionBoundary(
  history: readonly Message[],
): CompressionBoundary {
  for (let i = history.length - 1; i >= 0; i--) {
    const candidate = history[i];
    if (
      candidate?.type === 'system' &&
      candidate.subtype === 'compact_boundary'
    ) {
      const startIndex = i + 1;
      return {
        startIndex,
        prefixContents: history.slice(0, startIndex),
        contents: filterCompressible(history.slice(startIndex)),
        source: 'compact_boundary',
      };
    }
  }

  return {
    startIndex: 0,
    prefixContents: [],
    contents: filterCompressible(history),
    source: 'initial_history',
  };
}

// 【補足】user / assistant / attachment のみ残す（system メッセージ等は圧縮対象外）。
// `(msg): msg is Message =>` は型ガード（type predicate）の書き方。filter の戻り値型を絞り込むための構文。
function filterCompressible(slice: readonly Message[]): Message[] {
  return slice.filter(
    (msg): msg is Message =>
      msg.type === 'user' ||
      msg.type === 'assistant' ||
      msg.type === 'attachment',
  );
}

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptMessage } from '../../protocol/transcript/entry.js';
import type { Message } from '../../protocol/transcript/message.js';
import { projectTranscriptMessages } from './resume-projector.js';
import { isChainParticipant } from './session-writer.js';

// 【補足】このファイルの役割: 解決済みの「履歴系列（lineage: ルートから末端までの親子チェーン）」上で、
// 指定メッセージを境界として「残す部分」と「捨てる部分」を切り分ける。
// Fork（分岐）・Resume（再開）・Rewind（巻き戻し）の共通処理。
// 主な呼び出し元: conversation-rewind.ts、repository.ts、services/fork-session-service.ts、
// services/sessionResumeData.ts。

// 【補足】'through-target' = 対象メッセージを含めて残す（Fork/Resume）、
// 'before-target' = 対象メッセージの直前まで残す（Rewind）。文字列リテラルのユニオン型は Java の enum に近い使い方。
export type HistoricalLineageSelectionMode =
  | 'through-target'
  | 'before-target';

// 【補足】選択結果。retainedChain/discardedChain は生のトランスクリプトエントリ、
// runtimeMessages は LLM に渡す実行時メッセージへ射影（projection）したもの、
// retainedLeafUuid は残したチェーンの末端（次に追記する際の親 UUID）。
export interface HistoricalLineageSelection {
  readonly target: TranscriptMessage;
  readonly retainedChain: readonly TranscriptMessage[];
  readonly discardedChain: readonly TranscriptMessage[];
  readonly runtimeMessages: readonly Message[];
  readonly retainedLeafUuid: string | null;
}

/**
 * Selects an operation boundary on an already resolved historical lineage.
 *
 * Fork and resume retain the target, while Rewind excludes it. Runtime state
 * is always projected from the selected raw chain, so pre-boundary targets use
 * their original ancestry and post-boundary targets retain the Compact Summary.
 *
 * 日本語
 * 解決済みの過去の系列上で、操作の境界位置を選択する。
 *
 * Fork と Resume は対象メッセージを残し、Rewind は対象を除外する。実行時の状態は常に
 * 選択された生のチェーンから射影されるため、圧縮（compact）境界より前の対象は元の祖先を使い、
 * 境界より後の対象は Compact Summary（圧縮要約）を保持する。
 *
 * 【補足】findLastIndex を使うのは、同じ UUID が複数回現れても最後（最新）のものを境界にするため。
 * 対象が見つからなければ undefined を返し、呼び出し側でエラー扱いにする。
 */
export function selectHistoricalLineage(
  lineage: readonly TranscriptMessage[],
  targetUuid: string,
  mode: HistoricalLineageSelectionMode,
): HistoricalLineageSelection | undefined {
  const targetIndex = lineage.findLastIndex(
    (message) => message.uuid === targetUuid,
  );
  if (targetIndex < 0) {
    return undefined;
  }

  const retainedEnd =
    mode === 'through-target' ? targetIndex + 1 : targetIndex;
  const retainedChain = lineage.slice(0, retainedEnd);
  return {
    target: lineage[targetIndex],
    retainedChain,
    discardedChain: lineage.slice(retainedEnd),
    runtimeMessages: projectTranscriptMessages(retainedChain, 'runtime'),
    retainedLeafUuid: findRetainedLeafUuid(retainedChain),
  };
}

// 【補足】チェーンを末尾から見て、親子チェーンに参加する（isChainParticipant）最後のメッセージの
// UUID を返す。チェーンに参加しないメタ的なエントリを末端と誤認しないため。該当なしなら null。
function findRetainedLeafUuid(
  chain: readonly TranscriptMessage[],
): string | null {
  for (let index = chain.length - 1; index >= 0; index--) {
    const message = chain[index];
    if (message && isChainParticipant(message)) {
      return message.uuid;
    }
  }
  return null;
}

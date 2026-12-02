/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ChatCompressionRecordPayload,
  ChatRecord,
} from './chatRecordingService.js';
import { getUsageOutputTokenCountForPromptEstimate } from './tokenEstimation.js';

// 【補足】このファイルの役割: セッション再開（resume）時に、保存済みトランスクリプト
// （ChatRecord の列）から「直近のプロンプトトークン数」を復元する。再開直後でも
// コンテキストウィンドウ使用量の表示や圧縮判定ができるようにするためのもの。
// 主な呼び出し元:
// - packages/core/src/services/session-transcript-reader.ts（ResumeTokenCountsAccumulator を
//   ストリーム読み込み中に 1 レコードずつ与える）
// - packages/core/src/services/sessionService.ts（getResumeTokenCounts / getResumePromptTokenCount）
// 方針: 「最後に見つかった候補レコード」が勝つ（後勝ち）。候補は
//   (1) usageMetadata を持つ assistant レコード（API が返した実測値）
//   (2) chat_compression の system レコード（圧縮後の新トークン数。推定値の場合あり）

// 【補足】復元結果。isEstimated が true なら promptTokenCount は推定値（実測ではない）。
export interface ResumeTokenCounts {
  promptTokenCount: number;
  outputTokenCount: number;
  isEstimated: boolean;
}

// 【補足】レコードを先頭から順に add() で流し込み、最後に finish() で結果を得る
// 逐次集計器。全レコードを配列に持たずに済むので、大きな JSONL をストリーム読み込み
// する session-transcript-reader.ts から使われる。
export class ResumeTokenCountsAccumulator {
  private value: ResumeTokenCounts | undefined;

  add(record: ChatRecord): void {
    if (record.type === 'assistant') {
      const usage = record.usageMetadata;
      // 【補足】promptTokenCount が無ければ totalTokenCount で代用する。`??` は
      // null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
      // 0 は if (candidate) で偽になるため「候補なし」として扱われ、前の値が残る。
      const candidate = usage?.promptTokenCount ?? usage?.totalTokenCount;
      if (candidate) {
        this.value = {
          promptTokenCount: candidate,
          outputTokenCount: getUsageOutputTokenCountForPromptEstimate(usage),
          isEstimated: false,
        };
      }
      return;
    }

    // 【補足】履歴圧縮（chat compression）後は、圧縮後の新しいトークン数が以後の基準になる。
    // 出力トークンは圧縮レコード自体には無いので 0。推定フラグが無い古い記録は推定扱い（true）。
    if (record.type === 'system' && record.subtype === 'chat_compression') {
      const payload = record.systemPayload as
        | ChatCompressionRecordPayload
        | undefined;
      if (payload?.info) {
        this.value = {
          promptTokenCount: payload.info.newTokenCount,
          outputTokenCount: 0,
          isEstimated: payload.info.newTokenCountIsEstimated ?? true,
        };
      }
    }
  }

  finish(): ResumeTokenCounts | undefined {
    return this.value;
  }
}

// 【補足】add() が値を更新しうるレコードかどうかを判定する（add と同じ条件）。
// session-transcript-reader.ts が「最後の候補レコード」を覚えておくために使う。
export function isResumeTokenCountsCandidate(record: ChatRecord): boolean {
  if (record.type === 'assistant') {
    const usage = record.usageMetadata;
    return Boolean(usage?.promptTokenCount ?? usage?.totalTokenCount);
  }
  if (record.type !== 'system' || record.subtype !== 'chat_compression') {
    return false;
  }
  const payload = record.systemPayload as
    | ChatCompressionRecordPayload
    | undefined;
  return payload?.info !== undefined;
}

// 【補足】メモリ上の会話全体からまとめて集計する簡易版。候補が 1 つも無ければ undefined。
export function getResumeTokenCounts(conversation: {
  messages: readonly ChatRecord[];
}): ResumeTokenCounts | undefined {
  const accumulator = new ResumeTokenCountsAccumulator();
  for (const record of conversation.messages) accumulator.add(record);
  return accumulator.finish();
}

// 【補足】上の結果からプロンプトトークン数だけを取り出すショートカット。
export function getResumePromptTokenCount(conversation: {
  messages: readonly ChatRecord[];
}): number | undefined {
  return getResumeTokenCounts(conversation)?.promptTokenCount;
}

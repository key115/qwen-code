/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptMessage } from '../../protocol/transcript/entry.js';
import { ResumeReadError } from './resume-read-budget.js';
import { runLogger } from '../../utils/runLogger.js';

// 【補足】このファイルの役割: 過去バージョンで書かれたトランスクリプトを読み込む際の
// 互換性チェック・正規化を行う小さな関数群。主な利用元は resume-projector.ts（実行時メッセージへの射影）。
// value is X の戻り値型は「型ガード（type guard）」で、true のとき呼び出し側でその型として扱える
// （Java の instanceof 後のキャストを型システムが自動で行うイメージ）。

/** Structural scans must not reject optional metadata before selecting a chain. （構造スキャンでは、チェーンを選ぶ前の段階で任意メタデータを理由に拒否してはならない。） */
// 【補足】value が { messageUuid: string } を持つオブジェクトかだけを緩く確認する。
// 他のフィールドが壊れていても、ここでは落とさない。
export function hasReplacementTarget(
  value: unknown,
): value is { messageUuid: string } {
  return isRecord(value) && isString(value['messageUuid']);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Only runtime projection consumes content. Keep raw entries/graph links intact. （content を使うのは実行時射影だけ。生のエントリやグラフのリンクには手を加えない。） */
// 【補足】選択済みチェーンのメッセージを、LLM に渡す前に検証・正規化する。
// - system: content が文字列でなければ失敗。
// - assistant で content が文字列: 古い形式なので [{type:'text', ...}] のブロック配列に変換する。
// - user で content が文字列: そのまま（文字列のまま意味が通じる）。
// - content が配列: 各ブロックに type 文字列があるかを確認。おかしなものを黙って捨てると、
//   tool_use と tool_result の対応が崩れ、LLM API がエラーを返す原因になるため失敗させる。
export function normalizeSelectedMessage(
  entry: TranscriptMessage,
): TranscriptMessage {
  if (entry.type === 'system') {
    if (typeof entry.content !== 'string')
      failSelectedMessage(entry, 'content');
    return entry;
  }
  if (entry.type !== 'user' && entry.type !== 'assistant') return entry;
  const content: unknown = entry.message.content;
  if (typeof content === 'string') {
    // Plain text has the same meaning in historical user and assistant records.
    // 過去の user/assistant レコードでは、プレーンテキストは同じ意味を持つ。
    if (entry.type === 'user') return entry;
    return {
      ...entry,
      message: {
        ...entry.message,
        content: [{ type: 'text', text: content, citations: null }],
      },
    };
  }
  if (!Array.isArray(content)) failSelectedMessage(entry, 'message.content');
  for (let index = 0; index < content.length; index++) {
    const block: unknown = content[index];
    // Do not silently discard unrecognizable content or tool call/result pairs.
    // 認識できないコンテンツや、ツール呼び出し/結果のペアを黙って捨ててはならない。
    if (!isRecord(block) || !isString(block['type'])) {
      failSelectedMessage(entry, `message.content[${index}].type`);
    }
  }
  return entry;
}

// 【補足】戻り値型 never は「必ず例外を投げて戻らない」ことを表す。これにより呼び出し後の
// コードで型の絞り込み（例: content が配列であること）が効く。
function failSelectedMessage(entry: TranscriptMessage, field: string): never {
  const error = new ResumeReadError('unsafe');
  // Keep the stable error code while making the offending entry actionable.
  // 安定したエラーコード（'unsafe'）は保ちつつ、問題のエントリを特定できるメッセージにする。
  error.message = `Transcript resume failed: unsafe (${entry.type} ${entry.uuid}, ${field}).`;
  runLogger.warn('transcript.resume.invalid_selected_message', {
    uuid: entry.uuid,
    type: entry.type,
    field,
  });
  throw error;
}

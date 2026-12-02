/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話圧縮（compaction）時に「要約せずそのまま残してよい末尾」の
// 開始位置を求める。呼び出し元は packages/core/src/services/chatCompressionService.ts。
// 最新のモデル応答と、それに対するツール結果がすべて揃った「完結した 1 操作」であれば、
// その応答の位置（インデックス）を返し、圧縮後もその部分を原文のまま保持できるようにする。
// ツール呼び出し（functionCall）とその結果（functionResponse）を切り離すと API エラーに
// なるため、少しでも対応が曖昧なら undefined（= 末尾を残さない）を返す保守的な実装。

import type { Content } from '@google/genai';
import { getApiHistoryPromptId } from '../utils/api-history-metadata.js';

/** Return a boundary only when the latest response is a complete operation. （最新の応答が完結した操作である場合に限り、境界を返す。） */
// 【補足】判定手順:
//   1. 最後の model エントリを start とする。それが「本物の応答」（functionCall か、思考でも
//      圧縮時の定型の了解応答でもないテキスト）であり、それより前にも本物の応答がなければ undefined
//   2. start の functionCall を「未対応リスト」に入れる
//   3. start 以降の各エントリ（+ 未コミットの pendingToolResult）を確認する。すべて user ロールで、
//      プロンプト ID を持たないなら functionResponse だけで構成されていなければならない
//   4. 各 functionResponse を id（無ければ名前）で未対応リストの呼び出しとちょうど 1 対 1 で対応付ける
//   5. すべて対応が付けば start を返す
// `readonly Content[]` は読み取り専用配列型（この関数は配列を変更しないことを型で示す）。
export function findRetainedCompactionTail(
  history: readonly Content[],
  pendingToolResult?: Content,
): number | undefined {
  const start = history.findLastIndex((entry) => entry.role === 'model');
  if (start < 2) return undefined;
  const isRealResponse = (entry: Content) =>
    entry.role === 'model' &&
    entry.parts?.some(
      (part) =>
        !!part.functionCall ||
        (!!part.text &&
          !part.thought &&
          part.text !== 'Got it. Thanks for the additional context!'),
    );
  if (
    !isRealResponse(history[start]) ||
    !history.slice(0, start).some(isRealResponse)
  ) {
    return undefined;
  }

  const calls = (history[start].parts ?? []).flatMap((part) =>
    part.functionCall ? [part.functionCall] : [],
  );
  const remaining = [...calls];
  const results = history.slice(start + 1);
  if (pendingToolResult) results.push(pendingToolResult);
  for (const entry of results) {
    if (entry.role !== 'user') return undefined;
    if (
      getApiHistoryPromptId(entry) === undefined &&
      (!entry.parts?.length ||
        entry.parts.some((part) => !part.functionResponse))
    ) {
      return undefined;
    }
    for (const part of entry.parts ?? []) {
      if (part.functionCall) return undefined;
      const result = part.functionResponse;
      if (!result) continue;
      const matches = remaining.filter((call) =>
        result.id
          ? call.id === result.id && call.name === result.name
          : !call.id && call.name === result.name,
      );
      // Missing IDs are safe only when the name identifies one call.
      // ID が無くても安全なのは、名前で呼び出しが 1 つに特定できる場合だけ。
      if (matches.length !== 1) return undefined;
      remaining.splice(remaining.indexOf(matches[0]), 1);
    }
  }
  return remaining.length === 0 ? start : undefined;
}

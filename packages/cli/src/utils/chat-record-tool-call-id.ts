/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: セッション記録（ChatRecord、チャット履歴の 1 レコード）から、
// ツール実行結果がどのツール呼び出し（tool call）に対応するかを示す呼び出し ID を取り出す。
// 呼び出し元: ui/utils/export/collect.ts（getExplicitToolResultCallId）、ui/utils/export/normalize.ts
// （getToolResultCallId）。会話のエクスポート時に、ツール呼び出しとその結果を突き合わせるために使う。
// `import type` は型としてだけ使う import で、コンパイル後の JavaScript からは消える（実行時に core を読み込まない）。

// 【補足】明示的な ID が見つからなければ、レコード自身の uuid を代わりの ID として返す（必ず文字列を返す版）。

export function getToolResultCallId(record: ChatRecord): string {
  return getExplicitToolResultCallId(record) ?? record.uuid;
}

// 【補足】ID の探索順: 1. toolCallResult.callId → 2. message.parts 内の functionResponse.id。
// どちらも空なら undefined（記録に ID が残っていない古い形式などを想定【推測】）。
export function getExplicitToolResultCallId(
  record: ChatRecord,
): string | undefined {
  const resultCallId = record.toolCallResult?.callId;
  if (typeof resultCallId === 'string' && resultCallId.length > 0) {
    return resultCallId;
  }

  return extractFunctionResponseId(record);
}

function extractFunctionResponseId(record: ChatRecord): string | undefined {
  if (!record.message?.parts) {
    return undefined;
  }

  for (const part of record.message.parts) {
    const id =
      // 【補足】`'functionResponse' in part` はプロパティの有無で型を絞り込む TypeScript の型ガード（in 演算子による narrowing）。
      // part はテキスト・関数呼び出し・関数応答などのユニオン型なので、関数応答の部品だけを対象にする。
      'functionResponse' in part ? part.functionResponse?.id : undefined;
    if (typeof id === 'string' && id.length > 0) {
      return id;
    }
  }

  return undefined;
}

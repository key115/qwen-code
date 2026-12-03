/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツールが生成した出力（producer payload）が大きすぎる場合に、
// 上限文字数で切り詰めるヘルパー boundedProducerPayload() を提供する。
// complete-task.ts（サブエージェントの完了報告）と activate-skill.ts（スキル本文の返却）から呼ばれる。
// これが無いと巨大な出力がそのまま会話履歴に入り、コンテキストウィンドウを圧迫してしまう。

import { DEFAULT_MAX_RESULT_SIZE_CHARS } from '../utils/fileUtils.js';
import { truncateString } from '../utils/textUtils.js';

// 【補足】output が maxChars（省略時は DEFAULT_MAX_RESULT_SIZE_CHARS）以下ならそのまま返す。
// 超える場合は truncateString() で切り詰め、末尾に「何文字削除したか」の注記を付ける。
// 注記を付けることで、LLM が出力が途中で切れていると認識できる。
export function boundedProducerPayload(
  output: string,
  maxChars = DEFAULT_MAX_RESULT_SIZE_CHARS,
): string {
  if (output.length <= maxChars) {
    return output;
  }

  return truncateString(
    output,
    maxChars,
    `\n... [output truncated - ${output.length - maxChars} chars removed]`,
  );
}

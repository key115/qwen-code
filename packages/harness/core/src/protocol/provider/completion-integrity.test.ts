/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { isMalformedToolUseCompletion } from './completion-integrity.js';

// 【補足】このファイルの役割: completion-integrity.ts の isMalformedToolUseCompletion() の単体テスト。
// 「stopReason が 'tool_use'（モデルがツール呼び出しを選んで止まった）なのに、構造化された
// tool_use ブロックが 1 つも無い」壊れた応答を正しく見分けられるかを確認する。
// 入力は ModelMessage のうち stopReason と blocks だけを持つ最小のオブジェクトで十分
// （関数の引数型が Pick<ModelMessage, 'stopReason' | 'blocks'> のため）。

describe('isMalformedToolUseCompletion', () => {
  // 【補足】異常系: モデルがツール呼び出しを本文テキスト（XML 風の <invoke ...>）として書いてしまった
  // ケースと、blocks が空のケース。どちらも「実行すべきツールが無いのに tool_use で停止」なので true。
  it('detects tool_use without a structured tool block', () => {
    expect(
      isMalformedToolUseCompletion({
        stopReason: 'tool_use',
        blocks: [{ type: 'text', text: '<invoke name="read_file">' }],
      }),
    ).toBe(true);
    expect(
      isMalformedToolUseCompletion({
        stopReason: 'tool_use',
        blocks: [],
      }),
    ).toBe(true);
  });

  // 【補足】正常系: 本物の tool_use ブロックがある場合と、通常の終了（end_turn）の場合は
  // 壊れていないので false。誤検知で正常な応答を弾かないことの確認。
  it('accepts a structured tool block and ordinary completions', () => {
    expect(
      isMalformedToolUseCompletion({
        stopReason: 'tool_use',
        blocks: [
          { type: 'tool_use', id: 'tool-1', name: 'read_file', input: {} },
        ],
      }),
    ).toBe(false);
    expect(
      isMalformedToolUseCompletion({
        stopReason: 'end_turn',
        blocks: [{ type: 'text', text: 'done' }],
      }),
    ).toBe(false);
  });
});

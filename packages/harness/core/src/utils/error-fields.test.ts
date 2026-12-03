/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getStackTop } from './error-fields.js';

// 【補足】このファイルの役割: error-fields.ts の getStackTop() のテスト。
// getStackTop() はスタックトレース文字列から最初の "at ..." 行（エラー発生箇所）だけを取り出す関数で、
// エラーをログ・テレメトリに記録する際の短い発生箇所情報として使われる【推測】。

describe('error-fields', () => {
  // 【補足】stack の 1 行目は "TypeError: terminated" のようなメッセージ行なので、
  // それを飛ばして最初のフレーム（先頭空白を除いた "at ..." 行）を返すことを確認する。
  // 例は undici（Node.js 組み込み fetch の実装）で通信が切れたときの典型的なスタック。
  it('returns the first stack frame instead of the error message line', () => {
    const stack = [
      'TypeError: terminated',
      '    at Fetch.onAborted (node:internal/deps/undici/undici:11132:53)',
      '    at Fetch.emit (node:events:518:28)',
    ].join('\n');

    expect(getStackTop(stack)).toBe(
      'at Fetch.onAborted (node:internal/deps/undici/undici:11132:53)',
    );
  });

  // 【補足】フレーム行が 1 つも無いときはメッセージ行を誤って返さず undefined にする。
  it('returns undefined when no stack frame is present', () => {
    expect(getStackTop('TypeError: terminated')).toBeUndefined();
  });
});

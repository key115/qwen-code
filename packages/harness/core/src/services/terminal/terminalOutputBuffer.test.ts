/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { TerminalOutputBuffer } from './terminalOutputBuffer.js';

// 【補足】このファイルの役割: TerminalOutputBuffer（端末出力を上限サイズ付きで保持するバッファ）の単体テスト。
// 長時間動くコマンドの出力を無制限に溜めるとメモリや LLM のコンテキストを圧迫するため、
// 上限を超えたら「先頭（head）と末尾（tail）だけ残し、間を省略表記にする」仕様になっている。
// ここでは 1) 上限以下ならそのまま、2) 超えたら head+省略+tail、3) tailText(n) で末尾 n 文字だけ取れる、を検証する。

describe('TerminalOutputBuffer', () => {
  it('keeps full output below the max size', () => {
    const buffer = new TerminalOutputBuffer(20);

    buffer.append('hello');
    buffer.append(' world');

    expect(buffer.toString()).toBe('hello world');
    expect(buffer.tailText()).toBe('hello world');
  });

  it('keeps head and tail when output exceeds the max size', () => {
    const buffer = new TerminalOutputBuffer(10);

    // 【補足】上限 10 文字に 15 文字を入れる → 先頭 5 + 末尾 5 を残し、間の 5 文字を省略メッセージに置き換える。
    buffer.append('abcdefghij12345');

    expect(buffer.toString()).toBe(
      'abcde\n[... 5 characters omitted ...]\n12345',
    );
  });

  it('returns a bounded tail view', () => {
    const buffer = new TerminalOutputBuffer(100);

    buffer.append('0123456789');

    expect(buffer.tailText(4)).toBe('6789');
  });
});

/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { describe, expect, it } from 'vitest';
import wrapText from './wrap-text.js';
import { stringWidth } from './stringWidth.js';

// 【補足】このファイルの役割: wrap-text.ts の wrapText() のうち、切り詰めモード（truncate-end / start / middle）のテスト。
// <Text wrap="truncate-..."> のように 1 行に収まらないテキストを省略記号（…）付きで切り詰める処理で、
// 文字数ではなく「端末の表示列数」（全角の CJK 文字は 2 列、stringWidth() で計算）で幅を守ることが要点。
// 列数を誤ると、全角文字を含む行が指定幅をはみ出してレイアウトが崩れる。
describe('wrapText truncation', () => {
  // 【補足】末尾・先頭・中央のどこを省略する場合でも、全角を含む結果が 10 列以内に収まり、… が入ること。
  it.each([
    'truncate-end',
    'truncate-start',
    'truncate-middle',
  ] as const)('respects terminal columns for CJK with %s', (mode) => {
    const result = wrapText('你好，terminal world', 10, mode);

    expect(stringWidth(result)).toBeLessThanOrEqual(10);
    expect(result).toContain('…');
  });

  // 【補足】中国語と英語が混ざった長文でも、… を含めてちょうど 154 列になり、… が幅の外にはみ出さないこと。
  it('keeps the ellipsis inside the requested width for long mixed text', () => {
    const text =
      '执行 MCP elicitation idle timeout CLI 验收。必须严格按顺序完成以下步骤：'.repeat(
        3,
      );
    const result = wrapText(text, 154, 'truncate-end');

    expect(stringWidth(result)).toBe(154);
    expect(result.endsWith('…')).toBe(true);
  });

  // 【補足】色指定（ANSI エスケープ）付きでも、エスケープ部分は幅 0 として列数を数えること。
  it('respects terminal columns for ANSI-styled CJK text', () => {
    const result = wrapText(
      '\x1b[31m你好，terminal world\x1b[0m',
      10,
      'truncate-end',
    );

    expect(stringWidth(result)).toBeLessThanOrEqual(10);
    expect(result).toContain('…');
  });

  // 【補足】32 KiB の赤い長い行を 80 列に切り詰めても、先頭の赤の指定が残り、79 文字 + … になること。
  it('truncates a long ANSI-styled line without losing its active style', () => {
    const result = wrapText(
      `\x1b[31m${'x'.repeat(32 * 1024)}\x1b[0m`,
      80,
      'truncate-end',
    );

    expect(result).toBe(`\x1b[31m${'x'.repeat(79)}…`);
    expect(stringWidth(result)).toBe(80);
  });
});

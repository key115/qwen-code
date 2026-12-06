/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyColor } from './colorize.js';
import type { DOMNode } from './dom.js';
import type Output from './output.js';
import renderBorder from './render-border.js';

// 【補足】このファイルの役割: render-border.ts の renderBorder()（Box の枠線を描く関数）のうち、
// 枠線の上辺に埋め込むテキスト（borderText、例: 「──── hello ─」）の配置・色・省略のテスト。

// 【補足】左右の枠を無効にした角丸（round）の枠を幅 width で描かせ、最初に書かれた行＝上辺の文字列を返す。
// Output（描画先バッファー）の write をモックにして、write(x, y, text) の第 3 引数（text）を取り出している。
function renderTopBorder(
  style: Record<string, unknown>,
  width: number,
): string {
  const write = vi.fn();
  const node = {
    style: {
      borderStyle: 'round',
      borderLeft: false,
      borderRight: false,
      ...style,
    },
    yogaNode: {
      getComputedWidth: () => width,
      getComputedHeight: () => 3,
    },
  } as unknown as DOMNode;
  renderBorder(0, 0, node, { write } as unknown as Output);
  return write.mock.calls[0][2] as string;
}

describe('renderBorder border text', () => {
  let previousLevel: typeof chalk.level;

  // 【補足】色付きの期待値を安定させるため chalk を True Color（レベル 3）に固定し、終了後に元へ戻す。
  beforeEach(() => {
    previousLevel = chalk.level;
    chalk.level = 3;
  });

  afterEach(() => {
    chalk.level = previousLevel;
  });

  // 【補足】右寄せ（align: 'end'）でも、テキストの右に枠線を 1 セル残し、テキストの前後に padding 分の空白を入れる。
  it('pads the text and keeps one border cell after it when aligned to the end', () => {
    const top = renderTopBorder(
      {
        borderText: {
          content: 'hello',
          position: 'top',
          align: 'end',
          padding: 1,
        },
      },
      12,
    );

    expect(top).toBe('──── hello ─');
  });

  // 【補足】テキスト部分は borderText.color、罫線部分は borderColor で、別々に色付けされること。
  it('colors the text with its own color and the dashes with the border color', () => {
    const top = renderTopBorder(
      {
        borderColor: '#112233',
        borderText: {
          content: 'hello',
          position: 'top',
          align: 'end',
          padding: 1,
          color: '#445566',
        },
      },
      12,
    );

    expect(top).toBe(
      applyColor('────', '#112233') +
        applyColor(' hello ', '#445566') +
        applyColor('─', '#112233'),
    );
  });

  // 【補足】borderDimColor（薄く表示）のとき、罫線だけでなくテキストにも dim が掛かること。
  it('dims colored text together with a dimmed border', () => {
    const top = renderTopBorder(
      {
        borderColor: '#112233',
        borderDimColor: true,
        borderText: {
          content: 'hello',
          position: 'top',
          align: 'end',
          padding: 1,
          color: '#112233',
        },
      },
      12,
    );

    expect(top).toBe(
      chalk.dim(applyColor('────', '#112233')) +
        chalk.dim(applyColor(' hello ', '#112233')) +
        chalk.dim(applyColor('─', '#112233')),
    );
  });

  // 【補足】幅が足りないときはテキストを省略記号（…）付きで切り詰め、左右に罫線を 1 セルずつ残す。
  it('truncates text that does not fit and keeps a border cell on each side', () => {
    const top = renderTopBorder(
      {
        borderText: {
          content: 'abcdefghij',
          position: 'top',
          align: 'end',
          padding: 1,
        },
      },
      10,
    );

    expect(top).toBe('─ abcde… ─');
  });

  // 【補足】テキストを 1 文字も入れられない極端に狭い幅では、テキストを諦めて罫線だけを描く。
  it.each([1, 2, 4])(
    'draws a plain border when %i cells cannot hold any text',
    (width) => {
      const top = renderTopBorder(
        {
          borderText: {
            content: 'hello',
            position: 'top',
            align: 'end',
            padding: 1,
          },
        },
        width,
      );

      expect(top).toBe('─'.repeat(width));
    },
  );
});

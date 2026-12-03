/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: diff-render.ts の renderDiffBody（unified diff 文字列を、行番号の溝（gutter）と
// 色付きの +/- 接頭辞を持つ「色付きテキスト断片の行配列」に変換する関数）を検証する。
// 戻り値は 1 行 = { text, color } の配列。ツール実行結果（ファイル編集の差分表示）を OpenTUI で描画するときに使われる。
// 検証するケース: 追加のみ（新規ファイル）は +/- なしの連番表示、追加・削除が混在する diff は行番号と色付き接頭辞、
// 削除のみ、空の diff（「No changes detected.」）、「\ No newline at end of file」マーカーの無視。
import { describe, expect, it, vi } from 'vitest';

// theme.ts builds SyntaxStyles at module scope; the real implementation
// needs the OpenTUI native FFI, which is unavailable under vitest's Node.
// 日本語: theme.ts はモジュール読み込み時に SyntaxStyle を作る。本物の実装は OpenTUI のネイティブ FFI を必要とし、
// vitest の Node 環境では使えないためスタブにする。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: {
    fromStyles: (styles: Record<string, unknown>) => ({ styles }),
  },
}));

import { renderDiffBody } from './diff-render.js';
import { C } from './theme.js';

// 【補足】通常のテキスト色の断片を作るヘルパー。期待値を短く書くためのもの。
const plain = (text: string) => ({ text, color: C.text });

describe('renderDiffBody', () => {
  it('renders an all-additions diff as plain sequentially numbered content', () => {
    const diff = [
      '--- /dev/null',
      '+++ b/new.ts',
      '@@ -0,0 +1,3 @@',
      '+const a = 1;',
      '+const b = 2;',
      '+const c = 3;',
    ].join('\n');
    expect(renderDiffBody(diff)).toEqual([
      [{ text: '1 ', color: C.dim }, plain('const a = 1;')],
      [{ text: '2 ', color: C.dim }, plain('const b = 2;')],
      [{ text: '3 ', color: C.dim }, plain('const c = 3;')],
    ]);
  });

  it('renders a mixed diff with numbered gutter and colored prefixes', () => {
    const diff = [
      'Index: packages/x/f.ts',
      '=== separator ===',
      '--- a/packages/x/f.ts',
      '+++ b/packages/x/f.ts',
      '@@ -10,4 +10,4 @@',
      ' keep',
      '-old line',
      '+new line',
      ' tail',
    ].join('\n');
    expect(renderDiffBody(diff)).toEqual([
      [
        { text: '10 ', color: C.dim },
        { text: '  ', color: C.text },
        plain('keep'),
      ],
      [
        { text: '11 ', color: C.dim },
        { text: '- ', color: C.red },
        plain('old line'),
      ],
      [
        { text: '11 ', color: C.dim },
        { text: '+ ', color: C.green },
        plain('new line'),
      ],
      [
        { text: '12 ', color: C.dim },
        { text: '  ', color: C.text },
        plain('tail'),
      ],
    ]);
  });

  it('renders a deletion-only diff through the mixed path', () => {
    const diff = ['@@ -1,2 +1 @@', '-gone', ' keep'].join('\n');
    expect(renderDiffBody(diff)).toEqual([
      [
        { text: '1 ', color: C.dim },
        { text: '- ', color: C.red },
        plain('gone'),
      ],
      [
        { text: '1 ', color: C.dim },
        { text: '  ', color: C.text },
        plain('keep'),
      ],
    ]);
  });

  it('reports no changes for an empty diff', () => {
    expect(renderDiffBody('')).toEqual([
      [{ text: 'No changes detected.', color: C.dim }],
    ]);
  });

  it('ignores the no-newline marker in both paths', () => {
    const newFile = [
      '@@ -0,0 +1,1 @@',
      '+only line',
      '\\ No newline at end of file',
    ].join('\n');
    expect(renderDiffBody(newFile)).toEqual([
      [{ text: '1 ', color: C.dim }, plain('only line')],
    ]);
    const mixed = [
      '@@ -1,1 +1,1 @@',
      '-old',
      '\\ No newline at end of file',
      '+new',
    ].join('\n');
    expect(renderDiffBody(mixed)).toEqual([
      [
        { text: '1 ', color: C.dim },
        { text: '- ', color: C.red },
        plain('old'),
      ],
      [
        { text: '1 ', color: C.dim },
        { text: '+ ', color: C.green },
        plain('new'),
      ],
    ]);
  });
});

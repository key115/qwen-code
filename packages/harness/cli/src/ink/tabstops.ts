/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: テキスト中のタブ文字（\t）を、次のタブ位置（8 列ごと）までの空白に置き換える。
// 端末にタブをそのまま送ると表示幅の計算（レイアウト）と実際の表示がずれるため、事前に空白へ展開する。
// 呼び出し元: packages/harness/cli/src/ink/dom.ts（テキストノードの値を設定するときに expandTabs() を通す）。
//
// Tab expansion, inspired by Ghostty's Tabstops.zig
// Uses 8-column intervals (POSIX default, hardcoded in terminals like Ghostty)
// Ghostty の Tabstops.zig を参考にしたタブの展開。
// POSIX の既定と同じく 8 列間隔とし、Ghostty などの端末でもこの幅が固定されている。

import { stringWidth } from './stringWidth.js';
import { createTokenizer } from './termio/tokenize.js';

const DEFAULT_TAB_INTERVAL = 8;

// 【補足】処理の流れ:
// 1. タブを含まなければ何もせず返す（高速パス）。
// 2. termio/tokenize.ts のトークナイザーで、ANSI エスケープシーケンス（'sequence'）と通常テキスト（'text'）に分ける。
//    エスケープシーケンスは表示幅 0 なので列位置を進めずにそのまま出力する。
// 3. テキストをタブと改行で分割し、タブは「interval - (現在列 % interval)」個の空白に、改行で列を 0 に戻す。
//    それ以外の部分は stringWidth()（全角は 2 列）で列を進める。
// 例: 'ab\tc' → 'ab' で列 2、タブは 6 個の空白になり 'ab      c'。
export function expandTabs(
  text: string,
  interval = DEFAULT_TAB_INTERVAL,
): string {
  if (!text.includes('\t')) {
    return text;
  }

  const tokenizer = createTokenizer();
  const tokens = tokenizer.feed(text);
  tokens.push(...tokenizer.flush());

  let result = '';
  let column = 0;

  for (const token of tokens) {
    if (token.type === 'sequence') {
      result += token.value;
    } else {
      // 【補足】正規表現をキャプチャグループ `( )` で囲むと、split の結果に区切り文字自身も含まれる。
      const parts = token.value.split(/(\t|\n)/);
      for (const part of parts) {
        if (part === '\t') {
          const spaces = interval - (column % interval);
          result += ' '.repeat(spaces);
          column += spaces;
        } else if (part === '\n') {
          result += part;
          column = 0;
        } else {
          result += part;
          column += stringWidth(part);
        }
      }
    }
  }

  return result;
}

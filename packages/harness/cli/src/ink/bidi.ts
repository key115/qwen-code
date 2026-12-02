/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

/**
 * Bidirectional text reordering for terminal rendering.
 *
 * Terminals on Windows do not implement the Unicode Bidi Algorithm,
 * so RTL text (Hebrew, Arabic, etc.) appears reversed. This module
 * applies the bidi algorithm to reorder ClusteredChar arrays from
 * logical order to visual order before Ink's LTR cell placement loop.
 *
 * On macOS terminals (Terminal.app, iTerm2) bidi works natively.
 * Windows Terminal (including WSL) does not implement bidi
 * (https://github.com/microsoft/terminal/issues/538).
 *
 * Detection: Windows Terminal sets WT_SESSION; native Windows cmd/conhost
 * also lacks bidi. We enable bidi reordering when running on Windows or
 * inside Windows Terminal (covers WSL).
 */
// 端末表示用に双方向テキストの順序を整える。
// Windows の端末は Unicode 双方向アルゴリズムに対応せず、ヘブライ語やアラビア語などの右横書きが逆順に見えるため、Ink がセルを左から配置する前に ClusteredChar 配列を論理順から表示順に変換する。
// macOS の Terminal.app や iTerm2 は双方向表示に対応するが、WSL を含む Windows Terminal や従来の cmd/conhost は対応しない。
// Windows 上、または WT_SESSION で Windows Terminal 内と判定した場合に並べ替えを有効にする。
// これで WSL も対象になる。
/// <reference path="./types.d.ts" />
import bidiFactory from 'bidi-js';

type ClusteredChar = {
  value: string;
  width: number;
  styleId: number;
  hyperlink: string | undefined;
};

let bidiInstance: ReturnType<typeof bidiFactory> | undefined;
let needsSoftwareBidi: boolean | undefined;

function needsBidi(): boolean {
  if (needsSoftwareBidi === undefined) {
    needsSoftwareBidi =
      process.platform === 'win32' ||
      typeof process.env['WT_SESSION'] === 'string' || // WSL in Windows Terminal（Windows Terminal 内の WSL。）
      process.env['TERM_PROGRAM'] === 'vscode'; // VS Code integrated terminal (xterm.js)（VS Code の統合端末（xterm.js）。）
  }
  return needsSoftwareBidi;
}

function getBidi() {
  if (!bidiInstance) {
    bidiInstance = bidiFactory();
  }
  return bidiInstance;
}

/**
 * Reorder an array of ClusteredChars from logical order to visual order
 * using the Unicode Bidi Algorithm. Active on terminals that lack native
 * bidi support (Windows Terminal, conhost, WSL).
 *
 * Returns the same array on bidi-capable terminals (no-op).
 */
// Unicode 双方向アルゴリズムで ClusteredChar の配列を論理順から表示順に並べ替える。
// Windows Terminal、conhost、WSL など端末自身が双方向表示を扱えない場合に有効。
// 対応端末では元の配列をそのまま返す。
export function reorderBidi(characters: ClusteredChar[]): ClusteredChar[] {
  if (!needsBidi() || characters.length === 0) {
    return characters;
  }

  // Build a plain string from the clustered chars to run through bidi
  // 双方向処理に渡すため、文字クラスタを結合して装飾のない文字列を作る。
  const plainText = characters.map((c) => c.value).join('');

  // Check if there are any RTL characters — skip bidi if pure LTR
  // 右横書きの文字があるかを確認し、すべて左横書きなら並べ替えを省く。
  if (!hasRTLCharacters(plainText)) {
    return characters;
  }

  const bidi = getBidi();
  const { levels } = bidi.getEmbeddingLevels(plainText, 'auto');

  // Map bidi levels back to ClusteredChar indices.
  // Each ClusteredChar may be multiple code units in the joined string.
  // 双方向の埋め込みレベルを ClusteredChar の位置に対応付ける。
  // 結合した文字列では一つの ClusteredChar が複数のコード単位を占めることがある。
  const charLevels: number[] = [];
  let offset = 0;
  for (let i = 0; i < characters.length; i++) {
    charLevels.push(levels[offset]!);
    offset += characters[i]!.value.length;
  }

  // Get reorder segments from bidi-js, but we need to work at the
  // ClusteredChar level, not the string level. We'll implement the
  // standard bidi reordering: find the max level, then for each level
  // from max down to 1, reverse all contiguous runs >= that level.
  // bidi-js の並べ替え区間は文字列上の位置で表されるが、ここでは ClusteredChar 単位で扱う。
  // 標準の手順に従い、最大の埋め込みレベルから 1 まで順に下げながら、そのレベル以上の連続部分を反転する。
  const reordered = [...characters];
  const maxLevel = Math.max(...charLevels);

  for (let level = maxLevel; level >= 1; level--) {
    let i = 0;
    while (i < reordered.length) {
      if (charLevels[i]! >= level) {
        // Find the end of this run
        // この連続部分の末尾を探す。
        let j = i + 1;
        while (j < reordered.length && charLevels[j]! >= level) {
          j++;
        }
        // Reverse the run in both arrays
        // 両方の配列でこの連続部分を反転する。
        reverseRange(reordered, i, j - 1);
        reverseRangeNumbers(charLevels, i, j - 1);
        i = j;
      } else {
        i++;
      }
    }
  }

  return reordered;
}

function reverseRange<T>(arr: T[], start: number, end: number): void {
  while (start < end) {
    const temp = arr[start]!;
    arr[start] = arr[end]!;
    arr[end] = temp;
    start++;
    end--;
  }
}

function reverseRangeNumbers(arr: number[], start: number, end: number): void {
  while (start < end) {
    const temp = arr[start]!;
    arr[start] = arr[end]!;
    arr[end] = temp;
    start++;
    end--;
  }
}

/**
 * Quick check for RTL characters (Hebrew, Arabic, and related scripts).
 * Avoids running the full bidi algorithm on pure-LTR text.
 */
// ヘブライ文字、アラビア文字などの右横書き文字を簡単に検出する。
// 左横書きだけのテキストに双方向アルゴリズム全体を実行せずに済む。
function hasRTLCharacters(text: string): boolean {
  // Hebrew: U+0590-U+05FF, U+FB1D-U+FB4F
  // Arabic: U+0600-U+06FF, U+0750-U+077F, U+08A0-U+08FF, U+FB50-U+FDFF, U+FE70-U+FEFF
  // Thaana: U+0780-U+07BF
  // Syriac: U+0700-U+074F
  // ヘブライ文字は U+0590～U+05FF と U+FB1D～U+FB4F、アラビア文字は U+0600～U+06FF、U+0750～U+077F、U+08A0～U+08FF、U+FB50～U+FDFF、U+FE70～U+FEFF。
  // ターナ文字は U+0780～U+07BF、シリア文字は U+0700～U+074F。
  return /[\u0590-\u05FF\uFB1D-\uFB4F\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF\u0780-\u07BF\u0700-\u074F]/u.test(
    text,
  );
}

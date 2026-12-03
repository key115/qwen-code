/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: log-update.ts が作った差分（Patch の配列）を、端末へ書く前に縮める最適化処理。
// ink.tsx の onRender() で LogUpdate.render() の直後に optimize(diff) として呼ばれ、
// 結果が terminal.ts の writeDiffToTerminal() に渡される。書き込むバイト数が減るほど描画が速く、ちらつきも減る。

import type { Diff } from './frame.js';

/**
 * Optimize a diff by applying all optimization rules in a single pass.
 * This reduces the number of patches that need to be written to the terminal.
 *
 * Rules applied:
 * - Remove empty stdout patches
 * - Merge consecutive cursorMove patches
 * - Remove no-op cursorMove (0,0) patches
 * - Concat adjacent style patches (transition diffs — can't drop either)
 * - Dedupe consecutive hyperlinks with same URI
 * - Cancel cursor hide/show pairs
 * - Remove clear patches with count 0
 */
// 一度の走査で差分の最適化規則をすべて適用し、端末へ書くパッチを減らす。
// 空の標準出力、移動量 0 のカーソル移動、件数 0 の消去を省き、連続する相対移動と隣り合うスタイル差分を結合する。
// 同じ URI の連続リンクをまとめ、カーソルの非表示・表示の対を相殺する。
export function optimize(diff: Diff): Diff {
  if (diff.length <= 1) {
    return diff;
  }

  // 【補足】result.length を毎回読まず、長さを len で自前管理している（ホットパスでの微小な高速化）。
  const result: Diff = [];
  let len = 0;

  for (const patch of diff) {
    const type = patch.type;

    // Skip no-ops
    // 何も変えないパッチは省く。
    // 【補足】`type === 'stdout'` の分岐内では TypeScript が patch を stdout 型に絞り込む（判別共用体）ため、
    // patch.content のような種類固有のプロパティに型エラーなくアクセスできる。
    if (type === 'stdout') {
      if (patch.content === '') continue;
    } else if (type === 'cursorMove') {
      if (patch.x === 0 && patch.y === 0) continue;
    } else if (type === 'clear') {
      if (patch.count === 0) continue;
    }

    // Try to merge with previous patch
    // 直前のパッチとの結合を試す。
    if (len > 0) {
      const lastIdx = len - 1;
      const last = result[lastIdx]!;
      const lastType = last.type;

      // Merge consecutive cursorMove
      // 連続する cursorMove を結合する。
      // 【補足】cursorMove は相対移動なので、(1,0) と (2,-1) は (3,-1) の 1 回にまとめられる。
      if (type === 'cursorMove' && lastType === 'cursorMove') {
        result[lastIdx] = {
          type: 'cursorMove',
          x: last.x + patch.x,
          y: last.y + patch.y,
        };
        continue;
      }

      // Collapse consecutive cursorTo (only the last one matters)
      // 連続する cursorTo をまとめる。
      // 最後の指定だけが意味を持つ。
      if (type === 'cursorTo' && lastType === 'cursorTo') {
        result[lastIdx] = patch;
        continue;
      }

      // Concat adjacent style patches. styleStr is a transition diff
      // (computed by diffAnsiCodes(from, to)), not a setter — dropping
      // the first is only sound if its undo-codes are a subset of the
      // second's, which is NOT guaranteed. e.g. [\e[49m, \e[2m]: dropping
      // the bg reset leaks it into the next \e[2J/\e[2K via BCE.
      // 隣り合うスタイルのパッチを連結する。
      // styleStr は diffAnsiCodes(from, to) で求めた状態間の差分なので、先の解除コードがすべて後にも含まれる場合しか先のパッチを落とせない。
      // たとえば背景色のリセットを落とすと、後続の画面や行の消去で BCE により古い背景色が残る。
      if (type === 'styleStr' && lastType === 'styleStr') {
        result[lastIdx] = { type: 'styleStr', str: last.str + patch.str };
        continue;
      }

      // Dedupe hyperlinks
      // 同じリンクの重複を取り除く。
      if (
        type === 'hyperlink' &&
        lastType === 'hyperlink' &&
        patch.uri === last.uri
      ) {
        continue;
      }

      // Cancel cursor hide/show pairs
      // カーソルを隠して表示し直す対を相殺する。
      if (
        (type === 'cursorShow' && lastType === 'cursorHide') ||
        (type === 'cursorHide' && lastType === 'cursorShow')
      ) {
        result.pop();
        len--;
        continue;
      }
    }

    result.push(patch);
    len++;
  }

  return result;
}

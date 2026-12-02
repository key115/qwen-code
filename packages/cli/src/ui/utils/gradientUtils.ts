/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テーマのグラデーション色の候補から「描画可能な」ものを選ぶ。
// 候補を先頭から順に調べ、2 色以上の空でない文字列配列である最初のものを返す（無ければ undefined）。
// テーマが不完全な設定でもフォールバック候補に切り替えられるよう、可変長引数で複数候補を受け取る。
// 呼び出し元: packages/cli/src/ui/components/Header.tsx、StatsDisplay.tsx、
// packages/cli/src/ui/opentui/theme-parity.ts。
// 【補足】`(colors): colors is string[] => ...` は型述語付きのコールバックで、find() の戻り値型を
// `string[] | undefined` に絞り込む（候補の undefined が除かれたことを型に伝える）。
export function getRenderableGradientColors(
  ...candidates: Array<string[] | undefined>
): string[] | undefined {
  return candidates.find(
    (colors): colors is string[] =>
      Array.isArray(colors) &&
      colors.length >= 2 &&
      colors.every(
        (color) => typeof color === 'string' && color.trim().length > 0,
      ),
  );
}

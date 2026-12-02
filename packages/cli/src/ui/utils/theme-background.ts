/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { themeManager } from '../themes/theme-manager.js';

// 【補足】このファイルの役割: ターミナル自身の背景が明るいか暗いか（themeManager が検出した種別）
// に応じて、代表となる背景色（純白/純黒）を返す。現在の利用元は
// packages/cli/src/ui/utils/software-cursor.ts（カーソル背景色のコントラスト計算）。

// Representative terminal background colours used only for luminance-based
// decisions (e.g. software cursor contrast). The TUI paints no background of
// its own, so anything sitting "on the input area" actually sits on the
// terminal's own background; the cursor must derive its contrast from that.
// Only the light/dark bucket matters, so pure black/white are the safest
// stand-ins.
//
// 日本語
// 輝度に基づく判定（例: ソフトウェアカーソルのコントラスト）にだけ使う、代表的なターミナル
// 背景色。TUI は独自の背景を塗らないので、「入力欄の上」にあるものは実際にはターミナル自身の
// 背景の上にある。カーソルのコントラストもそこから導く必要がある。明暗の区分だけが重要なので、
// 純粋な黒/白が最も安全な代用値。
const DARK_TERMINAL_BACKGROUND = '#000000';
const LIGHT_TERMINAL_BACKGROUND = '#ffffff';

/**
 * A brightness-representative stand-in for the terminal's own background,
 * derived from its detected dark/light type.
 *
 * The TUI never floods a background of its own, so derived decisions such as
 * software cursor contrast must be made against the terminal background the
 * content actually renders on — not against the active theme's background,
 * which is never painted.
 *
 * 日本語
 * 検出したダーク/ライトの種別から導いた、ターミナル自身の背景の明るさを代表する代用色。
 *
 * TUI は独自の背景を一面に塗ることがないので、ソフトウェアカーソルのコントラストなどの
 * 判定は、内容が実際に描画されるターミナル背景に対して行う必要がある。一度も塗られない
 * アクティブテーマの背景色に対して判定してはならない。
 */
export function getEffectiveTerminalBackground(): string {
  return themeManager.getTerminalBackgroundType() === 'light'
    ? LIGHT_TERMINAL_BACKGROUND
    : DARK_TERMINAL_BACKGROUND;
}

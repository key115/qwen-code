/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: <Box onClick> に渡されるマウスクリックイベントのクラス。
// 型としては components/Box.tsx・events/event-handlers.ts・types.d.ts から参照されるが、
// 現時点でこのフォーク内に `new ClickEvent(...)` で生成・配信している箇所は見当たらない
// （上流 Claude Code 系の Ink から移植された、マウス操作対応用の受け皿と思われる【推測】）。

import { Event } from './event.js';

/**
 * Mouse click event. Fired on left-button release without drag, only when
 * mouse tracking is enabled (i.e. inside <AlternateScreen>).
 *
 * Bubbles from the deepest hit node up through parentNode. Call
 * stopImmediatePropagation() to prevent ancestors' onClick from firing.
 */
// マウス追跡を有効にした AlternateScreen 内で、ドラッグを伴わずに左ボタンを離すと発火するクリックイベント。
// 最深の対象ノードから parentNode を伝って上へ伝播する。
// 祖先の onClick を発火させたくないときは stopImmediatePropagation() を呼ぶ。
export class ClickEvent extends Event {
  /** 0-indexed screen column of the click */
  // クリックされた画面の列番号。
  // 0 から数える。
  readonly col: number;
  /** 0-indexed screen row of the click */
  // クリックされた画面の行番号。
  // 0 から数える。
  readonly row: number;

  /**
   * True if the clicked cell has no visible content (unwritten in the
   * screen buffer — both packed words are 0). Handlers can check this to
   * ignore clicks on blank space to the right of text, so accidental
   * clicks on empty terminal space don't toggle state.
   */
  // クリックしたセルに表示内容がなければ true。
  // 画面バッファーで未書き込みのセルは格納された 2 語がともに 0。
  // この値を見れば、本文の右側の空白を誤ってクリックしても状態が切り替わらないようにできる。
  readonly cellIsBlank: boolean;

  constructor(col: number, row: number, cellIsBlank: boolean) {
    super();
    this.col = col;
    this.row = row;
    this.cellIsBlank = cellIsBlank;
  }
}

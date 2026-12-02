/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Prompt-click caret placement for the OpenTUI composer (PR1 slice 4).
 *
 * Re-exports the framework-neutral original (`utils/input-mouse.ts`) so
 * width/grapheme fixes land in one place for both renderers instead of
 * diverging between a fork and its source.
 *
 * 日本語
 * OpenTUI の入力欄（composer）でプロンプトをクリックしたときのキャレット（カーソル）位置決め
 * （PR1 スライス 4）。
 *
 * フレームワーク非依存のオリジナル（`utils/input-mouse.ts`）を再エクスポートするだけにしている。
 * こうすることで表示幅や書記素（grapheme）に関する修正が両レンダラー（Ink / OpenTUI）に一箇所で
 * 反映され、コピーと元ソースが別々に乖離していくのを防ぐ。
 */
// 【補足】このファイルの役割: 上記のとおり再エクスポート専用。Ink 側の利用元は
// ui/components/shared/TextInputMouseController.tsx。OpenTUI 側では現時点で mouse-caret.test.ts
// からのみ参照されている（本体からの import は見当たらない）。
// `type ClickableBufferState` は ESM の型のみの再エクスポート（実行時には消える）。

export {
  visualClickToOffset,
  type ClickableBufferState,
} from '../utils/input-mouse.js';

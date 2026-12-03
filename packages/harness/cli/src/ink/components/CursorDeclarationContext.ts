/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 「端末の実カーソルをどこに置くか」を子コンポーネントが宣言する
// ためのコンテキスト。入力欄（テキスト入力）などが、IME の変換候補ウィンドウや画面読み上げが
// 正しい位置に出るよう、描画後のカーソル位置をノード相対座標で宣言する【推測】。
// Provider は ink/components/App.tsx、宣言側のフックは ink/hooks/use-declared-cursor.ts、
// 宣言を受けて最終的なカーソル移動を行うのは ink/ink.tsx。

import { createContext } from 'react';
import type { DOMElement } from '../dom.js';

export type CursorDeclaration = {
  /** Display column (terminal cell width) within the declared node */
  // 宣言したノード内の表示列。
  // 端末のセル幅単位。
  readonly relativeX: number;
  /** Line number within the declared node */
  // 宣言されたノード内の行番号。
  readonly relativeY: number;
  /** The ink-box DOMElement whose yoga layout provides the absolute origin */
  // 絶対位置の原点を Yoga のレイアウトから得る ink-box の DOMElement。
  readonly node: DOMElement;
};

/**
 * Setter for the declared cursor position.
 *
 * The optional second argument makes `null` a conditional clear: the
 * declaration is only cleared if the currently-declared node matches
 * `clearIfNode`. This makes the hook safe for sibling components
 * (e.g. list items) that transfer focus among themselves — without the
 * node check, a newly-unfocused item's clear could clobber a
 * newly-focused sibling's set depending on layout-effect order.
 */
// 宣言済みのカーソル位置を設定する関数。
// 任意の第 2 引数で null による消去に条件を付け、現在のノードが clearIfNode と同じ場合だけ消す。
// 一覧項目など兄弟間でフォーカスを移したとき、レイアウトエフェクトの順序により、フォーカスを失った項目が新しい兄弟の宣言を消さないようにする。
export type CursorDeclarationSetter = (
  declaration: CursorDeclaration | null,
  clearIfNode?: DOMElement | null,
) => void;

// 【補足】既定値は何もしない関数。Provider の外では宣言しても無視される。
const CursorDeclarationContext = createContext<CursorDeclarationSetter>(
  () => {},
);

export default CursorDeclarationContext;

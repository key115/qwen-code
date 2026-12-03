/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: ある Ink 要素が「端末に今見えている範囲（viewport）」に入っているかを判定するフック。
// 画面外（スクロールで流れた部分）の要素は再描画しても見えないため、描画を止めて負荷やちらつきを減らすのに使う。
// 主な利用側: ui/components/OffscreenFreeze.tsx、ui/components/messages/ToolShared.tsx（index.ts から再エクスポート）。

import { useCallback, useContext, useLayoutEffect, useRef } from 'react';
import {
  TerminalSizeContext,
  type TerminalSize,
} from '../components/TerminalSizeContext.js';
import type { DOMElement } from '../dom.js';

export type TerminalViewportEntry = {
  isVisible: boolean;
};

// 【補足】ラベル付きタプル型。戻り値は配列 [ref, entry, readVisibility, measureNow] で、
// 分割代入 `const [ref, entry] = useTerminalViewport()` で受け取る（React の useState と同じ流儀）。
// - ref: 対象の Box に付ける ref コールバック
// - entry: 直近の可視状態（ref に保存された同一オブジェクト）
// - readVisibility: 今計算し直して結果をキャッシュし、可視かを返す
// - measureNow: キャッシュせずに計算だけする（計測不能なら null）
export type TerminalViewportResult = [
  ref: (element: DOMElement | null) => void,
  entry: TerminalViewportEntry,
  readVisibility: () => boolean,
  measureNow: () => boolean | null,
];

// 【補足】要素が端末の表示範囲に重なるかを Yoga のレイアウト結果から計算する純粋関数。手順:
//   1. 親をたどって各ノードの top を足し合わせ、ツリー全体の先頭からの絶対位置 absoluteTop を求める
//      （スクロールコンテナの scrollTop は差し引く）。最後に到達した Yoga ノードを root とする。
//   2. 内容全体の高さ screenHeight が端末行数 rows を超える場合、端末に見えているのは末尾の rows 行なので、
//      表示範囲の上端 viewportTop = screenHeight - rows（＋ 1 行の補正）とする。
//   3. 高さ 0 の要素は上端が範囲内か、それ以外は上下の範囲が重なるかで判定する。
// 要素や端末サイズが未確定なら null を返す（呼び出し側は直前の値を使う）。
// 【推測】cursorRestoreScroll の 1 行補正は、メイン画面で内容があふれたとき最終行の後のカーソル位置により
// 1 行余分にスクロールされることへの対策と思われる。
export function computeTerminalViewportVisibility(
  element: DOMElement | null,
  terminalSize: TerminalSize | null,
): boolean | null {
  if (!element?.yogaNode || !terminalSize) {
    return null;
  }

  const height = element.yogaNode.getComputedHeight();
  const rows = terminalSize.rows;
  let absoluteTop = element.yogaNode.getComputedTop();
  let parent = element.parentNode;
  let root = element.yogaNode;

  while (parent) {
    if (parent.yogaNode) {
      absoluteTop += parent.yogaNode.getComputedTop();
      root = parent.yogaNode;
    }
    if (parent.scrollTop) {
      absoluteTop -= parent.scrollTop;
    }
    parent = parent.parentNode;
  }

  const screenHeight = root.getComputedHeight();
  const cursorRestoreScroll = screenHeight > rows ? 1 : 0;
  const viewportTop = Math.max(0, screenHeight - rows) + cursorRestoreScroll;
  const viewportBottom = viewportTop + rows;

  if (height === 0) {
    return absoluteTop >= viewportTop && absoluteTop < viewportBottom;
  }

  const bottom = absoluteTop + height;
  return bottom > viewportTop && absoluteTop < viewportBottom;
}

/**
 * Reads whether an Ink element intersects the terminal's active viewport.
 * Visibility is stored in refs so Yoga layout effects never trigger another
 * React render. Callers naturally observe changes on their next render.
 */
// Ink の要素が端末の表示領域に重なるかを読む。
// Yoga のレイアウトエフェクトが再描画を起こさないよう可視状態は参照に保存し、利用側が次に描画するときに変化を確認する。
export function useTerminalViewport(): TerminalViewportResult {
  const terminalSize = useContext(TerminalSizeContext);
  const elementRef = useRef<DOMElement | null>(null);
  const entryRef = useRef<TerminalViewportEntry>({ isVisible: true });

  const setElement = useCallback((element: DOMElement | null) => {
    elementRef.current = element;
  }, []);

  // 【補足】可視状態を計算し、変化があれば entryRef を新しいオブジェクトに差し替える。
  // state ではなく ref に保存するため、ここで値が変わっても React の再描画は起きない。
  const computeAndCache = (): boolean => {
    const visible = computeTerminalViewportVisibility(
      elementRef.current,
      terminalSize,
    );
    if (visible === null) {
      return entryRef.current.isVisible;
    }
    if (visible !== entryRef.current.isVisible) {
      entryRef.current = { isVisible: visible };
    }
    return visible;
  };

  const computeRef = useRef(computeAndCache);
  computeRef.current = computeAndCache;
  const readVisibility = useCallback(() => computeRef.current(), []);

  const terminalSizeRef = useRef(terminalSize);
  terminalSizeRef.current = terminalSize;
  const measureNow = useCallback(
    () =>
      computeTerminalViewportVisibility(
        elementRef.current,
        terminalSizeRef.current,
      ),
    [],
  );

  useLayoutEffect(() => {
    computeAndCache();
  });

  return [setElement, entryRef.current, readVisibility, measureNow];
}

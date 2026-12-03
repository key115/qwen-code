/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: <Text> の入れ子（ink-text / ink-virtual-text / ink-link とテキストノード）を平らにまとめる。
// - squashTextNodesToSegments(): スタイルとリンク先付きの区間配列にする。render-node-to-output.ts が描画時に使う。
// - squashTextNodes()（default エクスポート）: スタイルなしの文字列にする。dom.ts の measureTextNode() が
//   Yoga のテキスト計測に使う。
// 例: <Text color="red">a<Text bold>b</Text></Text> → [{text:'a', styles:{color:red}}, {text:'b', styles:{color:red, bold}}]

import type { DOMElement } from './dom.js';
import type { TextStyles } from './styles.js';

/**
 * A segment of text with its associated styles.
 * Used for structured rendering without ANSI string transforms.
 */
// テキストとそのスタイルを一緒に持つ区間。
// ANSI 文字列の変換を介さず、構造化した描画に使う。
export type StyledSegment = {
  text: string;
  styles: TextStyles;
  hyperlink?: string;
};

/**
 * Squash text nodes into styled segments, propagating styles down through the tree.
 * This allows structured styling without relying on ANSI string transforms.
 */
// ツリーを下りながらスタイルを伝えてテキストノードを書式付き区間にまとめる。
// ANSI 文字列の変換に頼らず書式を扱える。
export function squashTextNodesToSegments(
  node: DOMElement,
  inheritedStyles: TextStyles = {},
  inheritedHyperlink?: string,
  out: StyledSegment[] = [],
): StyledSegment[] {
  // 【補足】スプレッド構文で親のスタイルに自分のスタイルを上書き合成する（同じキーは後勝ち）。
  // out は結果を溜める配列で、再帰呼び出しでも同じ配列に push していく（余計な配列結合を避ける）。
  const mergedStyles = node.textStyles
    ? { ...inheritedStyles, ...node.textStyles }
    : inheritedStyles;

  for (const childNode of node.childNodes) {
    if (childNode === undefined) {
      continue;
    }

    if (childNode.nodeName === '#text') {
      if (childNode.nodeValue.length > 0) {
        out.push({
          text: childNode.nodeValue,
          styles: mergedStyles,
          hyperlink: inheritedHyperlink,
        });
      }
    } else if (
      childNode.nodeName === 'ink-text' ||
      childNode.nodeName === 'ink-virtual-text'
    ) {
      squashTextNodesToSegments(
        childNode,
        mergedStyles,
        inheritedHyperlink,
        out,
      );
    } else if (childNode.nodeName === 'ink-link') {
      // 【補足】リンク（OSC 8 ハイパーリンク）の URL は子孫のテキストへ受け継がれる。内側のリンクが優先。
      const href = childNode.attributes['href'] as string | undefined;
      squashTextNodesToSegments(
        childNode,
        mergedStyles,
        href || inheritedHyperlink,
        out,
      );
    }
  }

  return out;
}

/**
 * Squash text nodes into a plain string (without styles).
 * Used for text measurement in layout calculations.
 */
// テキストノードをスタイルのない一つの文字列にまとめる。
// レイアウト計算時の幅や高さの計測に使う。
function squashTextNodes(node: DOMElement): string {
  let text = '';

  for (const childNode of node.childNodes) {
    if (childNode === undefined) {
      continue;
    }

    if (childNode.nodeName === '#text') {
      text += childNode.nodeValue;
    } else if (
      childNode.nodeName === 'ink-text' ||
      childNode.nodeName === 'ink-virtual-text'
    ) {
      text += squashTextNodes(childNode);
    } else if (childNode.nodeName === 'ink-link') {
      text += squashTextNodes(childNode);
    }
  }

  return text;
}

export default squashTextNodes;

/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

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

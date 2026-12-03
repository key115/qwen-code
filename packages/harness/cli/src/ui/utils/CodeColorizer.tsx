/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コード文字列を構文ハイライト（syntax highlighting）して Ink の Text 要素に変換する。
// 処理の流れ:
//   1. lowlight（highlight.js を使う構文解析ライブラリ）で 1 行ずつ解析し、HAST（HTML 抽象構文木）を得る。
//   2. renderHastNode() で木をたどり、要素のクラス名（hljs-keyword など）から現在のテーマの色を決める。
//   3. テキストノードを色付きの <Text> にし、URL 部分は <Link>（端末のハイパーリンク）で包む。
//   4. 行番号や高さ制限（MaxSizedBox）を付けて返す。
// 主な呼び出し元: CodeBlock.tsx（RenderCodeBlock）、ThemeDialog.tsx（テーマのプレビュー）、
// messages/confirmation-bodies.tsx（ツール実行確認画面のコード表示）など。
import React from 'react';
import { Text, Box } from 'ink';
import { common, createLowlight } from 'lowlight';
import type {
  Root,
  Element,
  Text as HastText,
  ElementContent,
  RootContent,
} from 'hast';
import stripAnsi from 'strip-ansi';
import { themeManager } from '../themes/theme-manager.js';
import type { Theme } from '../themes/theme.js';
import {
  MaxSizedBox,
  MINIMUM_MAX_HEIGHT,
} from '../components/shared/MaxSizedBox.js';
import { runLogger } from '@qwen-code/core';
import type { LoadedSettings } from '../../config/settings.js';
import { Link } from '../components/shared/Link.js';
import { findCodeBlockLinks, type CodeBlockLink } from './codeBlockLinks.js';

// 【補足】1 行の中のリンク位置（links）と、これまでに描画した文字数（offset）を保持する状態。
// ハイライト済みの行は複数のテキストノードに分かれるため、各ノードが行内のどこに当たるかを offset で追跡する。
interface LinkState {
  links: CodeBlockLink[];
  offset: number;
}

// 【補足】テキスト 1 片を描画し、その範囲に重なる URL をリンクとして切り出す。
// state を省略すればリンク処理なしで単に色付き Text を返す。
// 手順: このテキストが行内で占める範囲 [start, end) を求め、各リンクとの重なり部分だけを <Link> にし、
// 前後の残りは通常の <Text> にする。state.offset を進めるので、同じ state を次のテキスト片にも使い回す。
function renderLinkedText(
  text: string,
  color: string | undefined,
  state?: LinkState,
): React.ReactNode {
  if (!state) return <Text color={color}>{text}</Text>;

  const start = state.offset;
  const end = start + text.length;
  state.offset = end;
  const parts: React.ReactNode[] = [];
  let offset = start;
  for (const link of state.links) {
    if (link.end <= start) continue;
    if (link.start >= end) break;
    const linkStart = Math.max(start, link.start);
    const linkEnd = Math.min(end, link.end);
    if (offset < linkStart) {
      parts.push(
        <Text key={offset} color={color}>
          {text.slice(offset - start, linkStart - start)}
        </Text>,
      );
    }
    parts.push(
      <Link key={linkStart} href={link.href}>
        <Text color={color}>
          {text.slice(linkStart - start, linkEnd - start)}
        </Text>
      </Link>,
    );
    offset = linkEnd;
  }
  if (offset < end) {
    parts.push(
      <Text key={offset} color={color}>
        {text.slice(offset - start)}
      </Text>,
    );
  }
  return parts;
}

// 【補足】構文ハイライトをしない 1 行の描画（色無効時やハイライト失敗時のフォールバック）。
// linkUrls が false なら文字列をそのまま返す。
function renderPlainLine(line: string, linkUrls: boolean): React.ReactNode {
  return linkUrls
    ? renderLinkedText(line, undefined, {
        links: findCodeBlockLinks(line),
        offset: 0,
      })
    : line;
}

// Configure theming and parsing utilities.
// テーマと解析用の補助処理を設定する。
const lowlight = createLowlight(common);

// 【補足】lowlight が返す HAST ノードを再帰的に React 要素へ変換する。
// ノードの種類（node.type）で分岐する。TypeScript では type の値で絞り込むと、
// 各分岐の中で node が対応する型として扱われる（判別可能なユニオン型、discriminated union）。
// inheritedColor は親から受け継いだ色で、子孫のテキストノードに伝わっていく。
function renderHastNode(
  node: Root | Element | HastText | RootContent,
  theme: Theme,
  inheritedColor: string | undefined,
  linkState?: LinkState,
): React.ReactNode {
  if (node.type === 'text') {
    // Use the color passed down from parent element, or the theme's default.
    // 親要素から受け継いだ色、またはテーマの既定色を使う。
    const color = inheritedColor ?? theme.defaultColor;
    return renderLinkedText(node.value, color, linkState);
  }

  // Handle Element Nodes: Determine color and pass it down, don't wrap
  // 要素ノードでは色を決めて子に渡すだけで、別の要素で囲まない。
  if (node.type === 'element') {
    const nodeClasses: string[] =
      (node.properties?.['className'] as string[]) || [];
    let elementColor: string | undefined = undefined;

    // Find color defined specifically for this element's class
    // この要素のクラスに対して明示された色を探す。
    for (let i = nodeClasses.length - 1; i >= 0; i--) {
      const color = theme.getInkColor(nodeClasses[i]);
      if (color !== undefined) {
        elementColor = color;
        break;
      }
    }

    // Determine the color to pass down: Use this element's specific color
    // if found; otherwise, continue passing down the already inherited color.
    // 子に渡す色を決める。
    // この要素固有の色が見つかればそれを使い、なければ引き継いでいる色をそのまま渡す。
    const colorToPassDown = elementColor ?? inheritedColor;

    // Recursively render children, passing the determined color down
    // Ensure child type matches expected HAST structure (ElementContent is common)
    // 決めた色を渡しながら子を再帰的に描画する。
    // 子の型が想定する HAST の構造（通常は ElementContent）と一致するようにする。
    const children = node.children?.map(
      (child: ElementContent, index: number) => (
        <React.Fragment key={index}>
          {renderHastNode(child, theme, colorToPassDown, linkState)}
        </React.Fragment>
      ),
    );

    // Element nodes now only group children; color is applied by Text nodes.
    // Use a React Fragment to avoid adding unnecessary elements.
    // 要素ノードは子をまとめるだけで、色はテキストノードが適用する。
    // 不要な要素を増やさないよう React Fragment を使う。
    return <React.Fragment>{children}</React.Fragment>;
  }

  // Handle Root Node: Start recursion with initially inherited color
  // ルートノードでは、最初に受け継いだ色を使って再帰を始める。
  if (node.type === 'root') {
    // Check if children array is empty - this happens when lowlight can't detect language – fall back to plain text
    // 子配列が空かを調べる。
    // lowlight が言語を判定できないとこの状態になるので、プレーンテキストに切り替える。
    if (!node.children || node.children.length === 0) {
      return null;
    }

    // Pass down the initial inheritedColor (likely undefined from the top call)
    // Ensure child type matches expected HAST structure (RootContent is common)
    // 最初に受け継いだ色（最上位の呼び出しでは通常 undefined）を下に渡す。
    // 子の型は想定する HAST の構造（通常は RootContent）に合わせる。
    return node.children?.map((child: RootContent, index: number) => (
      <React.Fragment key={index}>
        {renderHastNode(child, theme, inheritedColor, linkState)}
      </React.Fragment>
    ));
  }

  // Handle unknown or unsupported node types
  // 未知または未対応のノード型を扱う。
  return null;
}

// 【補足】1 行をハイライトして描画する。ANSI エスケープ（端末の色コード）が混ざっていると解析が乱れるので
// 先に stripAnsi で除去する。言語名が無いか lowlight に未登録なら highlightAuto で言語を推測する。
// 解析で例外が出ても画面全体を壊さないよう、プレーンテキスト表示に切り替える。
function highlightAndRenderLine(
  line: string,
  language: string | null,
  theme: Theme,
  linkUrls: boolean,
): React.ReactNode {
  const strippedLine = stripAnsi(line);
  try {
    const getHighlightedLine = () =>
      !language || !lowlight.registered(language)
        ? lowlight.highlightAuto(strippedLine)
        : lowlight.highlight(language, strippedLine);

    const renderedNode = renderHastNode(
      getHighlightedLine(),
      theme,
      undefined,
      linkUrls
        ? { links: findCodeBlockLinks(strippedLine), offset: 0 }
        : undefined,
    );

    return renderedNode !== null
      ? renderedNode
      : renderPlainLine(strippedLine, linkUrls);
  } catch {
    return renderPlainLine(strippedLine, linkUrls);
  }
}

// 【補足】colorizeCode() の引数。主な項目:
// - availableHeight: 表示できる行数の上限。超えた分は先頭側を隠す（末尾を優先して見せる）。
// - maxWidth: 描画幅。theme を省略すると themeManager の現在テーマを使う。
// - hideLineNumbers: true なら設定 ui.showLineNumbers に関係なく行番号を出さない。
// - returnLines: true なら外枠を付けず行ごとの要素配列を返す（呼び出し側で並べ方を決める場合）。
// - linkUrls: true ならコード中の URL をクリック可能なリンクにする。
export interface ColorizeCodeOptions {
  code: string;
  language?: string | null;
  availableHeight?: number;
  maxWidth: number;
  theme?: Theme | null;
  settings: LoadedSettings;
  hideLineNumbers?: boolean;
  disableColor?: boolean;
  returnLines?: boolean;
  paddingX?: number;
  linkUrls?: boolean;
}

/**
 * Renders syntax-highlighted code for Ink applications using a selected theme.
 *
 * @param options The options for colorizing the code.
 * @returns A React.ReactNode containing Ink <Text> elements for the highlighted code.
 */
// 選択したテーマで構文を強調したコードを Ink アプリに描画する。
// options に配色の設定を受け取り、強調したコードを Ink の Text 要素で表す React.ReactNode を返す。
// 【補足】同名関数の宣言が 3 つ並ぶのは TypeScript のオーバーロード（overload）。
// 上の 2 つは型だけの宣言で、returnLines: true なら配列、それ以外なら単一ノードを返すと型で区別する。
// 最後の 1 つが実装本体（Java のように本体を複数書くのではなく、本体は 1 つだけ）。
export function colorizeCode(
  options: ColorizeCodeOptions & { returnLines: true },
): React.ReactNode[];
export function colorizeCode(
  options: ColorizeCodeOptions & { returnLines?: false },
): React.ReactNode;
export function colorizeCode({
  code,
  language = null,
  availableHeight,
  maxWidth,
  theme = null,
  settings,
  hideLineNumbers = false,
  disableColor = false,
  returnLines = false,
  paddingX = 0,
  linkUrls = false,
}: ColorizeCodeOptions): React.ReactNode | React.ReactNode[] {
  // 【補足】末尾の改行を 1 つ落とす。残すと split で最後に空行が 1 行増えてしまうため。
  const codeToHighlight = code.replace(/\n$/, '');
  const activeTheme = theme || themeManager.getActiveTheme();
  const showLineNumbers = hideLineNumbers
    ? false
    : settings.merged.ui.showLineNumbers;

  // We force MaxSizedBox if availableHeight is provided, even if alternate buffer is enabled,
  // because this might be rendered in a constrained UI box (like tool confirmation).
  // ツールの確認画面など高さ制限のあるボックス内に描画する場合があるため、availableHeight の指定があれば、代替バッファー使用時でも MaxSizedBox を使う。
  const useMaxSizedBox =
    (!settings.merged.ui.useAlternateBuffer || availableHeight !== undefined) &&
    !returnLines;

  // 【補足】hiddenLinesCount は高さ制限で隠した先頭行の数。行番号を本来の番号で表示するためと、
  // MaxSizedBox に「… n 行省略」と表示させるために使う。
  let hiddenLinesCount = 0;
  let finalLines = codeToHighlight.split(/\r?\n/);

  try {
    // Optimization to avoid highlighting lines that cannot possibly be displayed.
    // 表示される可能性のない行の構文強調を省くための最適化。
    if (availableHeight !== undefined && useMaxSizedBox) {
      availableHeight = Math.max(availableHeight, MINIMUM_MAX_HEIGHT);
      if (finalLines.length > availableHeight) {
        const sliceIndex = finalLines.length - availableHeight;
        hiddenLinesCount = sliceIndex;
        finalLines = finalLines.slice(sliceIndex);
      }
    }

    const padWidth = String(finalLines.length + hiddenLinesCount).length;

    const renderedLines = finalLines.map((line, index) => {
      const contentToRender = disableColor
        ? renderPlainLine(line, linkUrls)
        : highlightAndRenderLine(line, language, activeTheme, linkUrls);

      return (
        <Box key={index} minHeight={1}>
          {showLineNumbers && (
            <Box
              minWidth={padWidth + 1}
              flexShrink={0}
              paddingRight={1}
              alignItems="flex-start"
              justifyContent="flex-end"
            >
              <Text color={disableColor ? undefined : activeTheme.colors.Gray}>
                {`${index + 1 + hiddenLinesCount}`}
              </Text>
            </Box>
          )}
          <Text
            color={disableColor ? undefined : activeTheme.defaultColor}
            wrap="wrap"
          >
            {contentToRender}
          </Text>
        </Box>
      );
    });

    // 【補足】ここから下は戻り値の形の選択: 行配列のまま返す / 高さ制限付きの MaxSizedBox で包む / 単純な縦並びの Box で包む。
    if (returnLines) {
      return renderedLines;
    }

    if (useMaxSizedBox) {
      return (
        <MaxSizedBox
          paddingX={paddingX}
          maxHeight={availableHeight}
          maxWidth={maxWidth}
          additionalHiddenLinesCount={hiddenLinesCount}
          overflowDirection="top"
        >
          {renderedLines}
        </MaxSizedBox>
      );
    }

    return (
      <Box flexDirection="column" width={maxWidth}>
        {renderedLines}
      </Box>
    );
  } catch (error) {
    runLogger.warn(
      `[colorizeCode] Error highlighting code for language "${language}":`,
      error,
    );
    // Fall back to plain text with default color on error
    // エラー時は既定色のプレーンテキストに切り替える。
    const padWidth = String(finalLines.length + hiddenLinesCount).length;
    const fallbackLines = finalLines.map((line, index) => (
      <Box key={index} minHeight={1}>
        {showLineNumbers && (
          <Box
            minWidth={padWidth + 1}
            flexShrink={0}
            paddingRight={1}
            alignItems="flex-start"
            justifyContent="flex-end"
          >
            <Text color={disableColor ? undefined : activeTheme.defaultColor}>
              {`${index + 1 + hiddenLinesCount}`}
            </Text>
          </Box>
        )}
        <Text color={disableColor ? undefined : activeTheme.colors.Gray}>
          {renderPlainLine(stripAnsi(line), linkUrls)}
        </Text>
      </Box>
    ));

    if (returnLines) {
      return fallbackLines;
    }

    if (useMaxSizedBox) {
      return (
        <MaxSizedBox
          paddingX={paddingX}
          maxHeight={availableHeight}
          maxWidth={maxWidth}
          additionalHiddenLinesCount={hiddenLinesCount}
          overflowDirection="top"
        >
          {fallbackLines}
        </MaxSizedBox>
      );
    }

    return (
      <Box flexDirection="column" width={maxWidth}>
        {fallbackLines}
      </Box>
    );
  }
}

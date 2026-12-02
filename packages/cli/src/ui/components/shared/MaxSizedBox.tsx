/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 子要素を最大幅・最大高さに収め、はみ出した行を
// 「... first N lines hidden ...」のように省略表示するコンテナ MaxSizedBox を提供する。
// Ink の自動レイアウトに任せず、子の <Box>/<Text> ツリーを自前で走査して「行 × スタイル付き断片」に
// 展開し、単語単位の折り返しと行数の切り詰めを自分で計算するのが特徴。
// 主な利用元: messages/ToolMessage.tsx（ツール出力）、messages/DiffRenderer.tsx、
// AnsiOutput.tsx、messages/ToolConfirmationMessage.tsx など。
// 省略が発生すると OverflowContext に登録し、「ctrl+s でもっと表示」のヒント表示に使われる。
import React, { Fragment, useEffect, useId } from 'react';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import { theme } from '../../semantic-colors.js';
import { toCodePoints } from '../../utils/textUtils.js';
import { useOverflowActions } from '../../contexts/OverflowContext.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';

// 【補足】デバッグ時だけ子要素の構造違反をログに出すためのモジュールレベルのフラグ。
// setMaxSizedBoxDebugging() で切り替える。
let enableDebugLog = false;
const debugLogger = createDebugLogger('MAX_SIZED_BOX');

/**
 * Minimum height for the MaxSizedBox component.
 * This ensures there is room for at least one line of content as well as the
 * message that content was truncated.
 *
 * 日本語
 * MaxSizedBox の最小の高さ。省略されたことを示すメッセージに加え、少なくとも本文 1 行を表示できるようにする。
 */
export const MINIMUM_MAX_HEIGHT = 2;

export function setMaxSizedBoxDebugging(value: boolean) {
  enableDebugLog = value;
}

// 【補足】構造違反の要素をデバッグログに報告する。開発ビルドの React 要素が持つ
// _source（ファイル名・行番号）が取れれば、それも添えて違反箇所を特定しやすくする。
function debugReportError(message: string, element: React.ReactNode) {
  if (!enableDebugLog) return;

  if (!React.isValidElement(element)) {
    debugLogger.error(
      message,
      `Invalid element: '${String(element)}' typeof=${typeof element}`,
    );
    return;
  }

  let sourceMessage = '<Unknown file>';
  try {
    const elementWithSource = element as {
      _source?: { fileName?: string; lineNumber?: number };
    };
    const fileName = elementWithSource._source?.fileName;
    const lineNumber = elementWithSource._source?.lineNumber;
    sourceMessage = fileName ? `${fileName}:${lineNumber}` : '<Unknown file>';
  } catch (error) {
    debugLogger.error('Error while trying to get file name:', error);
  }

  debugLogger.error(
    message,
    `${String(element.type)}. Source: ${sourceMessage}`,
  );
}
// 【補足】主なプロパティ:
//   - maxWidth: 折り返し計算に使う幅（maxHeight 指定時は必須。未指定だと例外）
//   - maxHeight: 表示する最大行数（省略表示メッセージの 1 行を含む）
//   - overflowDirection: 'top' なら先頭側を、'bottom' なら末尾側を隠す
//   - additionalHiddenLinesCount: 呼び出し元ですでに捨てた行数（隠れた行数の表示に加算）
//   - sourceBoundaries: 元テキストの改行が「本物の改行（hard）」か「折り返し（soft）」かの情報。
//     テキスト選択コピー時に行をどう連結するか（joiner）に使われる（ToolMessage.tsx が渡す）
interface MaxSizedBoxProps {
  children?: React.ReactNode;
  maxWidth?: number;
  maxHeight: number | undefined;
  overflowDirection?: 'top' | 'bottom';
  additionalHiddenLinesCount?: number;
  sourceBoundaries?: ReadonlyArray<{
    kind: 'soft' | 'hard';
    joiner: string;
  }>;
  /**
   * Whether hidden lines in this box count toward the global overflow state
   * that drives the `Press ctrl-s to show more lines` hint. Set to `false`
   * for truncation that ctrl+s does not lift (e.g. the `ui.shellOutputMaxLines`
   * cap): the `... N lines hidden ...` marker still renders, but the box no
   * longer advertises lines that ctrl+s cannot reveal (#10640).
   *
   * 日本語
   * このボックスで隠れた行を、`Press ctrl-s to show more lines` のヒントを出すための
   * グローバルなオーバーフロー状態に数えるかどうか。ctrl+s では解除されない切り詰め
   * （例: `ui.shellOutputMaxLines` による上限）には `false` を設定する。その場合も
   * `... N lines hidden ...` の目印は描画されるが、ctrl+s で表示できない行があるとは
   * 宣伝しなくなる（#10640）。
   */
  registerOverflow?: boolean;
}

/**
 * A React component that constrains the size of its children and provides
 * content-aware truncation when the content exceeds the specified `maxHeight`.
 *
 * `MaxSizedBox` requires a specific structure for its children to correctly
 * measure and render the content:
 *
 * 1.  **Direct children must be `<Box>` elements.** Each `<Box>` represents a
 *     single row of content.
 * 2.  **Row `<Box>` elements must contain only `<Text>` elements.** These
 *     `<Text>` elements can be nested and there are no restrictions to Text
 *     element styling other than that non-wrapping text elements must be
 *     before wrapping text elements.
 *
 * **Constraints:**
 * - **Box Properties:** Custom properties on the child `<Box>` elements are
 *   ignored. In debug mode, runtime checks will report errors for any
 *   unsupported properties.
 * - **Text Wrapping:** Within a single row, `<Text>` elements with no wrapping
 *   (e.g., headers, labels) must appear before any `<Text>` elements that wrap.
 * - **Element Types:** Runtime checks will warn if unsupported element types
 *   are used as children.
 *
 * @example
 * <MaxSizedBox maxWidth={80} maxHeight={10}>
 *   <Box>
 *     <Text>This is the first line.</Text>
 *   </Box>
 *   <Box>
 *     <Text color="cyan" wrap="truncate">Non-wrapping Header: </Text>
 *     <Text>This is the rest of the line which will wrap if it's too long.</Text>
 *   </Box>
 *   <Box>
 *     <Text>
 *       Line 3 with <Text color="yellow">nested styled text</Text> inside of it.
 *     </Text>
 *   </Box>
 * </MaxSizedBox>
 *
 * 日本語
 * 子要素のサイズを制限し、内容が指定の `maxHeight` を超えたときに内容を考慮した切り詰めを行う
 * React コンポーネント。
 *
 * `MaxSizedBox` が内容を正しく計測・描画するには、子要素が特定の構造である必要がある:
 *
 * 1.  **直接の子は `<Box>` 要素でなければならない。** 各 `<Box>` が内容の 1 行を表す。
 * 2.  **行の `<Box>` 要素は `<Text>` 要素だけを含むこと。** `<Text>` は入れ子にでき、
 *     スタイルにも制限は無い。ただし、折り返さないテキスト要素は折り返すテキスト要素より
 *     前に置かなければならない。
 *
 * **制約:**
 * - **Box のプロパティ:** 子の `<Box>` 要素に付けた独自プロパティは無視される。
 *   デバッグモードでは、未対応のプロパティがあると実行時チェックがエラーを報告する。
 * - **テキストの折り返し:** 1 行の中では、折り返さない `<Text>`（例: 見出し、ラベル）は
 *   折り返す `<Text>` より前に現れなければならない。
 * - **要素の種類:** 未対応の種類の要素が子として使われると、実行時チェックが警告する。
 *
 * （@example は上の英語のとおり。2 行目は「折り返さない見出し」＋「長ければ折り返す本文」の例。）
 *
 * 【補足】処理の流れ:
 *   1. React.Children で子を走査し、各行 Box を layoutInkElementAsStyledText で
 *      「表示行ごとの StyledText[]」に展開（折り返し済み）して laidOutStyledText に貯める
 *   2. 行数が targetMaxHeight を超えるなら、省略メッセージ用に 1 行空けて表示行数を決める
 *   3. overflowDirection に応じて先頭か末尾を切り落とし、各行を <Box><Text> で再構築して描画
 *   4. 隠れた行があれば useEffect で OverflowContext に自分の id を登録（アンマウント時に解除）
 */
export const MaxSizedBox: React.FC<MaxSizedBoxProps> = ({
  children,
  maxWidth,
  maxHeight,
  overflowDirection = 'top',
  additionalHiddenLinesCount = 0,
  sourceBoundaries,
  registerOverflow = true,
}) => {
  // 【補足】useId は React が発行するコンポーネント固有の安定した ID。オーバーフロー登録の
  // キーと、行のテキスト選択用 flowKey の接頭辞に使う。
  const id = useId();
  const { addOverflowingId, removeOverflowingId } = useOverflowActions() || {};

  const laidOutStyledText: StyledText[][] = [];
  const lineMetadata = new Map<StyledText[], LineMetadata>();
  let rowIndex = 0;
  let sourceBoundaryIndex = 0;
  // 【補足】maxHeight 未指定なら事実上無制限。指定時も最小 2 行（MINIMUM_MAX_HEIGHT）は確保する。
  const targetMaxHeight = Math.max(
    Math.round(maxHeight ?? Number.MAX_SAFE_INTEGER),
    MINIMUM_MAX_HEIGHT,
  );

  if (maxWidth === undefined) {
    throw new Error('maxWidth must be defined when maxHeight is set.');
  }
  // 【補足】直接の子を 1 つずつ見る。Fragment（<>...</>）は中身を再帰的に展開し、
  // Box なら 1 行として折り返しレイアウトする。それ以外は（デバッグ時のみ）違反として報告して無視。
  // `maxWidth!` の `!` は非 null アサーション（直前のチェックで undefined でないことが保証済み）。
  function visitRows(element: React.ReactNode) {
    if (!React.isValidElement<{ children?: React.ReactNode }>(element)) {
      return;
    }

    if (element.type === Fragment) {
      React.Children.forEach(element.props.children, visitRows);
      return;
    }

    if (element.type === Box) {
      layoutInkElementAsStyledText(
        element,
        maxWidth!,
        laidOutStyledText,
        lineMetadata,
        `${id}:${rowIndex++}`,
        () => sourceBoundaries?.[sourceBoundaryIndex++],
      );
      return;
    }

    debugReportError('MaxSizedBox children must be <Box> elements', element);
  }

  React.Children.forEach(children, visitRows);

  // 【補足】はみ出す場合は最後の 1 行を「... N lines hidden ...」の表示に使うため、
  // 本文に使える行数は targetMaxHeight - 1 になる。
  const contentWillOverflow =
    (targetMaxHeight !== undefined &&
      laidOutStyledText.length > targetMaxHeight) ||
    additionalHiddenLinesCount > 0;
  const visibleContentHeight =
    contentWillOverflow && targetMaxHeight !== undefined
      ? targetMaxHeight - 1
      : targetMaxHeight;

  const hiddenLinesCount =
    visibleContentHeight !== undefined
      ? Math.max(0, laidOutStyledText.length - visibleContentHeight)
      : 0;
  const totalHiddenLines = hiddenLinesCount + additionalHiddenLinesCount;

  // 【補足】隠れた行があれば OverflowContext に登録し、無くなれば解除する。
  // 返り値のクリーンアップでアンマウント時にも必ず解除する（登録の取り残し防止）。
  useEffect(() => {
    if (registerOverflow && totalHiddenLines > 0) {
      addOverflowingId?.(id);
    } else {
      removeOverflowingId?.(id);
    }

    return () => {
      removeOverflowingId?.(id);
    };
  }, [
    id,
    registerOverflow,
    totalHiddenLines,
    addOverflowingId,
    removeOverflowingId,
  ]);

  const visibleStyledText =
    hiddenLinesCount > 0
      ? overflowDirection === 'top'
        ? laidOutStyledText.slice(hiddenLinesCount, laidOutStyledText.length)
        : laidOutStyledText.slice(0, visibleContentHeight)
      : laidOutStyledText;

  // Pin each rendered row to its natural height. Ink's default flexShrink is
  // 1, so when an ancestor clamps this column's height (e.g. the pending-
  // region maxHeight backstop) Yoga compresses the rows and stacks several at
  // the same Y, leaving only every Nth line visible (#6809). flexShrink={0}
  // keeps rows full-height and sequential under a clamped ancestor.
  //
  // 日本語
  // 描画する各行をその本来の高さに固定する。Ink の flexShrink の既定値は 1 なので、
  // 祖先がこの列の高さを制限すると（例: 保留領域の maxHeight による安全策）、Yoga（Ink が使う
  // レイアウトエンジン）が行を圧縮して複数行を同じ Y 座標に重ね、N 行に 1 行しか見えなくなる
  // （#6809）。flexShrink={0} にすると、祖先が制限されていても各行が本来の高さで順に並ぶ。
  // 【補足】selectionFlow / selectionBreakAfter / selectionJoiner は、このリポジトリが
  // patches/ink+7.0.3.patch で Ink に追加した拡張プロパティで、テキスト選択・コピー時に折り返し行を元の 1 行に戻して連結するための情報。
  const visibleLines = visibleStyledText.map((line, index) => {
    const metadata = lineMetadata.get(line)!;
    return (
      <Box key={index} flexShrink={0}>
        {line.length > 0 ? (
          line.map((segment, segIndex) => (
            <Text
              key={segIndex}
              {...segment.props}
              selectionFlow={metadata.flowKey}
              selectionBreakAfter={metadata.breakAfter}
              selectionJoiner={metadata.joiner}
            >
              {segment.text}
            </Text>
          ))
        ) : (
          <Text
            selectable={false}
            selectionFlow={metadata.flowKey}
            selectionBreakAfter={metadata.breakAfter}
            selectionJoiner={metadata.joiner}
          >
            {' '}
          </Text>
        )}
      </Box>
    );
  });

  return (
    <Box flexDirection="column" width={maxWidth} flexShrink={0}>
      {totalHiddenLines > 0 && overflowDirection === 'top' && (
        <Text color={theme.text.secondary} wrap="truncate">
          ... first {totalHiddenLines} line{totalHiddenLines === 1 ? '' : 's'}{' '}
          hidden ...
        </Text>
      )}
      {visibleLines}
      {totalHiddenLines > 0 && overflowDirection === 'bottom' && (
        <Text color={theme.text.secondary} wrap="truncate">
          ... last {totalHiddenLines} line{totalHiddenLines === 1 ? '' : 's'}{' '}
          hidden ...
        </Text>
      )}
    </Box>
  );
};

// Define a type for styled text segments
// スタイル付きテキスト断片の型を定義する（text と、<Text> に渡す props の組）。
interface StyledText {
  text: string;
  props: Record<string, unknown>;
}

// 【補足】各表示行のメタデータ。flowKey は同じ元の行に属する表示行を束ねるキー、
// breakAfter はこの行の後ろが本物の改行（hard）か折り返し（soft）か、joiner はコピー時の連結文字。
interface LineMetadata {
  flowKey: string;
  breakAfter: 'soft' | 'hard';
  joiner: string;
}

/**
 * Single row of content within the MaxSizedBox.
 *
 * A row can contain segments that are not wrapped, followed by segments that
 * are. This is a minimal implementation that only supports the functionality
 * needed today.
 *
 * 日本語
 * MaxSizedBox 内の 1 行分の内容。
 *
 * 1 行は、折り返さない断片の後に折り返す断片が続く形を取れる。これは現時点で必要な機能だけを
 * サポートする最小限の実装。
 */
interface Row {
  noWrapSegments: StyledText[];
  segments: StyledText[];
}

/**
 * Flattens the child elements of MaxSizedBox into an array of `Row` objects.
 *
 * This function expects a specific child structure to function correctly:
 * 1. The top-level child of `MaxSizedBox` should be a single `<Box>`. This
 *    outer box is primarily for structure and is not directly rendered.
 * 2. Inside the outer `<Box>`, there should be one or more children. Each of
 *    these children must be a `<Box>` that represents a row.
 * 3. Inside each "row" `<Box>`, the children must be `<Text>` components.
 *
 * The structure should look like this:
 * <MaxSizedBox>
 *   <Box> // Row 1
 *     <Text>...</Text>
 *     <Text>...</Text>
 *   </Box>
 *   <Box> // Row 2
 *     <Text>...</Text>
 *   </Box>
 * </MaxSizedBox>
 *
 * It is an error for a <Text> child without wrapping to appear after a
 * <Text> child with wrapping within the same row Box.
 *
 * 日本語
 * MaxSizedBox の子要素を平坦化して `Row` オブジェクトの配列にする。
 *
 * この関数が正しく動くには、子要素が特定の構造である必要がある:
 * 1. `MaxSizedBox` の最上位の子は単一の `<Box>` であること。この外側の Box は主に構造のためで、
 *    直接は描画されない。
 * 2. 外側の `<Box>` の中に 1 つ以上の子があること。それぞれが行を表す `<Box>` でなければならない。
 * 3. 各「行」`<Box>` の中の子は `<Text>` コンポーネントでなければならない。
 *
 * 構造は上の英語の例のようになる（Box 1 つが 1 行）。
 *
 * 同じ行 Box の中で、折り返さない <Text> が折り返す <Text> の後に現れるのはエラー。
 *
 * 【注意: 実装との差異】上記 1〜2 の「外側の単一 Box の中に行 Box が並ぶ」という説明と
 * 「Row の配列を返す」という @returns は実装と合っていない。実際には MaxSizedBox 本体の
 * visitRows() が直接の子の行 Box ごとに（layoutInkElementAsStyledText 経由で）この関数を呼び、
 * この関数はその 1 つの行 Box を受け取って単一の `Row` を返す（上の英語の構造例もこちらと一致する）。
 * 【補足】Box 以外が渡されたときは '<ERROR>' という断片を含む Row を返し、クラッシュさせない。
 *
 * @param element The React node to flatten. （平坦化する React ノード）
 * @returns An array of `Row` objects. （`Row` オブジェクトの配列 ※上記の注意を参照）
 */
function visitBoxRow(element: React.ReactNode): Row {
  if (
    !React.isValidElement<{ children?: React.ReactNode }>(element) ||
    element.type !== Box
  ) {
    debugReportError(
      `All children of MaxSizedBox must be <Box> elements`,
      element,
    );
    return {
      noWrapSegments: [{ text: '<ERROR>', props: {} }],
      segments: [],
    };
  }

  if (enableDebugLog) {
    const boxProps = element.props as {
      children?: React.ReactNode;
      readonly flexDirection?:
        | 'row'
        | 'column'
        | 'row-reverse'
        | 'column-reverse';
    };
    // Ensure the Box has no props other than the default ones and key.
    // Box に既定のもの以外（key を除く）のプロパティが付いていないことを確かめる。
    let maxExpectedProps = 4;
    if (boxProps.children !== undefined) {
      // Allow the key prop, which is automatically added by React.
      // React が自動で付ける key プロパティは許可する。
      maxExpectedProps += 1;
    }
    if (
      boxProps.flexDirection !== undefined &&
      boxProps.flexDirection !== 'row'
    ) {
      debugReportError(
        'MaxSizedBox children must have flexDirection="row".',
        element,
      );
    }
    if (Object.keys(boxProps).length > maxExpectedProps) {
      debugReportError(
        `Boxes inside MaxSizedBox must not have additional props. ${Object.keys(
          boxProps,
        ).join(', ')}`,
        element,
      );
    }
  }

  const row: Row = {
    noWrapSegments: [],
    segments: [],
  };

  // 【補足】一度でも折り返す断片が現れたら true。以降の折り返さない断片も折り返し側に入れる。
  let hasSeenWrapped = false;

  // 【補足】行 Box の子を再帰的に走査する。文字列・数値に到達したら、祖先の <Text> から
  // 受け継いだ props（色・wrap など）と組にして断片を作る。wrap が未指定または 'wrap' なら
  // 折り返す断片、'truncate' などなら折り返さない断片として分類する。
  function visitRowChild(
    element: React.ReactNode,
    parentProps: Record<string, unknown> | undefined,
  ) {
    if (element === null) {
      return;
    }
    if (typeof element === 'string' || typeof element === 'number') {
      const text = String(element);
      // Ignore empty strings as they don't need to be rendered.
      // 空文字列は描画不要なので無視する。
      if (!text) {
        return;
      }

      const segment: StyledText = { text, props: parentProps ?? {} };

      // Check the 'wrap' property from the merged props to decide the segment type.
      // マージ済み props の 'wrap' プロパティを見て、断片の種類を決める。
      if (parentProps === undefined || parentProps['wrap'] === 'wrap') {
        hasSeenWrapped = true;
        row.segments.push(segment);
      } else {
        if (!hasSeenWrapped) {
          row.noWrapSegments.push(segment);
        } else {
          // put in the wrapped segment as the row is already stuck in wrapped mode.
          // この行はすでに折り返しモードに入っているので、折り返す断片の側に入れる。
          row.segments.push(segment);
          debugReportError(
            'Text elements without wrapping cannot appear after elements with wrapping in the same row.',
            element,
          );
        }
      }
      return;
    }

    if (!React.isValidElement<{ children?: React.ReactNode }>(element)) {
      debugReportError('Invalid element.', element);
      return;
    }

    if (element.type === Fragment) {
      React.Children.forEach(element.props.children, (child) =>
        visitRowChild(child, parentProps),
      );
      return;
    }

    if (element.type !== Text) {
      debugReportError(
        'Children of a row Box must be <Text> elements.',
        element,
      );
      return;
    }

    // Merge props from parent <Text> elements. Child props take precedence.
    // 親の <Text> 要素の props をマージする。子の props が優先される。
    // 【補足】`{ ...parentProps, ...currentProps }` はスプレッド構文で、後に書いた方が同名キーを上書きする。
    const { children, ...currentProps } = element.props;
    const mergedProps =
      parentProps === undefined
        ? currentProps
        : { ...parentProps, ...currentProps };
    React.Children.forEach(children, (child) =>
      visitRowChild(child, mergedProps),
    );
  }

  React.Children.forEach(element.props.children, (child) =>
    visitRowChild(child, undefined),
  );

  return row;
}

// 【補足】1 つの行 Box を maxWidth で折り返し、表示行（StyledText[]）を output に追加する。
// 同時に各表示行のメタデータ（flowKey / breakAfter / joiner）を lineMetadata に記録する。
// 分岐は 3 通り:
//   A. 折り返す断片が無い → 折り返さない断片を '\n' で分割してそのまま行にする
//   B. 折り返さない部分だけで幅を使い切る（availableWidth < 1）→ 折り返さない部分を "…" 付きで切り詰め
//   C. 通常 → 1 行目は「折り返さない部分＋本文」、2 行目以降は折り返さない部分の幅だけ空白で字下げし、
//      本文を空白区切りの単語単位で折り返す（1 単語が幅を超える場合は文字単位で分割）
// nextSourceBoundary は元テキストの改行ごとに呼ばれ、その改行が hard/soft のどちらかを返す。
function layoutInkElementAsStyledText(
  element: React.ReactElement,
  maxWidth: number,
  output: StyledText[][],
  lineMetadata: Map<StyledText[], LineMetadata>,
  flowKey: string,
  nextSourceBoundary: () =>
    | { kind: 'soft' | 'hard'; joiner: string }
    | undefined,
) {
  const pushOutput = (
    line: StyledText[],
    breakAfter: 'soft' | 'hard',
    joiner: string,
  ) => {
    output.push(line);
    lineMetadata.set(line, { flowKey, breakAfter, joiner });
  };
  const row = visitBoxRow(element);
  if (row.segments.length === 0 && row.noWrapSegments.length === 0) {
    // Return a single empty line if there are no segments to display
    // 表示する断片が無ければ、空行を 1 行だけ返す。
    pushOutput([], 'hard', '\n');
    return;
  }

  const lines: StyledText[][] = [];
  const nonWrappingContent: StyledText[] = [];
  let noWrappingWidth = 0;

  // First, lay out the non-wrapping segments
  // まず、折り返さない断片を配置する（合計表示幅も求める）。
  row.noWrapSegments.forEach((segment) => {
    nonWrappingContent.push(segment);
    noWrappingWidth += stringWidth(segment.text);
  });

  if (row.segments.length === 0) {
    // This is a bit of a special case when there are no segments that allow
    // wrapping. It would be ideal to unify.
    // （折り返し可能な断片が 1 つも無い場合のやや特殊なケース。共通化できれば理想的。）
    const lines: StyledText[][] = [];
    let currentLine: StyledText[] = [];
    nonWrappingContent.forEach((segment) => {
      const textLines = segment.text.split('\n');
      textLines.forEach((text, index) => {
        if (index > 0) {
          lines.push(currentLine);
          currentLine = [];
        }
        if (text) {
          currentLine.push({ text, props: segment.props });
        }
      });
    });
    if (
      currentLine.length > 0 ||
      (nonWrappingContent.length > 0 &&
        nonWrappingContent[nonWrappingContent.length - 1].text.endsWith('\n'))
    ) {
      lines.push(currentLine);
    }
    for (const line of lines) {
      pushOutput(line, 'hard', '\n');
    }
    return;
  }

  const availableWidth = maxWidth - noWrappingWidth;

  if (availableWidth < 1) {
    // No room to render the wrapping segments. Truncate the non-wrapping
    // content and append an ellipsis so the line always fits within maxWidth.
    //
    // 日本語
    // 折り返す断片を描画する余地が無い。折り返さない内容を切り詰めて省略記号（…）を付け、
    // 行が常に maxWidth に収まるようにする。

    // Handle line breaks in non-wrapping content when truncating
    // 切り詰めの際、折り返さない内容に含まれる改行も扱う。
    const lines: StyledText[][] = [];
    let currentLine: StyledText[] = [];
    let currentLineWidth = 0;

    for (const segment of nonWrappingContent) {
      const textLines = segment.text.split('\n');
      textLines.forEach((text, index) => {
        if (index > 0) {
          // New line encountered, finish current line and start new one
          // 改行に出会ったので、現在の行を確定して新しい行を始める。
          lines.push(currentLine);
          currentLine = [];
          currentLineWidth = 0;
        }

        if (text) {
          const textWidth = stringWidth(text);

          // When there's no room for wrapping content, be very conservative
          // For lines after the first line break, show only ellipsis if the text would be truncated
          //
          // 日本語
          // 折り返す内容の余地が無いときは、非常に控えめに表示する。
          // 最初の改行より後の行は、テキストが切り詰められるなら省略記号だけを表示する。
          if (index > 0 && textWidth > 0) {
            // This is content after a line break - just show ellipsis to indicate truncation
            // 改行より後の内容。切り詰めたことを示す省略記号だけを表示する。
            currentLine.push({ text: '…', props: {} });
            currentLineWidth = stringWidth('…');
          } else {
            // This is the first line or a continuation, try to fit what we can
            // 最初の行または続き。収まる分だけ詰め込む。
            const maxContentWidth = Math.max(0, maxWidth - stringWidth('…'));

            if (textWidth <= maxContentWidth && currentLineWidth === 0) {
              // Text fits completely on this line
              // テキストがこの行に完全に収まる。
              currentLine.push({ text, props: segment.props });
              currentLineWidth += textWidth;
            } else {
              // Text needs truncation
              // 切り詰めが必要。コードポイント単位で表示幅を足し込み、"…" の分を残して収まるところまで切る。
              const codePoints = toCodePoints(text);
              let truncatedWidth = currentLineWidth;
              let sliceEndIndex = 0;

              for (const char of codePoints) {
                const charWidth = stringWidth(char);
                if (truncatedWidth + charWidth > maxContentWidth) {
                  break;
                }
                truncatedWidth += charWidth;
                sliceEndIndex++;
              }

              const slice = codePoints.slice(0, sliceEndIndex).join('');
              if (slice) {
                currentLine.push({ text: slice, props: segment.props });
              }
              currentLine.push({ text: '…', props: {} });
              currentLineWidth = truncatedWidth + stringWidth('…');
            }
          }
        }
      });
    }

    // Add the last line if it has content or if the last segment ended with \n
    // 最後の行に内容があるか、最後の断片が \n で終わっていれば、その行を追加する。
    if (
      currentLine.length > 0 ||
      (nonWrappingContent.length > 0 &&
        nonWrappingContent[nonWrappingContent.length - 1].text.endsWith('\n'))
    ) {
      lines.push(currentLine);
    }

    // If we don't have any lines yet, add an ellipsis line
    // まだ 1 行も無ければ、省略記号だけの行を追加する。
    if (lines.length === 0) {
      lines.push([{ text: '…', props: {} }]);
    }

    for (const line of lines) {
      pushOutput(line, 'hard', '\n');
    }
    return;
  }

  // Now, lay out the wrapping segments
  // 次に、折り返す断片を配置する。
  let wrappingPart: StyledText[] = [];
  let wrappingPartWidth = 0;

  // 【補足】組み立て中の行（wrappingPart）を確定して lines に追加する。1 行目は折り返さない部分を
  // 先頭に付け、2 行目以降はその幅分の空白（選択不可）で字下げして本文の開始位置をそろえる。
  function addWrappingPartToLines(breakAfter: 'soft' | 'hard', joiner: string) {
    let line: StyledText[];
    if (lines.length === 0) {
      line = [...nonWrappingContent, ...wrappingPart];
    } else {
      if (noWrappingWidth > 0) {
        line = [
          ...[
            {
              text: ' '.repeat(noWrappingWidth),
              props: { selectable: false },
            },
          ],
          ...wrappingPart,
        ];
      } else {
        line = wrappingPart;
      }
    }
    lines.push(line);
    lineMetadata.set(line, { flowKey, breakAfter, joiner });
    wrappingPart = [];
    wrappingPartWidth = 0;
  }

  // 【補足】直前の断片と props が同一オブジェクトなら文字列を連結し、断片数（=<Text> の数）を減らす。
  function addToWrappingPart(text: string, props: Record<string, unknown>) {
    if (
      wrappingPart.length > 0 &&
      wrappingPart[wrappingPart.length - 1].props === props
    ) {
      wrappingPart[wrappingPart.length - 1].text += text;
    } else {
      wrappingPart.push({ text, props });
    }
  }

  row.segments.forEach((segment) => {
    const linesFromSegment = segment.text.split('\n');

    linesFromSegment.forEach((lineText, lineIndex) => {
      if (lineIndex > 0) {
        const boundary = nextSourceBoundary() ?? {
          kind: 'hard' as const,
          joiner: '\n',
        };
        addWrappingPartToLines(boundary.kind, boundary.joiner);
      }

      // 【補足】正規表現にキャプチャ括弧 () があるので、split の結果に空白自体も要素として残る
      // （例: "a  b" → ["a", "  ", "b"]）。空白で折り返す場合はその空白を joiner として記録する。
      const words = lineText.split(/(\s+)/); // Split by whitespace （空白で分割）

      words.forEach((word) => {
        if (!word) return;
        const wordWidth = stringWidth(word);

        if (
          wrappingPartWidth + wordWidth > availableWidth &&
          wrappingPartWidth > 0
        ) {
          addWrappingPartToLines('soft', /^\s+$/u.test(word) ? word : '');
          if (/^\s+$/.test(word)) {
            return;
          }
        }

        if (wordWidth > availableWidth) {
          // Word is too long, needs to be split across lines
          // 単語が長すぎるので、複数行にまたがって分割する必要がある。
          const wordAsCodePoints = toCodePoints(word);
          let remainingWordAsCodePoints = wordAsCodePoints;
          while (remainingWordAsCodePoints.length > 0) {
            let splitIndex = 0;
            let currentSplitWidth = 0;
            for (const char of remainingWordAsCodePoints) {
              const charWidth = stringWidth(char);
              if (
                wrappingPartWidth + currentSplitWidth + charWidth >
                availableWidth
              ) {
                break;
              }
              currentSplitWidth += charWidth;
              splitIndex++;
            }

            if (splitIndex > 0) {
              const part = remainingWordAsCodePoints
                .slice(0, splitIndex)
                .join('');
              addToWrappingPart(part, segment.props);
              wrappingPartWidth += stringWidth(part);
              remainingWordAsCodePoints =
                remainingWordAsCodePoints.slice(splitIndex);
            }

            if (remainingWordAsCodePoints.length > 0) {
              addWrappingPartToLines('soft', '');
            }
          }
        } else {
          addToWrappingPart(word, segment.props);
          wrappingPartWidth += wordWidth;
        }
      });
    });
    // Split omits a trailing newline, so we need to handle it here
    // split は末尾の改行を省いてしまうので、ここで処理する。
    if (segment.text.endsWith('\n')) {
      addWrappingPartToLines('hard', '\n');
    }
  });

  if (wrappingPart.length > 0) {
    addWrappingPartToLines('hard', '\n');
  }
  for (const line of lines) {
    output.push(line);
  }
}

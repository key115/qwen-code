/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { MaxSizedBox, type MaxSizedBoxProps } from './MaxSizedBox.js';

// 【補足】このファイルの役割: ツール実行結果（シェル出力など、数万行になり得るデータ）を表示する前に
// 「見える分だけ」に切り詰めてから ./MaxSizedBox.tsx に渡すラッパー。
// 主な利用元は ../messages/ToolResultDisplay.tsx。
// MaxSizedBox は高さを制限するだけで、渡された全テキストの折り返し計算（レイアウト）は行われてしまう。
// 巨大な出力でそれをすると描画が極端に遅くなるため、ここで先に文字列/配列を切り出し、
// 隠した行数を additionalHiddenLinesCount として MaxSizedBox に伝える。
// children は「切り詰め後のデータを受け取って描画する関数」（render props パターン）。

// Large threshold to ensure we don't cause performance issues for very large
// outputs that will get truncated further MaxSizedBox anyway.
// 非常に大きな出力は MaxSizedBox がさらに切り詰めるので、その前の処理で性能を損なわないために大きめのしきい値を設ける。
const MAXIMUM_RESULT_DISPLAY_CHARACTERS = 20000;
// Match the existing OutputLine-style budget: enough text to fill the visible
// rows, with slack for ANSI/CJK width differences, before expensive wrapping.
// コストの高い折り返し処理より前に、従来の OutputLine と同様に可視行を満たす文字量を確保し、ANSI や日中韓の文字の表示幅の差にも余裕を持たせる。
const DISPLAY_CHARACTERS_PER_COLUMN = 4;

// 【補足】Omit<X, 'children'> は X から children フィールドを除いた型。MaxSizedBox の children（ReactNode）を
// 関数型の children で置き換えるために使っている。isAlternateBuffer は全画面（代替スクリーンバッファ）モードの意味で、
// その場合は画面内スクロールで全文を見られるようにするため切り詰めない。
export interface SlicingMaxSizedBoxProps<T>
  extends Omit<MaxSizedBoxProps, 'children'> {
  data: T;
  maxLines?: number;
  isAlternateBuffer?: boolean;
  children: (truncatedData: T) => React.ReactNode;
}

/**
 * An extension of MaxSizedBox that performs explicit slicing of the input data
 * (string or array) before rendering. This is useful for performance and to
 * ensure consistent truncation behavior for large outputs.
 */
// MaxSizedBox を拡張し、描画前に入力の文字列または配列を明示的に切り出す。
// 大きい出力の処理負荷を抑え、省略方法も一貫させる。
export function SlicingMaxSizedBox<T>({
  data,
  maxLines,
  isAlternateBuffer,
  children,
  ...boxProps
}: SlicingMaxSizedBoxProps<T>) {
  const { truncatedData, hiddenLinesCount } = useMemo(() => {
    let hiddenLines = 0;
    const overflowDirection = boxProps.overflowDirection ?? 'top';

    // Only truncate string output if not in alternate buffer mode to ensure
    // we can scroll through the full output.
    // 出力全体をスクロールできるよう、文字列出力を切り詰めるのは代替バッファーモード以外に限る。
    // 【補足】文字列データの切り詰め手順:
    // 1. まず 20,000 文字を超える分を捨てる（overflowDirection が 'top' なら先頭側、'bottom' なら末尾側を捨てて「...」を付ける）。
    // 2. maxLines 指定があれば行単位で切る。省略表示のラベルに 1 行使うので、残すのは maxLines - 1 行。
    //    末尾の改行は行数に数えず、切り詰め後に付け直す。
    // 3. 1 行が非常に長い（折り返すと何行にもなる）場合に備え、「残す行数 × 幅 × 4」文字を上限に
    //    さらに文字数で切り、捨てた文字数から隠れた見た目上の行数を概算して加算する。
    if (typeof data === 'string' && !isAlternateBuffer) {
      let text: string = data as string;
      if (text.length > MAXIMUM_RESULT_DISPLAY_CHARACTERS) {
        if (overflowDirection === 'bottom') {
          text = text.slice(0, MAXIMUM_RESULT_DISPLAY_CHARACTERS) + '...';
        } else {
          text = '...' + text.slice(-MAXIMUM_RESULT_DISPLAY_CHARACTERS);
        }
      }
      if (maxLines !== undefined) {
        const hasTrailingNewline = text.endsWith('\n');
        const contentText = hasTrailingNewline ? text.slice(0, -1) : text;
        const lines = contentText.split('\n');
        const targetLines = Math.max(1, maxLines - 1);
        if (lines.length > maxLines) {
          // We will have a label from MaxSizedBox. Reserve space for it.
          // MaxSizedBox がラベルを付けるので、その表示領域を確保する。
          hiddenLines = lines.length - targetLines;
          if (overflowDirection === 'bottom') {
            text =
              lines.slice(0, targetLines).join('\n') +
              (hasTrailingNewline ? '\n' : '');
          } else {
            text =
              lines.slice(-targetLines).join('\n') +
              (hasTrailingNewline ? '\n' : '');
          }
        }

        const visualBudget = getVisualLineCharacterBudget(
          targetLines,
          boxProps.maxWidth,
        );
        if (visualBudget !== undefined && text.length > visualBudget) {
          const omittedChars = text.length - visualBudget;
          hiddenLines += estimateHiddenVisualLines(
            omittedChars,
            boxProps.maxWidth,
          );
          text =
            overflowDirection === 'bottom'
              ? text.slice(0, visualBudget) + '...'
              : '...' + text.slice(-visualBudget);
        }
      }
      return {
        truncatedData: text,
        hiddenLinesCount: hiddenLines,
      };
    }

    // 【補足】配列データ（1 要素 = 1 行とみなす）は要素数で切り詰めるだけ。それ以外の型はそのまま渡す。
    if (Array.isArray(data) && !isAlternateBuffer && maxLines !== undefined) {
      if (data.length > maxLines) {
        // We will have a label from MaxSizedBox. Reserve space for it.
        // MaxSizedBox がラベルを付けるので、その表示領域を確保する。
        const targetLines = Math.max(1, maxLines - 1);
        const hiddenCount = data.length - targetLines;
        return {
          truncatedData:
            overflowDirection === 'bottom'
              ? data.slice(0, targetLines)
              : data.slice(-targetLines),
          hiddenLinesCount: hiddenCount,
        };
      }
    }

    return { truncatedData: data, hiddenLinesCount: 0 };
  }, [data, isAlternateBuffer, maxLines, boxProps.maxWidth, boxProps.overflowDirection]);

  // 【補足】呼び出し元が既に別の理由で隠している行数があれば、それに今回隠した行数を足して渡す。
  // `as unknown as T` は、string/配列として加工した値を元のジェネリック型 T に戻すための二段階キャスト。
  return (
    <MaxSizedBox
      {...boxProps}
      additionalHiddenLinesCount={
        (boxProps.additionalHiddenLinesCount ?? 0) + hiddenLinesCount
      }
    >
      {children(truncatedData as unknown as T)}
    </MaxSizedBox>
  );
}

// 【補足】見た目の行数 targetLines を埋めるのに十分な文字数の上限（行数 × 幅 × 4）。幅不明なら上限なし。
function getVisualLineCharacterBudget(
  targetLines: number,
  maxWidth?: number,
): number | undefined {
  if (maxWidth === undefined || maxWidth <= 0) {
    return undefined;
  }

  return Math.max(
    1,
    Math.floor(targetLines * maxWidth * DISPLAY_CHARACTERS_PER_COLUMN),
  );
}

// 【補足】捨てた文字数を幅で割り、隠れた見た目上の行数を概算する（切り上げ、最低 1 行）。省略表示の行数表示に使う。
function estimateHiddenVisualLines(
  omittedCharacters: number,
  maxWidth?: number,
): number {
  if (maxWidth === undefined || maxWidth <= 0) {
    return 1;
  }

  return Math.max(1, Math.ceil(omittedCharacters / maxWidth));
}

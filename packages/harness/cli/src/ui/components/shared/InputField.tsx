/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { InputFrame, type InputFrameWidth } from './InputFrame.js';
import { TextInput, type TextInputProps } from './TextInput.js';

// 【補足】このファイルの役割: 1 行（〜数行）のテキスト入力欄の標準部品。
// 「見た目の枠」（./InputFrame.tsx）と「編集動作」（./TextInput.tsx）を組み合わせたもので、
// 設定画面・権限ルール入力・ディレクトリ入力・カスタムモデル登録フォームなどで共通に使われる。
// variant:
// - 'framed'（既定）: 上下に罫線のある単独の入力欄。
// - 'inline': 選択肢リストの 1 行の中に埋め込む枠なしの入力欄（例: AskUserDialog の「その他（自由入力）」）。
// TextInputProps を extends しているので、buffer や onSubmit などはそのまま TextInput へ渡される。

export interface InputFieldProps extends TextInputProps {
  prefix?: React.ReactNode;
  width?: InputFrameWidth;
  /** Standalone fields use the shared frame; selection-embedded fields stay inline. */
  // 独立した入力欄は共通の枠を使い、選択肢に組み込む入力欄はその行内に置く。
  variant?: 'framed' | 'inline';
}

// 【補足】選択肢に埋め込む入力欄の最大幅（桁数）と、表示する行数（ビューポートの高さ）。
// 長文を入力しても 2 行分だけ表示してスクロールさせ、選択肢リストのレイアウトが崩れないようにする。
const INLINE_SELECTION_INPUT_MAX_WIDTH = 60;

export const INLINE_SELECTION_INPUT_VIEWPORT_HEIGHT = 2;
/** Description + maximum visible text rows. */
// 説明と、表示するテキストの最大行数。
export const INLINE_SELECTION_INPUT_WITH_DESCRIPTION_HEIGHT =
  INLINE_SELECTION_INPUT_VIEWPORT_HEIGHT + 1;

export interface InlineSelectionInputLayout {
  fieldWidth: number;
  viewport: { width: number; height: number };
}

/** Shared sizing policy for text fields embedded in selection options. */
// 選択肢に組み込むテキスト欄に共通の寸法規則。
// 【補足】利用可能幅を 1〜60 桁に収めた幅と、その幅 × 2 行のビューポートを返す。
// 呼び出し元（../AskUserDialog.tsx, ../ExitPlanModeDialog.tsx など）はこの値でテキストバッファの折り返し幅を決める。
export function resolveInlineSelectionInputLayout(
  availableWidth: number,
): InlineSelectionInputLayout {
  const fieldWidth = Math.max(
    1,
    Math.min(INLINE_SELECTION_INPUT_MAX_WIDTH, availableWidth),
  );
  return {
    fieldWidth,
    viewport: {
      width: fieldWidth,
      height: INLINE_SELECTION_INPUT_VIEWPORT_HEIGHT,
    },
  };
}

/** Standard composition of the shared input frame and editing behavior. */
// 共通の入力枠と編集動作を組み合わせる標準の構成。
export function InputField({
  prefix,
  width,
  variant = 'framed',
  focus = true,
  ...textInputProps
}: InputFieldProps): React.JSX.Element {
  // 【補足】`...textInputProps` は残りのプロパティをまとめて受け取る残余引数（rest）。
  // prefix（入力欄の左に出す記号やラベル）は縮まないよう flexShrink=0、入力部分は残り幅を使う。
  // `<>...</>` は Fragment で、余計な Box を増やさず複数要素をまとめる書き方。
  const content = (
    <>
      {prefix !== undefined && (
        <Box flexShrink={0}>
          {typeof prefix === 'string' ? <Text>{prefix}</Text> : prefix}
        </Box>
      )}
      <Box flexGrow={1} minWidth={0} flexDirection="column">
        <TextInput {...textInputProps} focus={focus} />
      </Box>
    </>
  );

  if (variant === 'inline') {
    return (
      <Box width={width} flexDirection="row" alignItems="flex-start">
        {content}
      </Box>
    );
  }

  return (
    <InputFrame active={focus} width={width}>
      {content}
    </InputFrame>
  );
}

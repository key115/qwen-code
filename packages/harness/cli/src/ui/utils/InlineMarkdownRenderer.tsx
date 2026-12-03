/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 行程度の短いテキストに含まれるインライン Markdown（**太字**、`コード` など）を
// ANSI 装飾付き文字列に変換して Ink の Text で表示する小さなコンポーネント。
// 見出しや表などブロック単位の Markdown は扱わない（それは MarkdownDisplay.tsx の役割）。
// 主な利用元: messages/ErrorMessage.tsx・InfoMessage.tsx・WarningMessage.tsx、AskUserDialog.tsx。
import React from 'react';
import { Text } from 'ink';
import { useThemeRevision } from '../hooks/useThemeRevision.js';
import { applyMarkdown } from './markdownTokenizer.js';
import { stripUnsafeCharacters } from './textUtils.js';

interface RenderInlineProps {
  text: string;
  defaultColor?: string;
  codespanColor?: string;
}

const RenderInlineInternal: React.FC<RenderInlineProps> = ({
  text: rawText,
  defaultColor,
  codespanColor,
}) => {
  useThemeRevision();
  // 【補足】stripUnsafeCharacters は、端末の表示を乱す制御文字などを取り除く（textUtils.ts）。
  // モデルやツールの出力をそのまま描画しても端末が壊れないようにするための前処理。
  const text = stripUnsafeCharacters(rawText);
  // Apply defaultColor via the React Text prop instead of chalk-encoding it
  // into the string. Ink's wrap path (trim:false, hard:true) only emits the
  // opening color code on the first wrapped line, so chalk-applied colors are
  // dropped on continuation lines. The Text color prop is reapplied by Ink to
  // every wrapped line, which preserves the color across line breaks.
  // defaultColor は chalk で文字列に埋め込む代わりに、React の Text のプロパティで設定する。
  // Ink の折り返し経路（trim:false、hard:true）では開始色コードが最初の行にしか出力されず、chalk の色は折り返した後の行で失われる。
  // Text の色プロパティなら Ink が各行に適用し直すため、行をまたいでも色を保てる。
  const ansiText = applyMarkdown(text, undefined, codespanColor);

  return <Text color={defaultColor}>{ansiText}</Text>;
};

export const RenderInline = React.memo(RenderInlineInternal);

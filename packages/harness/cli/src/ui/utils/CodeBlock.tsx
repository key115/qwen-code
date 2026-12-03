/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Markdown 中のコードブロック（```lang ... ```）を端末に描画する React（Ink）コンポーネント。
// 実際の構文ハイライトは CodeColorizer.tsx の colorizeCode() に任せ、ここでは左余白と幅の指定だけを行う。
// 主な呼び出し元: MarkdownDisplay.tsx（AI 応答の Markdown 表示）、MermaidBlock.tsx（Mermaid 図を描けない場合のソース表示）。
// Ink は React のコンポーネントモデルで端末 UI を描くライブラリで、Box は flexbox 風のレイアウト枠に当たる。
import React from 'react';
import { Box } from 'ink';
import { colorizeCode } from './CodeColorizer.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useThemeRevision } from '../hooks/useThemeRevision.js';

// 【補足】コードブロックの左に空ける桁数。コード本文の最大幅は「端末幅 − この値」で計算される。
export const CODE_BLOCK_PREFIX_PADDING = 1;

interface RenderCodeBlockProps {
  content: string;
  lang: string | null;
  terminalWidth: number;
  shrinkToContent?: boolean;
}

// 【補足】引数の各プロパティ: content はコード本文、lang は言語名（不明なら null）、
// terminalWidth は描画可能な幅、shrinkToContent が true なら幅を内容に合わせて縮める
// （表の中など、幅いっぱいに広げたくない場所で使う【推測】）。
const RenderCodeBlockInternal: React.FC<RenderCodeBlockProps> = ({
  content,
  lang,
  terminalWidth,
  shrinkToContent = false,
}) => {
  // 【補足】useThemeRevision() はテーマが切り替わったときにこのコンポーネントを再描画させるためのフック。
  // 戻り値は使わないが、呼ぶだけでテーマ変更を購読（subscribe）する。
  useThemeRevision();
  const settings = useSettings();

  const codeOptions = {
    code: content,
    language: lang,
    maxWidth: terminalWidth - CODE_BLOCK_PREFIX_PADDING,
    settings,
    hideLineNumbers: true,
    linkUrls: true,
  };
  // 【補足】shrinkToContent のときは returnLines: true で「行ごとの React 要素の配列」を受け取り、
  // 外側の Box に width を指定せずに並べる。そうでなければ colorizeCode が幅・高さ制限付きの Box を返す。
  const colorizedCode = shrinkToContent
    ? colorizeCode({ ...codeOptions, returnLines: true })
    : colorizeCode(codeOptions);

  return (
    <Box
      paddingLeft={CODE_BLOCK_PREFIX_PADDING}
      flexDirection="column"
      width={shrinkToContent ? undefined : terminalWidth}
      maxWidth={terminalWidth}
      flexShrink={0}
    >
      {colorizedCode}
    </Box>
  );
};

// 【補足】React.memo は props が前回と同じなら再描画を省略するラッパー。
// ストリーミング中は応答全体が何度も再描画されるため、変化のないコードブロックの再ハイライトを避けられる。
export const RenderCodeBlock = React.memo(RenderCodeBlockInternal);

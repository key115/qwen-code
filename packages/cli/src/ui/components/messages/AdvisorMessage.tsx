/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /advisor（別モデルによるレビュー）の結果を、角丸枠付きの Markdown として描画する
// Ink（ターミナル向け React レンダラー）コンポーネント。
// 主な呼び出し元:
//   - packages/cli/src/ui/components/HistoryItemDisplay.tsx（履歴アイテム type === 'advisor' の表示）
//   - packages/cli/src/ui/components/messages/ToolMessage.tsx（ツール結果の displayRenderer が 'advisor' の場合。
//     実行中のツール呼び出し領域（live tool-call region）に表示されるので高さ制限を受ける）
// 本文の Markdown 描画は ../../utils/MarkdownDisplay.js に委譲している。
import React from 'react';
import { Box, Text } from 'ink';
import { Colors } from '../../colors.js';
import { MarkdownDisplay } from '../../utils/MarkdownDisplay.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';

export interface AdvisorDisplayProps {
  /** The reviewer's markdown review. （レビュアーが返した Markdown 形式のレビュー本文） */
  text: string;
  /** Resolved model id that produced the review; shown in the header. （レビューを生成した解決済みモデル ID。ヘッダーに表示される） */
  model: string;
  /** Width of the parent container. Falls back to terminal width. （親コンテナの幅。未指定ならターミナル幅を使う） */
  containerWidth?: number;
  /** Height budget while rendered in the live tool-call region. （実行中ツール呼び出し領域に描画されている間の高さの上限） */
  availableTerminalHeight?: number;
  /** Whether the message is still part of the live tool-call region. （まだ実行中ツール呼び出し領域の一部かどうか） */
  isPending?: boolean;
}

// border(1)*2 + paddingX(1)*2 = 4
// 枠線(1)×左右2 + 横パディング(1)×左右2 = 4 列。本文の描画幅から差し引く「枠の装飾（chrome）」の幅。
const ADVISOR_SELF_CHROME = 4;
// border(1)*2 + header(1) + body margin(1) = 4
// 枠線(1)×上下2 + ヘッダー(1) + 本文の上マージン(1) = 4 行。高さ予算から差し引く装飾分の行数。
const ADVISOR_VERTICAL_CHROME = 4;

const AdvisorMessageInternal: React.FC<AdvisorDisplayProps> = ({
  text,
  model,
  containerWidth,
  availableTerminalHeight,
  isPending = false,
}) => {
  // 【補足】useTerminalSize はターミナルのリサイズに追従するカスタムフック。
  // `const { columns: terminalWidth } = ...` は分割代入でプロパティ名を別名に付け替える TS/JS の構文（Java には無い）。
  const { columns: terminalWidth } = useTerminalSize();
  const baseWidth = containerWidth ?? terminalWidth;
  const contentWidth = Math.max(2, baseWidth - ADVISOR_SELF_CHROME);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={Colors.AccentCyan}
      paddingX={1}
      width="100%"
    >
      <Box flexDirection="row">
        <Text color={Colors.AccentCyan} bold>
          {'/advisor'}
        </Text>
        <Text color={Colors.AccentCyan}>{` · ${model}`}</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        <MarkdownDisplay
          text={text}
          isPending={false}
          // 【補足】実行中（isPending）の間だけ高さ予算を強制する。確定後の履歴（Static 領域）では全文を表示する。
          // availableTerminalHeight から装飾分の行数を引き、最低 1 行は確保する。
          enforceHeightBudget={isPending}
          availableTerminalHeight={
            availableTerminalHeight === undefined
              ? undefined
              : Math.max(1, availableTerminalHeight - ADVISOR_VERTICAL_CHROME)
          }
          contentWidth={contentWidth}
        />
      </Box>
    </Box>
  );
};

// 【補足】React.memo で props が変わらない限り再描画しない。ストリーミング中の頻繁な親再描画を抑えるため。
export const AdvisorMessage = React.memo(AdvisorMessageInternal);

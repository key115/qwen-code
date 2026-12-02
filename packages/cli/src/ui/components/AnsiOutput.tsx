/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import type {
  AnsiLine,
  AnsiOutput,
  AnsiToken,
} from '@qwen-code/qwen-code-core';
import { formatMemoryUsage } from '../utils/formatters.js';
import { theme } from '../semantic-colors.js';
import { MaxSizedBox } from './shared/MaxSizedBox.js';

// 【補足】このファイルの役割: シェルツール（run_shell_command 等）の出力を、core 側で
// ANSI エスケープシーケンスを解析済みのトークン列（AnsiOutput = 行の配列、各行は AnsiToken の配列）
// として受け取り、色・太字・反転などの装飾付きで描画する。
// - AnsiOutputText: 末尾 N 行だけを表示する本体
// - ShellStatsBar: 表示しきれなかった行数と出力サイズを補足表示するバー
// 主な呼び出し元: components/messages/ToolMessage.tsx（ツール結果の 'ansi' 表示）、opentui/messages.tsx。

// 【補足】利用可能な端末の高さが分からないときに表示する行数の既定値（一般的な端末の 24 行）。
const DEFAULT_HEIGHT = 24;

interface AnsiOutputProps {
  data: AnsiOutput;
  availableTerminalHeight?: number;
  maxWidth: number;
}

export const AnsiOutputText: React.FC<AnsiOutputProps> = ({
  data,
  availableTerminalHeight,
  maxWidth,
}) => {
  // 【補足】slice に負の値を渡すと末尾から数える（JS の Array.prototype.slice の仕様）。
  // つまり最新の出力（末尾の availableTerminalHeight 行、未指定なら 24 行）だけを残す。
  // 長い出力でも描画コストと画面のちらつきを抑えるための切り詰め。
  const lastLines = data.slice(
    -(availableTerminalHeight && availableTerminalHeight > 0
      ? availableTerminalHeight
      : DEFAULT_HEIGHT),
  );
  // 【補足】token.inverse（反転表示, ANSI の SGR 7）のときは前景色と背景色を入れ替えて渡す。
  // 各トークンは wrap="truncate" で折り返さず、はみ出しは MaxSizedBox 側で切り詰める。
  return (
    <MaxSizedBox maxHeight={availableTerminalHeight} maxWidth={maxWidth}>
      {lastLines.map((line: AnsiLine, lineIndex: number) => (
        <Box key={lineIndex}>
          {line.length > 0
            ? line.map((token: AnsiToken, tokenIndex: number) => (
                <Text
                  key={tokenIndex}
                  color={token.inverse ? token.bg : token.fg}
                  backgroundColor={token.inverse ? token.fg : token.bg}
                  dimColor={token.dim}
                  bold={token.bold}
                  italic={token.italic}
                  underline={token.underline}
                  wrap="truncate"
                >
                  {token.text}
                </Text>
              ))
            : null}
        </Box>
      ))}
    </MaxSizedBox>
  );
};

// 【補足】totalLines/totalBytes は出力全体の統計。displayHeight は実際に表示した行数で、
// これを超えた分を `+N lines` として示す。表示すべき情報がなければ null を返して何も描画しない。
export interface ShellStatsBarProps {
  totalLines?: number;
  totalBytes?: number;
  displayHeight?: number;
}

export const ShellStatsBar: React.FC<ShellStatsBarProps> = ({
  totalLines,
  totalBytes,
  displayHeight = DEFAULT_HEIGHT,
}) => {
  const parts: string[] = [];
  if (totalLines && totalLines > displayHeight) {
    parts.push(`+${totalLines - displayHeight} lines`);
  }
  if (totalBytes && totalBytes > 0) {
    parts.push(formatMemoryUsage(totalBytes));
  }
  if (parts.length === 0) return null;
  return (
    <Box flexDirection="row" gap={1}>
      {parts.map((part, i) => (
        <Text key={i} color={theme.text.secondary}>
          {part}
        </Text>
      ))}
    </Box>
  );
};

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール呼び出しの状態（Pending / Executing / Success /
// Confirming / Canceled / Error）を 1 文字のグリフ（記号）で表示する ToolStatusIndicator と、
// その予約幅 STATUS_INDICATOR_WIDTH を提供する。
// 主な利用元: messages/ToolMessage.tsx（ツール行の先頭）、messages/ToolGroupMessage.tsx、
// messages/CompactToolGroupDisplay.tsx。STATUS_INDICATOR_WIDTH は ToolMessage.tsx と
// CompactToolGroupDisplay.tsx で本文幅の計算にも使われる
// （ui/opentui/messages.tsx には同名の別定数がある）。
import type React from 'react';
import { Box, Text } from 'ink';
import { ToolCallStatus } from '../../types.js';
import { RespondingSpinner } from '../RespondingSpinner.js';
import {
  TOOL_STATUS,
  SHELL_COMMAND_NAME,
  SHELL_NAME,
} from '../../constants.js';
import { theme } from '../../semantic-colors.js';

// One column for the status glyph plus one trailing column so the tool
// name never sits flush against the indicator. Paired with flexShrink={0}
// on the indicator Box so the reservation survives a tight header row.
// The fixed 2-col width ensures both 1-col and 2-col glyphs push text
// to the same start position.
//
// 日本語
// ステータス記号用の 1 列と、ツール名がインジケーターにくっつかないよう末尾の 1 列。
// インジケーターの Box に flexShrink={0} を併用し、ヘッダー行が窮屈でもこの予約幅を守る。
// 幅を 2 列に固定することで、1 列幅・2 列幅どちらの記号でも後続テキストの開始位置が揃う。
export const STATUS_INDICATOR_WIDTH = 2;

type ToolStatusIndicatorProps = {
  status: ToolCallStatus;
  name: string;
};

export const ToolStatusIndicator: React.FC<ToolStatusIndicatorProps> = ({
  status,
  name,
}) => {
  // 【補足】シェル系ツールのときは確認待ち・キャンセル時の色を警告色ではなく通常の記号色にする。
  const isShell = name === SHELL_COMMAND_NAME || name === SHELL_NAME;
  const statusColor = isShell ? theme.ui.symbol : theme.status.warning;

  return (
    // minWidth (not width) so the box can grow for wider content like the
    // tmux spinner frames or test mocks; all production glyphs are ≤2 cols.
    // （width ではなく minWidth にしているのは、tmux のスピナーフレームやテスト用モックの
    // ような幅の広い内容に合わせて箱を広げられるようにするため。本番の記号はすべて 2 列以下。）
    <Box minWidth={STATUS_INDICATOR_WIDTH} flexShrink={0}>
      {status === ToolCallStatus.Pending && (
        <Text color={theme.status.success}>{TOOL_STATUS.PENDING}</Text>
      )}
      {status === ToolCallStatus.Executing && (
        <RespondingSpinner
          spinnerType="toggle"
          nonRespondingDisplay={TOOL_STATUS.EXECUTING}
        />
      )}
      {status === ToolCallStatus.Success && (
        <Text color={theme.status.success} aria-label={'Success:'}>
          {TOOL_STATUS.SUCCESS}
        </Text>
      )}
      {status === ToolCallStatus.Confirming && (
        <Text color={statusColor} aria-label={'Confirming:'}>
          {TOOL_STATUS.CONFIRMING}
        </Text>
      )}
      {status === ToolCallStatus.Canceled && (
        <Text color={statusColor} aria-label={'Canceled:'} bold>
          {TOOL_STATUS.CANCELED}
        </Text>
      )}
      {status === ToolCallStatus.Error && (
        <Text color={theme.status.error} aria-label={'Error:'} bold>
          {TOOL_STATUS.ERROR}
        </Text>
      )}
    </Box>
  );
};

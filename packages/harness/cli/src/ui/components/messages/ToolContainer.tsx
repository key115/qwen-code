/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { INDENT } from '../../constants/messageLayout.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';
import { theme } from '../../semantic-colors.js';
import { StickyHeader } from '../StickyHeader.js';

export interface ToolContainerStickyProps {
  isFirst: boolean;
  borderColor: string;
  borderDimColor: boolean;
}

export interface ToolContainerProps {
  /** Tool header (status indicator + tool info) — rendered at INDENT.TOOL_HEADER */
  // ツール見出し（状態記号とツール情報）を INDENT.TOOL_HEADER に描画する。
  header: React.ReactNode;
  /** Tool content (result/output) — rendered at INDENT.TOOL_CONTENT. Pass null to skip. */
  // ツールの結果・出力を INDENT.TOOL_CONTENT に描画する。
  // null なら省く。
  children: React.ReactNode | null;
  /** Optional payload (diff/grep etc.) — rendered at INDENT.TOOL_PAYLOAD */
  // 差分や grep 結果などの任意の本文を INDENT.TOOL_PAYLOAD に描画する。
  payload?: React.ReactNode;
  /** Optional footer status information. */
  // フッターに表示する任意の状態情報。
  footer?: React.ReactNode;
  /** Width control */
  // 幅の設定。
  terminalWidth: number;
  /** Whether to use StickyHeader for the header slot */
  // 見出しの領域に StickyHeader を使うか。
  sticky?: boolean;
  /** StickyHeader related props (required when sticky=true) */
  // StickyHeader に渡すプロパティ。
  // sticky が true なら必須。
  stickyProps?: ToolContainerStickyProps;
}

/**
 * ToolContainer — unified base component for tool display.
 *
 * Provides standardized render slots with semantic INDENT constants:
 * - Header at INDENT.TOOL_HEADER (0)
 * - Content connector at INDENT.TOOL_CONTENT (2)
 * - Content body / payload at INDENT.TOOL_PAYLOAD (4)
 *
 * Rule M4: Tool header/content must use ToolContainer.
 */
// ToolContainer はツール表示を統一する基本コンポーネント。
// 用途別の INDENT 定数で、見出しを TOOL_HEADER（0）、結果の接続線を TOOL_CONTENT（2）、本文を TOOL_PAYLOAD（4）に配置する。
// 規則 M4 に従い、ツールの見出しと結果には ToolContainer を使う。
export const ToolContainer: React.FC<ToolContainerProps> = ({
  header,
  children,
  payload,
  footer,
  terminalWidth,
  sticky,
  stickyProps,
}) => {
  const headerContent = <Box paddingLeft={INDENT.TOOL_HEADER}>{header}</Box>;
  const resultBodyWidth = Math.max(1, terminalWidth - INDENT.TOOL_PAYLOAD);

  return (
    <>
      {sticky && stickyProps ? (
        <StickyHeader
          width={terminalWidth}
          isFirst={stickyProps.isFirst}
          borderColor={stickyProps.borderColor}
          borderDimColor={stickyProps.borderDimColor}
        >
          {header}
        </StickyHeader>
      ) : (
        headerContent
      )}
      {children != null && (
        <Box
          width={terminalWidth}
          paddingLeft={INDENT.TOOL_CONTENT}
          flexDirection="row"
        >
          <Text color={theme.border.default}>
            {FEED_MARKER.toolResultConnector}
          </Text>
          <Box width={resultBodyWidth} flexDirection="column" flexShrink={1}>
            {children}
          </Box>
        </Box>
      )}
      {payload && (
        <Box marginLeft={INDENT.TOOL_PAYLOAD} flexDirection="column">
          {payload}
        </Box>
      )}
      {footer}
    </>
  );
};

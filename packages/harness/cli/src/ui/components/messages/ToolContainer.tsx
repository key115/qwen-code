/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール呼び出し 1 件分の表示枠（見出し・結果・追加本文・フッター）を
// 決まったインデントで並べる共通レイアウト部品。
// 利用元: ToolMessage.tsx、ShellToolMessage.tsx、DenseToolMessage.tsx、CodeModeToolMessage.tsx、
// SubagentProgressDisplay.tsx など。各ツール表示がインデント値を個別に持たずに済み、見た目が揃う。
import type React from 'react';
import { Box, Text } from 'ink';
import { INDENT } from '../../constants/messageLayout.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';
import { theme } from '../../semantic-colors.js';
import { StickyHeader } from '../StickyHeader.js';

// 【補足】StickyHeader（スクロールしても見出しを上端に固定する部品）へ渡す枠線の設定。
// isFirst はツールグループ内で最初の項目かどうか（枠の上辺を描くかの判断に使う）。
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
  // 【補足】結果本文の幅は端末幅から TOOL_PAYLOAD 分のインデントを引いたもの。最低 1 にして負の幅を防ぐ。
  const headerContent = <Box paddingLeft={INDENT.TOOL_HEADER}>{header}</Box>;
  const resultBodyWidth = Math.max(1, terminalWidth - INDENT.TOOL_PAYLOAD);

  // 【補足】戻り値はフラグメント（<>...</>）で、余計な Box を挟まない。
  // Box で包むと StickyHeader が「その Box」に固定されてしまい、親（ツールグループ）基準で固定できなくなるため。
  // children が null/undefined のときは結果行（接続線 + 本文）自体を出さない。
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

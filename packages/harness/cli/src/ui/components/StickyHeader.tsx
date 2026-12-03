/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール呼び出しの表示（messages/ToolContainer.tsx）の見出し部分を「スティッキー」にするコンポーネント。
// スティッキー（sticky）とは、長いツール出力をスクロールして見出しが画面外に出ても、画面上端に見出しを残して表示し続ける仕組み。
// 意図としては、通常時は children をそのまま表示し、上端に固定されている間は stickyChildren
// （不透明 opaque な背景付きの同じ見出し）を表示する設計。
// 【注意】ただし同梱の Ink（packages/harness/cli/src/ink/components/Box.tsx）は props を `any` で受け取り、
// `sticky` / `stickyChildren` / `opaque` を扱うコードが見当たらない（style に紛れて無視される）。
// そのため現状は普通の Box として children だけが描画されている可能性が高い【推測】。
import type React from 'react';
import { Box, type DOMElement } from 'ink';
import { INDENT } from '../constants/messageLayout.js';

export interface StickyHeaderProps {
  children: React.ReactNode;
  width: number;
  isFirst: boolean;
  borderColor: string;
  borderDimColor: boolean;
  containerRef?: React.RefObject<DOMElement | null>;
}

export const StickyHeader: React.FC<StickyHeaderProps> = ({
  children,
  width,
  // 【補足】isFirst / borderColor / borderDimColor は受け取るが現在は使っていない。`isFirst: _isFirst` は分割代入で
  // 別名を付ける構文で、先頭の `_` は「未使用の変数」であることを lint に伝える慣習（未使用変数エラーを避ける）。
  isFirst: _isFirst,
  borderColor: _borderColor,
  borderDimColor: _borderDimColor,
  containerRef,
}) => (
  <Box
    ref={containerRef}
    sticky
    minHeight={1}
    flexShrink={0}
    width={width}
    stickyChildren={
      <Box flexDirection="column" width={width} opaque>
        <Box paddingLeft={INDENT.TOOL_HEADER}>{children}</Box>
      </Box>
    }
  >
    <Box width={width} paddingLeft={INDENT.TOOL_HEADER}>
      {children}
    </Box>
  </Box>
);

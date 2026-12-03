/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 起動ヘッダーの直下に「認証が必要な MCP サーバーがあります（/mcp で認証してください）」
// のような警告を 1 行出す小さな部品。文言は AppContainer.tsx で hooks/useMcpAuthHeaderNotice.ts が組み立て、
// UIState.mcpAuthNotice 経由で渡される。null（通知なし）のときは何も描画しない。
// 呼び出し元は components/MainContent.tsx（ヘッダーの直後に配置）。
import type React from 'react';
import { WarningMessage } from './messages/WarningMessage.js';

interface McpAuthHeaderNoticeProps {
  message: string | null;
}

export const McpAuthHeaderNotice: React.FC<McpAuthHeaderNoticeProps> = ({
  message,
}) => {
  if (!message) return null;
  return <WarningMessage text={message} />;
};

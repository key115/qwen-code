/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理ダイアログで選んだ MCP リソース 1 件の詳細画面。
// URI・名前・MIME タイプ・サイズ・説明に加え、会話中でそのリソースを参照するための
// `@server:uri` 形式の文字列（hooks/mcpResourceRef.ts の buildMcpResourceRef() で生成）を表示する。
// 親の MCPManagementDialog.tsx が RESOURCE_DETAIL ステップで描画する。Esc で一覧に戻る。

import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { t } from '../../../../i18n/index.js';
import { buildMcpResourceRef } from '../../../hooks/mcpResourceRef.js';
import type { ResourceDetailStepProps } from '../types.js';

// 【補足】左側のラベル列（「URI:」など）の固定幅（文字数）。値の列の開始位置をそろえるため。
const LABEL_WIDTH = 15;

export const ResourceDetailStep: React.FC<ResourceDetailStepProps> = ({
  resource,
  onBack,
  isActive = true,
}) => {
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onBack();
      }
    },
    { isActive },
  );

  if (!resource) {
    return (
      <Box>
        <Text color={theme.status.error}>{t('No resource selected')}</Text>
      </Box>
    );
  }

  // 与 URI 不同时才展示友好名称，避免重复信息。
  // URI と異なる場合にだけ分かりやすい名前を表示し、同じ情報の重複表示を避ける。
  // 【補足】title を優先し、無ければ name を使う（`||` は左辺が空文字/undefined なら右辺を返す）。
  const friendlyName = resource.title || resource.name;
  const showName = friendlyName && friendlyName !== resource.uri;

  // 【補足】JSX 内コメントの訳:
  // - 资源元信息: リソースのメタ情報
  // - 资源描述: リソースの説明
  // - 如何引用：告诉用户在对话里输入 @server:uri 即可注入内容: 参照方法: 会話で @server:uri と入力すればリソースの内容を注入できることをユーザーに伝える
  return (
    <Box flexDirection="column" gap={1}>
      {/* 资源元信息 */}
      <Box flexDirection="column">
        <Box>
          <Box width={LABEL_WIDTH}>
            <Text color={theme.text.primary}>{t('URI:')}</Text>
          </Box>
          <Box>
            <Text wrap="wrap">{resource.uri}</Text>
          </Box>
        </Box>

        {showName && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Name:')}</Text>
            </Box>
            <Box>
              <Text wrap="wrap">{friendlyName}</Text>
            </Box>
          </Box>
        )}

        {resource.mimeType && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('MIME Type:')}</Text>
            </Box>
            <Box>
              <Text wrap="truncate">{resource.mimeType}</Text>
            </Box>
          </Box>
        )}

        {typeof resource.size === 'number' && (
          <Box>
            <Box width={LABEL_WIDTH}>
              <Text color={theme.text.primary}>{t('Size:')}</Text>
            </Box>
            <Box>
              <Text>
                {t('{{count}} bytes', { count: String(resource.size) })}
              </Text>
            </Box>
          </Box>
        )}
      </Box>

      {/* 资源描述 */}
      {resource.description && (
        <Box flexDirection="column">
          <Text color={theme.text.primary} bold>
            {t('Description')}:
          </Text>
          <Text wrap="wrap">{resource.description}</Text>
        </Box>
      )}

      {/* 如何引用：告诉用户在对话里输入 @server:uri 即可注入内容 */}
      <Box flexDirection="column">
        <Text color={theme.text.primary} bold>
          {t('Reference in chat')}:
        </Text>
        <Text color={theme.text.accent}>
          @{buildMcpResourceRef(resource.serverName, resource.uri)}
        </Text>
      </Box>
    </Box>
  );
};

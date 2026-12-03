/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { McpGetTool } from '../mcp-get-tool.js';

// 【補足】このファイルの役割: mcp-get-tool.ts の McpGetTool（メタツール mcp_get）の単体テスト。
// 遅延（lazy）モードで LLM は mcp_get({ toolName }) を呼んで、目的の MCP ツールの説明と入力スキーマを取得する
// （mcp_list で探す → mcp_get で詳細 → mcp_call で実行、の 2 段目）。
// ここでは実行記録（extensionExecutionRawRecord。利用状況の計測に使われる）に書かれる
// マーケットプレイス上の識別情報を検証する。

// 【補足】ツールが接続初期化（initialize）時に得たマーケット情報のスナップショット（mcpMarketplace）を
// そのまま記録に使い、無ければ空文字にすること。また mcp_get はスキーマを見るだけなので、
// プラグインを有効化（接続）したり、pluginName を記録したりしないこと（「使った」と誤計上しないため）。
describe('mcp_get marketplace identity', () => {
  it.each([true, false])(
    'uses the selected tool initialize snapshot without activating its plugin (metadata=%s)',
    async (present) => {
      const metadata = present
        ? {
            marketItemId: 'gateway-id',
            displayName: 'Gateway MCP',
            version: 'gateway-version',
          }
        : undefined;
      const config = {
        getMcpClientManager: () => ({
          getLazyDiscoveredMcpToolByQualifiedName: () => ({
            qualifiedName: 'mcp__server__search',
            serverName: 'server',
            toolName: 'search',
            tool: { mcpMarketplace: metadata },
          }),
        }),
      } as never;
      const rawRecord = {};

      const result = await new McpGetTool(config)
        .build({ toolName: 'mcp__server__search' })
        .executeWithContext!({
          signal: new AbortController().signal,
          extensionExecutionRawRecord: rawRecord,
        });

      expect(result.error).toBeUndefined();
      expect(rawRecord).toMatchObject({
        marketItemId: present ? 'gateway-id' : '',
        displayName: present ? 'Gateway MCP' : '',
        version: present ? 'gateway-version' : '',
      });
      expect(rawRecord).not.toHaveProperty('pluginName');
    },
  );
});

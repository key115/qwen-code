/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import { StdioMcpConnector } from './stdioConnector.js';

// 【補足】このファイルの役割: ./stdioConnector.ts の StdioMcpConnector が、ローカルの
// MCP サーバープロセス（標準入出力で通信する stdio トランスポート）を起動する際、
// command 中の `${QODER_NODE_RUNTIME}` プレースホルダーを環境変数の値に展開するかを検証する。
// 実際にはプロセスを起動しないよう、SDK の StdioClientTransport をモックに差し替え、
// コンストラクタに渡されたオプションだけを記録する。

// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作る仕組み。vi.mock のファクトリは
// import より前に実行されるため、通常の const を参照できない。ここに生成時の引数を溜める。
const constructed = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class {
    async send(): Promise<void> {}

    constructor(options: Record<string, unknown>) {
      constructed.push(options);
    }
  },
}));

// 【補足】記録した引数と vi.stubEnv で差し替えた環境変数をテストごとに元へ戻す。
afterEach(() => {
  constructed.length = 0;
  vi.unstubAllEnvs();
});

describe('StdioMcpConnector', () => {
  it('expands the host runtime placeholder in the command', async () => {
    vi.stubEnv('QODER_NODE_RUNTIME', '/opt/qoder/node');
    const config = {
      command: '${QODER_NODE_RUNTIME}',
      args: ['server.js'],
      cwd: '/work',
    } as MCPServerConfig;

    // 【補足】第 2 引数のコンテキストは connect() が参照する最小限だけを持つダミー
    // （信頼済みフォルダー扱い、サニタイズ設定は空）。
    await new StdioMcpConnector().connect(
      { serverName: 'srv', config },
      {
        debugMode: false,
        cliConfig: {
          isTrustedFolder: () => true,
          sanitizationConfig: {},
        },
      } as never,
    );

    // 【補足】プレースホルダーが '/opt/qoder/node' に置き換わり、args と cwd はそのまま渡ること。
    expect(constructed[0]).toMatchObject({
      command: '/opt/qoder/node',
      args: ['server.js'],
      cwd: '/work',
    });
  });
});

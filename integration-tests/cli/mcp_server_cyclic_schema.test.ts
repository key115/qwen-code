/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * This test verifies we can provide MCP tools with recursive input schemas
 * (in JSON, using the $ref keyword) and both the GenAI SDK and the Gemini
 * API calls succeed. Note that prior to
 * https://github.com/googleapis/js-genai/commit/36f6350705ecafc47eaea3f3eecbcc69512edab7#diff-fdde9372aec859322b7c5a5efe467e0ad25a57210c7229724586ee90ea4f5a30
 * the Gemini API call would fail for such tools because the schema was
 * passed not as a JSON string but using the Gemini API's tool parameter
 * schema object which has stricter typing and recursion restrictions.
 * If this test fails, it's likely because either the GenAI SDK or Gemini API
 * has become more restrictive about the type of tool parameter schemas that
 * are accepted. If this occurs: Qwen Code previously attempted to detect
 * such tools and proactively remove them from the set of tools provided in
 * the Gemini API call (as FunctionDeclaration objects). It may be appropriate
 * to resurrect that behavior but note that it's difficult to keep the
 * GCLI filters in sync with the Gemini API restrictions and behavior.
 *
 * 日本語
 * このテストは、再帰的な入力スキーマ（JSON の $ref キーワードを使用）を持つ MCP ツールを提供しても、
 * GenAI SDK と Gemini API の呼び出しの両方が成功することを確認する。なお
 * https://github.com/googleapis/js-genai/commit/36f6350705ecafc47eaea3f3eecbcc69512edab7#diff-fdde9372aec859322b7c5a5efe467e0ad25a57210c7229724586ee90ea4f5a30
 * より前は、スキーマが JSON 文字列ではなく Gemini API のツールパラメータースキーマオブジェクト
 * （型付けと再帰の制約がより厳しい）として渡されていたため、このようなツールでは Gemini API 呼び出しが失敗していた。
 * このテストが失敗した場合、GenAI SDK か Gemini API のどちらかが受け付けるツールパラメータースキーマの種類について
 * より厳しくなった可能性が高い。その場合: Qwen Code は以前、このようなツールを検出して、Gemini API 呼び出しに渡す
 * ツール集合（FunctionDeclaration オブジェクト）から事前に除外しようとしていた。その挙動を復活させるのが
 * 適切かもしれないが、GCLI（Gemini CLI）側のフィルターを Gemini API の制約・挙動と同期させ続けるのは難しい点に注意。
 *
 * 【補足】このファイルの役割: 上記の回帰テスト。テスト内で依存ライブラリ無しの最小 MCP サーバー（stdio 上の JSON-RPC）を
 * 生成し、`#/properties/data/items` を自己参照する循環スキーマのツールを公開させる。
 * `qwen mcp list` にサーバーが表示されること、およびそのツールを含めたモデル呼び出し（rig.run）が例外にならないことを確認する。
 * 【注意: 実装との差異】説明は Gemini API を前提としているが、実際の接続先は実行環境で設定されたモデル（プロバイダー）になる。
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { TestRig } from '../test-helper.js';

// Create a minimal MCP server that doesn't require external dependencies
// This implements the MCP protocol directly using Node.js built-ins
//
// 日本語
// 外部依存を必要としない最小限の MCP サーバーを作成する。
// Node.js の組み込みモジュールだけで MCP プロトコルを直接実装している。
// 【補足】以下はテンプレートリテラル（文字列）で、テストディレクトリに mcp-server.cjs として書き出して実行される。
// 中身: 標準入力から 1 行 1 JSON の JSON-RPC メッセージを読み、initialize と tools/list に応答する。
// tools/list は循環参照（$ref）を含む inputSchema を持つツール tool_with_cyclic_schema を返す。
// 文字列内の `\`` や `\${` は、外側のテンプレートリテラルを終わらせない・展開させないためのエスケープ。
const serverScript = `#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

const readline = require('readline');
const fs = require('fs');

// Debug logging to stderr (only when MCP_DEBUG or VERBOSE is set)
const debugEnabled = process.env['MCP_DEBUG'] === 'true' || process.env['VERBOSE'] === 'true';
function debug(msg) {
  if (debugEnabled) {
    fs.writeSync(2, \`[MCP-DEBUG] \${msg}\\n\`);
  }
}

debug('MCP server starting...');

// Simple JSON-RPC implementation for MCP
class SimpleJSONRPC {
  constructor() {
    this.handlers = new Map();
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: false
    });

    this.rl.on('line', (line) => {
      debug(\`Received line: \${line}\`);
      try {
        const message = JSON.parse(line);
        debug(\`Parsed message: \${JSON.stringify(message)}\`);
        this.handleMessage(message);
      } catch (e) {
        debug(\`Parse error: \${e.message}\`);
      }
    });
  }

  send(message) {
    const msgStr = JSON.stringify(message);
    debug(\`Sending message: \${msgStr}\`);
    process.stdout.write(msgStr + '\\n');
  }

  async handleMessage(message) {
    if (message.method && this.handlers.has(message.method)) {
      try {
        const result = await this.handlers.get(message.method)(message.params || {});
        if (message.id !== undefined) {
          this.send({
            jsonrpc: '2.0',
            id: message.id,
            result
          });
        }
      } catch (error) {
        if (message.id !== undefined) {
          this.send({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32603,
              message: error.message
            }
          });
        }
      }
    } else if (message.id !== undefined) {
      this.send({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: -32601,
          message: 'Method not found'
        }
      });
    }
  }

  on(method, handler) {
    this.handlers.set(method, handler);
  }
}

// Create MCP server
const rpc = new SimpleJSONRPC();

// Handle initialize
rpc.on('initialize', async (params) => {
  debug('Handling initialize request');
  return {
    protocolVersion: '2024-11-05',
    capabilities: {
      tools: {}
    },
    serverInfo: {
      name: 'cyclic-schema-server',
      version: '1.0.0'
    }
  };
});

// Handle tools/list
rpc.on('tools/list', async () => {
  debug('Handling tools/list request');
  return {
    tools: [{
      name: 'tool_with_cyclic_schema',
      inputSchema: {
        type: 'object',
        properties: {
          data: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                child: { $ref: '#/properties/data/items' },
              },
            },
          },
        },
      }
    }]
  };
});

// Send initialization notification
rpc.send({
  jsonrpc: '2.0',
  method: 'initialized'
});
`;

describe('mcp server with cyclic tool schema is detected', () => {
  // 【補足】このスイートでは 1 つの TestRig を 2 つのテストで共有し、beforeAll で一度だけ準備する。
  const rig = new TestRig();

  beforeAll(async () => {
    // Setup test directory with MCP server configuration
    // 日本語: MCP サーバーの設定を含むテストディレクトリを準備する（プロジェクト設定の mcpServers に登録）
    await rig.setup('cyclic-schema-mcp-server', {
      settings: {
        mcpServers: {
          'cyclic-schema-server': {
            command: 'node',
            args: ['mcp-server.cjs'],
          },
        },
      },
    });

    // Create server script in the test directory
    // 日本語: テストディレクトリにサーバースクリプトを作成する
    const testServerPath = join(rig.testDir!, 'mcp-server.cjs');
    writeFileSync(testServerPath, serverScript);

    // Make the script executable (though running with 'node' should work anyway)
    // 日本語: スクリプトに実行権限を付ける（もっとも 'node' で起動するので無くても動くはず）
    // 【補足】`await import('node:fs')` は動的 import（実行時にモジュールを読み込む ESM の構文）。
    if (process.platform !== 'win32') {
      const { chmodSync } = await import('node:fs');
      chmodSync(testServerPath, 0o755);
    }
  });

  it('mcp tool with cyclic schema should be accessible', async () => {
    // 【補足】`qwen mcp list` サブコマンドの出力に、循環スキーマを持つサーバーが表示されることを確認する。
    const mcp_list_output = await rig.runCommand(['mcp', 'list']);

    // Verify the cyclic schema server is configured
    // 日本語: 循環スキーマのサーバーが設定されていることを確認する
    expect(mcp_list_output).toContain('cyclic-schema-server');
  });

  // 【補足】循環スキーマのツールがツール一覧に含まれた状態でモデルを呼び出しても、rig.run() が例外にならない
  // （＝ CLI が 0 で終了する）ことだけを確認する。
  it('gemini api call should be successful with cyclic mcp tool schema', async () => {
    // Run any command and verify that we get a non-error response from
    // the Gemini API.
    // 日本語: 任意のコマンドを実行し、Gemini API からエラーでない応答が返ることを確認する。
    await rig.run('hello');
  });
});

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * This test verifies MCP (Model Context Protocol) server integration.
 * It uses a minimal MCP server implementation that doesn't require
 * external dependencies, making it compatible with Docker sandbox mode.
 *
 * 日本語
 * このテストは MCP（Model Context Protocol）サーバー連携を検証する。
 * 外部依存を必要としない最小限の MCP サーバー実装を使うため、Docker サンドボックスモードでも動作する。
 *
 * 【補足】このファイルの役割: 設定（settings.json の mcpServers）に登録した stdio 型 MCP サーバーを
 * CLI が起動し、そのツール（get_integration_token）をモデルが呼び出して結果を出力に含めるまでの
 * 一連の流れを、実 CLI を起動して確認する統合テスト。MCP クライアント側の実装は
 * packages/core/src/tools/mcp-client.ts 周辺、承認（approval）管理は packages/cli/src/config/mcpApprovals.ts。
 */

import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import { TestRig, validateModelOutput } from '../test-helper.js';
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { hashMcpServerConfig } from '@qwen-code/qwen-code-core';

// Create a minimal MCP server that doesn't require external dependencies
// This implements the MCP protocol directly using Node.js built-ins
// 日本語
// 外部依存を必要としない最小限の MCP サーバーを作成する。
// Node.js の組み込みモジュールだけで MCP プロトコルを直接実装している。
// 【補足】実際のサーバースクリプトは下の serverScript（テンプレートリテラル＝文字列）で、
// beforeAll で mcp-server.cjs として一時ディレクトリに書き出される。stdin/stdout で 1 行 1 メッセージの
// JSON-RPC 2.0 をやり取りし、initialize / tools/list / tools/call の 3 メソッドだけを実装している。
// INTEGRATION_TOKEN はモデルが推測できないランダム風の値で、出力に含まれていれば実際にツールを呼んだ証拠になる。
// 文字列内の英語コメントは実行時の値の一部なので訳を書き加えていない。
const INTEGRATION_TOKEN = 'qwen-mcp-tool-token-7f31d0';
const additionServerConfig = {
  command: 'node',
  args: ['mcp-server.cjs'],
};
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
      name: 'addition-server',
      version: '1.0.0'
    }
  };
});

const INTEGRATION_TOKEN = ${JSON.stringify(INTEGRATION_TOKEN)};

// Handle tools/list
rpc.on('tools/list', async () => {
  debug('Handling tools/list request');
  return {
    tools: [{
      name: 'get_integration_token',
      description: 'Return the integration-test token',
      inputSchema: {
        type: 'object',
        properties: {}
      }
    }]
  };
});

// Handle tools/call
rpc.on('tools/call', async (params) => {
  debug(\`Handling tools/call request for tool: \${params.name}\`);
  if (params.name === 'get_integration_token') {
    return {
      content: [{
        type: 'text',
        text: INTEGRATION_TOKEN
      }]
    };
  }
  throw new Error('Unknown tool: ' + params.name);
});

// Send initialization notification
rpc.send({
  jsonrpc: '2.0',
  method: 'initialized'
});
`;

describe('simple-mcp-server', () => {
  const rig = new TestRig();
  let previousLegacyMcpBlocking: string | undefined;
  let previousMcpApprovalsPath: string | undefined;

  beforeAll(async () => {
    // Force the pre-#3994 synchronous MCP discovery path: under progressive
    // MCP availability the spawned CLI's first non-interactive `--prompt`
    // request fires without the MCP `add` tool wired into the model's tool
    // surface, so the model answers `15` directly and `foundToolCall` stays
    // false. Remove once QwenLM/qwen-code#4163 is fixed.
    // 日本語
    // #3994 以前の同期的な MCP ディスカバリー経路を強制する。プログレッシブな MCP 利用可能化
    // （progressive MCP availability）の下では、起動された CLI の最初の非対話 `--prompt` リクエストが、
    // MCP の `add` ツールがモデルのツール一覧に組み込まれる前に送られてしまい、モデルが `15` と直接答えて
    // `foundToolCall` が false のままになる。QwenLM/qwen-code#4163 が修正されたら削除すること。
    // 【補足】【注意: 実装との差異】現在このテストのツールは `add` ではなく get_integration_token で、
    // 期待値も `15` ではなく INTEGRATION_TOKEN。コメントは旧版（足し算サーバー）時代の説明が残ったもの。
    // 環境変数は子プロセス（CLI）に引き継がれるため、process.env を書き換えて afterAll で元に戻している。
    previousLegacyMcpBlocking = process.env['QWEN_CODE_LEGACY_MCP_BLOCKING'];
    process.env['QWEN_CODE_LEGACY_MCP_BLOCKING'] = '1';

    // Setup test directory with MCP server configuration
    // MCP サーバー設定を含むテストディレクトリをセットアップする
    await rig.setup('simple-mcp-server', {
      settings: {
        mcpServers: {
          'addition-server': additionServerConfig,
        },
      },
    });

    // 【補足】MCP サーバーはプロジェクト設定から起動される前にユーザーの承認が必要。ここでは承認ファイル
    // （mcpApprovals.json）を事前に書き出し、サーバー設定のハッシュ（hashMcpServerConfig）を「承認済み」として
    // 登録しておく。設定内容が変わるとハッシュが一致せず再承認が必要になる仕組み。
    // 承認ファイルの場所は QWEN_CODE_MCP_APPROVALS_PATH で一時ディレクトリに向け、実ユーザーの環境を汚さない。
    previousMcpApprovalsPath = process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
    const approvalsPath = join(rig.testDir!, '.qwen', 'mcpApprovals.json');
    process.env['QWEN_CODE_MCP_APPROVALS_PATH'] = approvalsPath;
    writeFileSync(
      approvalsPath,
      JSON.stringify(
        {
          [resolve(rig.testDir!)]: {
            'addition-server': {
              hash: hashMcpServerConfig(additionServerConfig),
              status: 'approved',
            },
          },
        },
        null,
        2,
      ),
    );

    // Create server script in the test directory
    // テストディレクトリにサーバースクリプトを作成する
    const testServerPath = join(rig.testDir!, 'mcp-server.cjs');
    writeFileSync(testServerPath, serverScript);

    // Make the script executable (though running with 'node' should work anyway)
    // スクリプトに実行権限を付与する（ただし 'node' 経由で実行するので無くても動くはず）
    if (process.platform !== 'win32') {
      const { chmodSync } = await import('node:fs');
      chmodSync(testServerPath, 0o755);
    }

    // Poll for script for up to 5s
    // スクリプトが用意できるまで最大 5 秒ポーリングする
    const { accessSync, constants } = await import('node:fs');
    const isReady = await rig.poll(
      () => {
        try {
          accessSync(testServerPath, constants.F_OK);
          return true;
        } catch {
          return false;
        }
      },
      5000, // Max wait 5 seconds （最大 5 秒待つ）
      100, // Poll every 100ms （100ms ごとにポーリングする）
    );

    if (!isReady) {
      throw new Error('MCP server script was not ready in time.');
    }
  });

  // 【補足】beforeAll で書き換えた環境変数を元の値に戻す（未設定だった場合は delete で削除）。
  afterAll(() => {
    if (previousLegacyMcpBlocking === undefined) {
      delete process.env['QWEN_CODE_LEGACY_MCP_BLOCKING'];
    } else {
      process.env['QWEN_CODE_LEGACY_MCP_BLOCKING'] = previousLegacyMcpBlocking;
    }

    if (previousMcpApprovalsPath === undefined) {
      delete process.env['QWEN_CODE_MCP_APPROVALS_PATH'];
    } else {
      process.env['QWEN_CODE_MCP_APPROVALS_PATH'] = previousMcpApprovalsPath;
    }
  });

  it('should call an MCP tool and return its result', async () => {
    // Test directory is already set up in before hook
    // Just run the command - MCP server config is in settings.json
    // 日本語
    // テストディレクトリは before フックで既にセットアップ済み。
    // コマンドを実行するだけでよい（MCP サーバーの設定は settings.json にある）。
    // 【補足】MCP ツールの名前は `mcp__<サーバー名>__<ツール名>` 形式に変換されてモデルへ公開される。
    // waitForToolCall はテレメトリログからツール呼び出しを探すヘルパー（integration-tests/test-helper.ts）。
    const output = await rig.run(
      'Use the get_integration_token tool and print the returned token. Do not guess it.',
    );

    const foundToolCall = await rig.waitForToolCall(
      'mcp__addition-server__get_integration_token',
    );

    expect(
      foundToolCall,
      'Expected to find a get_integration_token tool call',
    ).toBeTruthy();

    // Validate model output - will throw if no output, fail if missing expected content
    // モデル出力を検証する（出力が無ければ例外、期待内容が無ければ失敗）
    validateModelOutput(output, INTEGRATION_TOKEN, 'MCP server test');
    expect(
      output.includes(INTEGRATION_TOKEN),
      'Expected output to contain the MCP tool token',
    ).toBeTruthy();
  });
});

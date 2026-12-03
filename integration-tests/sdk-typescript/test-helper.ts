/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SDK E2E Test Helper
 * Provides utilities for SDK e2e tests including test isolation,
 * file management, MCP server setup, and common test utilities.
 *
 * 日本語
 * SDK の E2E テスト用ヘルパー。
 * テストの隔離、ファイル管理、MCP サーバーの準備、共通のテストユーティリティを提供する。
 */

// 【補足】このファイルの役割: integration-tests/sdk-typescript/*.test.ts（single-turn, tool-control,
// session-id, subagents など）が共通で使うユーティリティ集。主な機能:
// 1. SDKTestHelper: テストごとに専用の作業ディレクトリと .qwen/settings.json を作る（テスト間の隔離）。
// 2. createMCPServer: stdio で動く小さな MCP サーバー（足し算・掛け算）のスクリプトを書き出す。
// 3. findToolCalls / findToolResults など: SDK の query() が返すメッセージ列から、
//    ツール呼び出し（tool_use）や結果（tool_result）を探す関数。
// 4. createStreamingInput など: マルチターン用の AsyncIterable 入力を作る関数。
// 5. createSharedTestOptions: 実行する CLI バンドルのパス（TEST_CLI_PATH）を query() のオプションに入れる。
// 環境変数 E2E_TEST_FILE_DIR / TEST_CLI_PATH は integration-tests/globalSetup.ts が設定する。

import { mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import type {
  SDKMessage,
  SDKAssistantMessage,
  SDKSystemMessage,
  SDKUserMessage,
  ContentBlock,
  TextBlock,
  ToolUseBlock,
} from '@qwen-code/sdk';
import {
  isSDKAssistantMessage,
  isSDKSystemMessage,
  isSDKResultMessage,
} from '@qwen-code/sdk';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';

// ============================================================================
// Core Test Helper Class
// ============================================================================
// 中核となるテストヘルパークラス

// 【補足】SDKTestHelper.setup() に渡すオプション。各テストが CLI の設定を変えたいときに使う。
export interface SDKTestHelperOptions {
  /**
   * Optional settings for .qwen/settings.json
   *
   * 日本語
   * .qwen/settings.json に書き込む任意の設定。
   * 【補足】ここで渡した値に、telemetry 無効化・memory の既定値・chatRecording などが上書き合成される。
   */
  settings?: Record<string, unknown>;
  /**
   * Whether to create .qwen/settings.json
   *
   * 日本語
   * .qwen/settings.json を作成するかどうか（false を明示したときだけ作らない）。
   */
  createQwenConfig?: boolean;
  /**
   * Whether to enable chat recording for this test.
   * - Set to `true` to enable recording (needed for session-id duplicate detection tests)
   * - Set to `false` or leave undefined to disable recording (default for most tests)
   * This sets chatRecording in general settings.
   *
   * 日本語
   * このテストで会話記録（chat recording）を有効にするかどうか。
   * - `true`: 記録を有効にする（session-id の重複検出テストで必要）
   * - `false` または未指定: 記録を無効にする（ほとんどのテストの既定）
   * settings の general.chatRecording に反映される。
   */
  chatRecording?: boolean;
}

/**
 * Helper class for SDK E2E tests
 * Provides isolated test environments for each test case
 *
 * 日本語
 * SDK の E2E テスト用ヘルパークラス。
 * テストケースごとに隔離されたテスト環境（作業ディレクトリ）を用意する。
 * 【補足】典型的な使い方: beforeEach で `helper = new SDKTestHelper(); testDir = await helper.setup('名前')`、
 * query() の options.cwd に testDir を渡し、afterEach で helper.cleanup() を呼ぶ。
 */
export class SDKTestHelper {
  testDir: string | null = null;
  testName?: string;
  private baseDir: string;

  constructor() {
    this.baseDir = process.env['E2E_TEST_FILE_DIR']!;
    if (!this.baseDir) {
      throw new Error('E2E_TEST_FILE_DIR environment variable not set');
    }
  }

  // 【補足】baseDir は globalSetup が作る、テスト実行全体の出力ルート（E2E_TEST_FILE_DIR）。
  // 未設定なら globalSetup を経ずに実行されているので、即座に分かりやすいエラーで止める。

  /**
   * Setup an isolated test directory for a specific test
   *
   * 日本語
   * 特定のテスト用に、隔離されたテストディレクトリを用意する。
   * 【補足】処理の流れ:
   * 1. テスト名をディレクトリ名に使える形に整形し、baseDir 配下にパスを決める。
   * 2. 既存ディレクトリを一度消して作り直す（前のケースの残骸を消す）。
   * 3. createQwenConfig !== false なら .qwen/settings.json を書き出す（CLI はこれを cwd から読む）。
   * 戻り値の testDir を query() の cwd に渡すことで、CLI がこのディレクトリ内で動く。
   */
  async setup(
    testName: string,
    options: SDKTestHelperOptions = {},
  ): Promise<string> {
    this.testName = testName;
    const sanitizedName = this.sanitizeTestName(testName);
    this.testDir = join(this.baseDir, sanitizedName);

    // Suites call setup() from beforeEach with a fixed name, so every case in a
    // file lands in this same directory — and cleanup() below keeps it whenever
    // KEEP_OUTPUT is set, which CI always sets. Without this reset one case's
    // files stay visible to the next: a `.env` written by an earlier case made a
    // later write fail the prior-read check instead of the permission check it
    // was asserting, so the suite passed locally and failed only in CI.
    //
    // 日本語
    // 各スイートは beforeEach から固定名で setup() を呼ぶため、同じファイル内の全ケースが
    // このディレクトリを共有する。しかも後述の cleanup() は KEEP_OUTPUT が設定されていると
    // ディレクトリを残し、CI では常に設定されている。ここでリセットしないと、あるケースのファイルが
    // 次のケースから見えてしまう。実際、前のケースが書いた `.env` のせいで、後のケースの書き込みが
    // 本来検証したかった権限チェックではなく「事前に読んだか（prior-read）」チェックで失敗し、
    // ローカルでは通るのに CI でだけ落ちるという問題が起きた。
    await rm(this.testDir, { recursive: true, force: true });
    await mkdir(this.testDir, { recursive: true });

    // Optionally create .qwen/settings.json for CLI configuration
    // 必要に応じて CLI 設定用の .qwen/settings.json を作成する
    if (options.createQwenConfig !== false) {
      const qwenDir = join(this.testDir, '.qwen');
      await mkdir(qwenDir, { recursive: true });

      // 【補足】general / memory はネストしたオブジェクトなので、テスト側の値を取り出しておき、
      // 下で既定値とキー単位でマージする（スプレッドの浅いコピーだけだと丸ごと上書きされるため）。
      const optionsSettings = options.settings ?? {};
      const generalSettings =
        typeof optionsSettings['general'] === 'object' &&
        optionsSettings['general'] !== null
          ? (optionsSettings['general'] as Record<string, unknown>)
          : {};

      const memorySettings =
        typeof optionsSettings['memory'] === 'object' &&
        optionsSettings['memory'] !== null
          ? (optionsSettings['memory'] as Record<string, unknown>)
          : {};

      const settings = {
        ...optionsSettings,
        // Per-key merge: a suite opting back into one flag keeps the other
        // off.
        // キー単位でマージする: スイートが一方のフラグだけ有効に戻しても、もう一方は無効のまま保たれる。
        memory: { ...E2E_MEMORY_SETTINGS_DEFAULTS, ...memorySettings },
        telemetry: {
          enabled: false, // SDK tests don't need telemetry （SDK テストにテレメトリーは不要）
        },
        general: {
          ...generalSettings,
          // Default to disabling chat recording unless explicitly enabled
          // 明示的に有効化されない限り、会話記録は無効にする
          // 【補足】`...(条件 ? {...} : {})` は「条件が真のときだけプロパティを足す」TS/JS の定番イディオム。
          ...(options.chatRecording !== true ? { chatRecording: false } : {}),
        },
      };

      await writeFile(
        join(qwenDir, 'settings.json'),
        JSON.stringify(settings, null, 2),
        'utf-8',
      );
    }

    return this.testDir;
  }

  /**
   * Create a file in the test directory
   *
   * 日本語
   * テストディレクトリ内にファイルを作成する（戻り値は絶対パス）。
   * 【補足】Read/Edit ツールのテストで、モデルに読ませる・編集させる対象ファイルを用意するのに使う。
   */
  async createFile(fileName: string, content: string): Promise<string> {
    if (!this.testDir) {
      throw new Error('Test directory not initialized. Call setup() first.');
    }
    const filePath = join(this.testDir, fileName);
    // Ensure parent directories exist before writing the file
    // 書き込む前に親ディレクトリが存在するようにする（'a/b/c.txt' のような入れ子パスに対応）
    const parentDir = dirname(filePath);
    await mkdir(parentDir, { recursive: true });
    await writeFile(filePath, content, 'utf-8');
    return filePath;
  }

  /**
   * Read a file from the test directory
   *
   * 日本語
   * テストディレクトリ内のファイルを読み込む。
   * 【補足】モデルが Write/Edit ツールで実際にファイルを変更したかを検証するのに使う。
   */
  async readFile(fileName: string): Promise<string> {
    if (!this.testDir) {
      throw new Error('Test directory not initialized. Call setup() first.');
    }
    const filePath = join(this.testDir, fileName);
    return await readFile(filePath, 'utf-8');
  }

  /**
   * Create a subdirectory in the test directory
   *
   * 日本語
   * テストディレクトリ内にサブディレクトリを作成する。
   */
  async mkdir(dirName: string): Promise<string> {
    if (!this.testDir) {
      throw new Error('Test directory not initialized. Call setup() first.');
    }
    const dirPath = join(this.testDir, dirName);
    await mkdir(dirPath, { recursive: true });
    return dirPath;
  }

  /**
   * Check if a file exists in the test directory
   *
   * 日本語
   * テストディレクトリ内にファイルが存在するか確認する。
   * 【補足】権限拒否のテストで「ツールが実行されずファイルが作られていない」ことの確認などに使う。
   */
  fileExists(fileName: string): boolean {
    if (!this.testDir) {
      throw new Error('Test directory not initialized. Call setup() first.');
    }
    const filePath = join(this.testDir, fileName);
    return existsSync(filePath);
  }

  /**
   * Get the full path to a file in the test directory
   *
   * 日本語
   * テストディレクトリ内のファイルの絶対パスを取得する（ファイルは作らない）。
   */
  getPath(fileName: string): string {
    if (!this.testDir) {
      throw new Error('Test directory not initialized. Call setup() first.');
    }
    return join(this.testDir, fileName);
  }

  /**
   * Cleanup test directory
   *
   * 日本語
   * テストディレクトリを後片付けする。
   * 【補足】KEEP_OUTPUT=true のときは調査用に残す（CI では常に残る）。削除失敗はテスト失敗にせず、
   * VERBOSE=true のときだけ警告を出す。
   */
  async cleanup(): Promise<void> {
    if (this.testDir && process.env['KEEP_OUTPUT'] !== 'true') {
      try {
        await rm(this.testDir, { recursive: true, force: true });
      } catch (error) {
        if (process.env['VERBOSE'] === 'true') {
          console.warn('Cleanup warning:', (error as Error).message);
        }
      }
    }
  }

  /**
   * Sanitize test name to create valid directory name
   *
   * 日本語
   * テスト名を、ディレクトリ名として使える文字列に整形する。
   * 【補足】例: 'Tool Control: allowedTools' → 'tool-control-allowedtools'
   * （小文字化 → 英数字以外を '-' に → 連続する '-' を 1 つに → 最大 100 文字）。
   */
  private sanitizeTestName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '-')
      .replace(/-+/g, '-')
      .substring(0, 100); // Limit length （長さを制限）
  }
}

// ============================================================================
// MCP Server Utilities
// ============================================================================
// MCP サーバー関連のユーティリティ

// 【補足】mcpServers 設定（settings.json や query() の options.mcpServers）に渡すコマンド定義。
// CLI はこの command/args で子プロセスを起動し、stdin/stdout 経由で MCP（JSON-RPC）通信する。

export interface MCPServerConfig {
  command: string;
  args: string[];
}

export interface MCPServerResult {
  scriptPath: string;
  config: MCPServerConfig;
}

/**
 * Built-in MCP server template: Math server with add and multiply tools
 *
 * 日本語
 * 組み込みの MCP サーバーテンプレート: add（足し算）と multiply（掛け算）ツールを持つ計算サーバー。
 * 【補足】この定数は「ファイルに書き出す JavaScript ソースそのもの」を持つテンプレートリテラル（文字列）。
 * 中のコメントは文字列の一部なので翻訳を挿入していない（変えると生成されるスクリプトが変わる）。内容の要約:
 * 1. readline で stdin を 1 行ずつ読み、JSON-RPC メッセージとして解釈する（改行区切りの stdio トランスポート）。
 * 2. initialize / tools/list / tools/call の 3 メソッドに応答する。未登録メソッドは -32601、
 *    ハンドラー内の例外は -32603 のエラーで返す。
 * 3. tools/call では a+b または a*b を計算し、MCP の content 形式（type: 'text'）で返す。
 * 4. デバッグログは stdout を汚さないよう stderr（fd 2）に書く。stdout は JSON-RPC 専用のため。
 * `\${...}` や `\\n` とエスケープしているのは、外側のテンプレートリテラルで展開させず、
 * 生成後のスクリプト内でそのまま `${...}` / `\n` として使うため。
 */
const MCP_MATH_SERVER_SCRIPT = `#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Qwen Team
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
      name: 'test-math-server',
      version: '1.0.0'
    }
  };
});

// Handle tools/list
rpc.on('tools/list', async () => {
  debug('Handling tools/list request');
  return {
    tools: [
      {
        name: 'add',
        description: 'Add two numbers together',
        inputSchema: {
          type: 'object',
          properties: {
            a: { type: 'number', description: 'First number' },
            b: { type: 'number', description: 'Second number' }
          },
          required: ['a', 'b']
        }
      },
      {
        name: 'multiply',
        description: 'Multiply two numbers together',
        inputSchema: {
          type: 'object',
          properties: {
            a: { type: 'number', description: 'First number' },
            b: { type: 'number', description: 'Second number' }
          },
          required: ['a', 'b']
        }
      }
    ]
  };
});

// Handle tools/call
rpc.on('tools/call', async (params) => {
  debug(\`Handling tools/call request for tool: \${params.name}\`);
  
  if (params.name === 'add') {
    const { a, b } = params.arguments;
    return {
      content: [{
        type: 'text',
        text: String(a + b)
      }]
    };
  }
  
  if (params.name === 'multiply') {
    const { a, b } = params.arguments;
    return {
      content: [{
        type: 'text',
        text: String(a * b)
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

/**
 * Create an MCP server script in the test directory
 *
 * 日本語
 * テストディレクトリに MCP サーバーのスクリプトを作成する。
 * 【補足】ファイル名は `<serverName>.cjs`。拡張子 .cjs にするのは、スクリプトが CommonJS の require() を
 * 使うため（親の package.json が "type": "module" でも CommonJS として実行される）。
 * 返された config を mcpServers 設定に入れると、CLI が `node <scriptPath>` で起動する。
 * 主な呼び出し元: integration-tests/sdk-typescript/mcp-server.test.ts、tool-control.test.ts。
 * @param helper - SDKTestHelper instance （setup() 済みの SDKTestHelper インスタンス）
 * @param type - Type of MCP server ('math' or provide custom script) （サーバーの種類。'math' か 'custom'）
 * @param serverName - Name of the MCP server (default: 'test-math-server') （MCP サーバー名。ファイル名にも使う）
 * @param customScript - Custom MCP server script (if type is not 'math') （type が 'custom' のときのスクリプト本文）
 * @returns Object with scriptPath and config （スクリプトのパスと、起動コマンド設定を持つオブジェクト）
 */
export async function createMCPServer(
  helper: SDKTestHelper,
  type: 'math' | 'custom' = 'math',
  serverName: string = 'test-math-server',
  customScript?: string,
): Promise<MCPServerResult> {
  if (!helper.testDir) {
    throw new Error('Test directory not initialized. Call setup() first.');
  }

  const script = type === 'math' ? MCP_MATH_SERVER_SCRIPT : customScript;
  if (!script) {
    throw new Error('Custom script required when type is "custom"');
  }

  const scriptPath = join(helper.testDir, `${serverName}.cjs`);
  await writeFile(scriptPath, script, 'utf-8');

  // Make script executable on Unix-like systems
  // Unix 系 OS ではスクリプトに実行権限を付ける（Windows には chmod の概念がないので飛ばす）
  if (process.platform !== 'win32') {
    await chmod(scriptPath, 0o755);
  }

  return {
    scriptPath,
    config: {
      command: 'node',
      args: [scriptPath],
    },
  };
}

// ============================================================================
// Message & Content Utilities
// ============================================================================
// メッセージ・コンテンツ関連のユーティリティ
// 【補足】SDK の query() は SDKMessage の列を返す。主な type:
// - 'system'   : セッション開始時の情報（subtype 'init' に session_id, tools, mcp_servers 等）
// - 'assistant': モデルの応答。message.content は ContentBlock 配列（text / thinking / tool_use）
// - 'user'     : ユーザー発話、またはツール実行結果（content に tool_result ブロック）
// - 'result'   : 1 回のクエリ（ターン）の終了。subtype 'success' やエラー種別を持つ
// 以下の関数は、この列からテストで確認したい要素を取り出す。

/**
 * Extract text from ContentBlock array
 *
 * 日本語
 * ContentBlock 配列からテキストだけを取り出して連結する。
 * 【補足】`(block): block is TextBlock => ...` は型ガード（type predicate）。filter の後の配列が
 * TextBlock[] に絞り込まれるので、map で block.text に型安全にアクセスできる。
 */
export function extractText(content: ContentBlock[]): string {
  return content
    .filter((block): block is TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

/**
 * Collect messages by type
 *
 * 日本語
 * 型ガード関数（predicate）に合うメッセージだけを集める。
 * 【補足】ジェネリクス `<T extends SDKMessage>` により、例えば isSDKAssistantMessage を渡すと
 * 戻り値が SDKAssistantMessage[] として型付けされる（Java の `<T extends X>` と同様の境界付き型）。
 */
export function collectMessagesByType<T extends SDKMessage>(
  messages: SDKMessage[],
  predicate: (msg: SDKMessage) => msg is T,
): T[] {
  return messages.filter(predicate);
}

/**
 * Find tool use blocks in a message
 *
 * 日本語
 * 1 つの assistant メッセージから tool_use ブロック（モデルによるツール呼び出し要求）を探す。
 * toolName を指定すると、そのツール名のものだけに絞る。
 */
export function findToolUseBlocks(
  message: SDKAssistantMessage,
  toolName?: string,
): ToolUseBlock[] {
  const toolUseBlocks = message.message.content.filter(
    (block): block is ToolUseBlock => block.type === 'tool_use',
  );

  if (toolName) {
    return toolUseBlocks.filter((block) => block.name === toolName);
  }

  return toolUseBlocks;
}

/**
 * Extract all assistant text from messages
 *
 * 日本語
 * メッセージ列から、assistant のテキストをすべて取り出して連結する。
 * 【補足】モデルの最終回答に期待する語（例: 数値の計算結果）が含まれるかを確認するのに使う。
 */
export function getAssistantText(messages: SDKMessage[]): string {
  return messages
    .filter(isSDKAssistantMessage)
    .map((msg) => extractText(msg.message.content))
    .join('');
}

/**
 * Find system message with optional subtype filter
 *
 * 日本語
 * system メッセージを探す。subtype（例: 'init'）を指定するとそれに一致するものを返す。
 * 見つからなければ null。
 * 【補足】'init' メッセージには利用可能なツール一覧や session_id が入っており、
 * excludeTools などの設定が CLI に反映されたかを確認するのに使う。
 */
export function findSystemMessage(
  messages: SDKMessage[],
  subtype?: string,
): SDKSystemMessage | null {
  const systemMessages = messages.filter(isSDKSystemMessage);

  if (subtype) {
    return systemMessages.find((msg) => msg.subtype === subtype) || null;
  }

  return systemMessages[0] || null;
}

/**
 * Find all tool calls in messages
 *
 * 日本語
 * メッセージ列全体から、すべてのツール呼び出し（tool_use）を探す。
 * 戻り値の各要素は「どの assistant メッセージに含まれていたか」と「tool_use ブロック」の組。
 * 【補足】「このツールが呼ばれた／呼ばれなかった」を検証する多くのテストの基礎になる関数。
 */
export function findToolCalls(
  messages: SDKMessage[],
  toolName?: string,
): Array<{ message: SDKAssistantMessage; toolUse: ToolUseBlock }> {
  const results: Array<{
    message: SDKAssistantMessage;
    toolUse: ToolUseBlock;
  }> = [];

  for (const message of messages) {
    if (isSDKAssistantMessage(message)) {
      const toolUseBlocks = findToolUseBlocks(message, toolName);
      for (const toolUse of toolUseBlocks) {
        results.push({ message, toolUse });
      }
    }
  }

  return results;
}

/**
 * Find tool result for a specific tool use ID
 *
 * 日本語
 * 指定した tool_use ID に対応するツール実行結果を探す。
 * 【補足】ツールの実行結果は type 'user' のメッセージに tool_result ブロックとして入り、
 * tool_use_id で元の tool_use と対応付けられる。content は文字列の場合と ContentBlock 配列の場合が
 * あるので、どちらでもテキストに正規化して返す。isError は権限拒否やツールエラーで true になる。
 */
export function findToolResult(
  messages: SDKMessage[],
  toolUseId: string,
): { content: string; isError: boolean } | null {
  for (const message of messages) {
    if (message.type === 'user' && 'message' in message) {
      const userMsg = message as SDKUserMessage;
      const content = userMsg.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (
            block.type === 'tool_result' &&
            (block as { tool_use_id?: string }).tool_use_id === toolUseId
          ) {
            const resultBlock = block as {
              content?: string | ContentBlock[];
              is_error?: boolean;
            };
            let resultContent = '';
            if (typeof resultBlock.content === 'string') {
              resultContent = resultBlock.content;
            } else if (Array.isArray(resultBlock.content)) {
              resultContent = resultBlock.content
                .filter((b): b is TextBlock => b.type === 'text')
                .map((b) => b.text)
                .join('');
            }
            return {
              content: resultContent,
              isError: resultBlock.is_error ?? false,
            };
          }
        }
      }
    }
  }
  return null;
}

/**
 * Find all tool results for a specific tool name
 *
 * 日本語
 * 指定したツール名について、すべてのツール実行結果を探す。
 * 【補足】tool_result 自体にはツール名が無いので、先に tool_use を名前で探し、その ID で結果を引く 2 段階方式。
 */
export function findToolResults(
  messages: SDKMessage[],
  toolName: string,
): Array<{ toolUseId: string; content: string; isError: boolean }> {
  const results: Array<{
    toolUseId: string;
    content: string;
    isError: boolean;
  }> = [];

  // First find all tool calls for this tool
  // まず、このツールの呼び出しをすべて探す
  const toolCalls = findToolCalls(messages, toolName);

  // Then find the result for each tool call
  // 次に、各呼び出しに対応する結果を探す（結果が無い呼び出しは含めない）
  for (const { toolUse } of toolCalls) {
    const result = findToolResult(messages, toolUse.id);
    if (result) {
      results.push({
        toolUseId: toolUse.id,
        content: result.content,
        isError: result.isError,
      });
    }
  }

  return results;
}

/**
 * Find all tool result blocks from messages (without requiring tool name)
 *
 * 日本語
 * ツール名を指定せずに、メッセージ列中のすべての tool_result ブロックを集める。
 * 【補足】下の hasAnyToolResults / hasSuccessfulToolResults / hasErrorToolResults の土台。
 */
export function findAllToolResultBlocks(
  messages: SDKMessage[],
): Array<{ toolUseId: string; content: string; isError: boolean }> {
  const results: Array<{
    toolUseId: string;
    content: string;
    isError: boolean;
  }> = [];

  for (const message of messages) {
    if (message.type === 'user' && 'message' in message) {
      const userMsg = message as SDKUserMessage;
      const content = userMsg.message.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result' && 'tool_use_id' in block) {
            const resultBlock = block as {
              tool_use_id: string;
              content?: string | ContentBlock[];
              is_error?: boolean;
            };
            let resultContent = '';
            if (typeof resultBlock.content === 'string') {
              resultContent = resultBlock.content;
            } else if (Array.isArray(resultBlock.content)) {
              resultContent = (resultBlock.content as ContentBlock[])
                .filter((b): b is TextBlock => b.type === 'text')
                .map((b) => b.text)
                .join('');
            }
            results.push({
              toolUseId: resultBlock.tool_use_id,
              content: resultContent,
              isError: resultBlock.is_error ?? false,
            });
          }
        }
      }
    }
  }

  return results;
}

/**
 * Check if any tool results exist in messages
 *
 * 日本語
 * メッセージ列にツール実行結果が 1 つでもあるか確認する。
 */
export function hasAnyToolResults(messages: SDKMessage[]): boolean {
  return findAllToolResultBlocks(messages).length > 0;
}

/**
 * Check if any successful (non-error) tool results exist
 *
 * 日本語
 * 成功した（エラーでない）ツール実行結果が 1 つでもあるか確認する。
 */
export function hasSuccessfulToolResults(messages: SDKMessage[]): boolean {
  return findAllToolResultBlocks(messages).some((r) => !r.isError);
}

/**
 * Check if any error tool results exist
 *
 * 日本語
 * エラーになったツール実行結果が 1 つでもあるか確認する。
 * 【補足】権限拒否（permission denied）されたツールは is_error: true の結果になるので、その検証に使う。
 */
export function hasErrorToolResults(messages: SDKMessage[]): boolean {
  return findAllToolResultBlocks(messages).some((r) => r.isError);
}

// ============================================================================
// Streaming Input Utilities
// ============================================================================
// ストリーミング入力（マルチターン用 AsyncIterable）関連のユーティリティ

// 【補足】createResultWaiter: 「n 番目のターンの result が届いたら次へ進む」という同期をとる小道具。
// 1. 期待する結果数ぶんの Promise を先に作り、それぞれの resolve 関数を保持する。
// 2. 入力ジェネレーター側は waitForResult(n) を await して待つ。
// 3. メッセージを読む側は result メッセージを受け取るたびに notifyResult() を呼び、次の Promise を解決する。
// Java でいうと CountDownLatch を複数並べたものに近い。
// 主な呼び出し元: multi-turn.test.ts、session-id.test.ts など。
export function createResultWaiter(expectedResults: number): {
  waitForResult: (index: number) => Promise<void>;
  notifyResult: () => void;
} {
  const resolvers: Array<() => void> = [];
  const promises = Array.from({ length: expectedResults }, () => {
    return new Promise<void>((resolve) => {
      resolvers.push(resolve);
    });
  });
  let resolvedCount = 0;

  return {
    waitForResult: (index: number) => promises[index],
    notifyResult: () => {
      if (resolvedCount < resolvers.length) {
        resolvers[resolvedCount]?.();
        resolvedCount += 1;
      }
    },
  };
}

/**
 * Create a simple streaming input from an array of message contents
 *
 * 日本語
 * メッセージ本文の配列から、単純なストリーミング入力を作る。
 * 【補足】`async function*` は非同期ジェネレーター。query() の prompt に渡すと、SDK が for await で
 * 1 通ずつ取り出して CLI の stdin へ送る。前のターンの完了は待たず、100ms 間隔で送るだけの簡易版。
 */
export async function* createStreamingInput(
  messageContents: string[],
  sessionId?: string,
): AsyncIterable<SDKUserMessage> {
  // 【補足】session_id 未指定なら乱数 UUID を使う（crypto は Node.js のグローバル Web Crypto API）。
  const sid = sessionId || crypto.randomUUID();

  for (const content of messageContents) {
    yield {
      type: 'user',
      session_id: sid,
      message: {
        role: 'user',
        content: content,
      },
      parent_tool_use_id: null,
    } as SDKUserMessage;

    // Small delay between messages
    // メッセージ間に少し間隔を空ける
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Create a controlled streaming input with pause/resume capability
 *
 * 日本語
 * 一時停止・再開ができる、制御可能なストリーミング入力を作る。
 * 【補足】1 通目はすぐ送り、2 通目以降はテスト側が resume() を呼ぶまで送らない。
 * テストが「前のターンの結果を確認してから次の発話を送る」流れを作るのに使う。
 * resumeAll() は残りをまとめて解放する（テスト失敗時にジェネレーターが待ち続けないようにする用途など）。
 */
export function createControlledStreamingInput(
  messageContents: string[],
  sessionId?: string,
): {
  generator: AsyncIterable<SDKUserMessage>;
  resume: () => void;
  resumeAll: () => void;
} {
  const sid = sessionId || crypto.randomUUID();
  const resumeResolvers: Array<() => void> = [];
  const resumePromises: Array<Promise<void>> = [];

  // Create a resume promise for each message after the first
  // 2 通目以降のメッセージごとに、再開用の Promise を作る
  for (let i = 1; i < messageContents.length; i++) {
    const promise = new Promise<void>((resolve) => {
      resumeResolvers.push(resolve);
    });
    resumePromises.push(promise);
  }

  // 【補足】`(async function* () { ... })()` は即時実行で非同期ジェネレーターのインスタンスを作る書き方。
  // 中身は SDK が値を要求したとき（next() が呼ばれたとき）に初めて実行される（遅延評価）。
  const generator = (async function* () {
    // Yield first message immediately
    // 1 通目はすぐに送る
    yield {
      type: 'user',
      session_id: sid,
      message: {
        role: 'user',
        content: messageContents[0],
      },
      parent_tool_use_id: null,
    } as SDKUserMessage;

    // For subsequent messages, wait for resume
    // 2 通目以降は resume() を待ってから送る（前後に 200ms の余裕を入れて CLI 側の処理を安定させる）
    for (let i = 1; i < messageContents.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      await resumePromises[i - 1];
      await new Promise((resolve) => setTimeout(resolve, 200));

      yield {
        type: 'user',
        session_id: sid,
        message: {
          role: 'user',
          content: messageContents[i],
        },
        parent_tool_use_id: null,
      } as SDKUserMessage;
    }
  })();

  let currentResumeIndex = 0;

  return {
    generator,
    resume: () => {
      if (currentResumeIndex < resumeResolvers.length) {
        resumeResolvers[currentResumeIndex]();
        currentResumeIndex++;
      }
    },
    resumeAll: () => {
      resumeResolvers.forEach((resolve) => resolve());
      currentResumeIndex = resumeResolvers.length;
    },
  };
}

// ============================================================================
// Assertion Utilities
// ============================================================================
// アサーション（検証）用ユーティリティ
// 【補足】expect() ではなく Error を throw する形式なので、失敗時のメッセージに状況（見つかったツール名など）を
// 詳しく含められる。vitest は throw された Error をそのままテスト失敗として扱う。

/**
 * Assert that messages follow expected type sequence
 *
 * 日本語
 * メッセージの type が、期待した順序で始まっていることを検証する。
 * 【補足】先頭から expectedTypes の長さ分だけ比較する（それ以降の余分なメッセージは許容）。
 */
export function assertMessageSequence(
  messages: SDKMessage[],
  expectedTypes: string[],
): void {
  const actualTypes = messages.map((msg) => msg.type);

  if (actualTypes.length < expectedTypes.length) {
    throw new Error(
      `Expected at least ${expectedTypes.length} messages, got ${actualTypes.length}`,
    );
  }

  for (let i = 0; i < expectedTypes.length; i++) {
    if (actualTypes[i] !== expectedTypes[i]) {
      throw new Error(
        `Expected message ${i} to be type '${expectedTypes[i]}', got '${actualTypes[i]}'`,
      );
    }
  }
}

/**
 * Assert that a specific tool was called
 *
 * 日本語
 * 特定のツールが呼び出されたことを検証する。呼ばれていなければ、実際に呼ばれたツール名一覧をエラーに含める。
 */
export function assertToolCalled(
  messages: SDKMessage[],
  toolName: string,
): void {
  const toolCalls = findToolCalls(messages, toolName);

  if (toolCalls.length === 0) {
    const allToolCalls = findToolCalls(messages);
    const allToolNames = allToolCalls.map((tc) => tc.toolUse.name);
    throw new Error(
      `Expected tool '${toolName}' to be called. Found tools: ${allToolNames.length > 0 ? allToolNames.join(', ') : 'none'}`,
    );
  }
}

/**
 * Assert that the conversation completed successfully
 *
 * 日本語
 * 会話が正常に完了したことを検証する（最後のメッセージが result で、subtype が 'success'）。
 */
export function assertSuccessfulCompletion(messages: SDKMessage[]): void {
  const lastMessage = messages[messages.length - 1];

  if (!isSDKResultMessage(lastMessage)) {
    throw new Error(
      `Expected last message to be a result message, got '${lastMessage.type}'`,
    );
  }

  if (lastMessage.subtype !== 'success') {
    throw new Error(
      `Expected successful completion, got result subtype '${lastMessage.subtype}'`,
    );
  }
}

/**
 * Wait for a condition to be true with timeout
 *
 * 日本語
 * 条件が真になるまで、タイムアウト付きで待つ。
 * 【補足】interval（既定 100ms）ごとに predicate をポーリングし、timeout（既定 5000ms）を超えたら
 * errorMessage で例外を投げる。predicate は同期・非同期（Promise を返す）のどちらでもよい。
 */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  options: {
    timeout?: number;
    interval?: number;
    errorMessage?: string;
  } = {},
): Promise<void> {
  const {
    timeout = 5000,
    interval = 100,
    errorMessage = 'Condition not met within timeout',
  } = options;

  const startTime = Date.now();

  while (Date.now() - startTime < timeout) {
    const result = await predicate();
    if (result) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }

  throw new Error(errorMessage);
}

// ============================================================================
// Debug and Validation Utilities
// ============================================================================
// デバッグ・出力検証用ユーティリティ

/**
 * Validate model output and warn about unexpected content
 * Inspired by integration-tests test-helper
 *
 * 日本語
 * モデルの出力を検証し、期待した内容が無い場合は警告を出す。
 * integration-tests の test-helper を参考にしたもの。
 * 【補足】実モデルの応答は毎回揺れるため、「出力が空」だけを失敗（throw）とし、
 * 期待語の欠落は警告 + false を返すだけにしてテストを不安定にしない設計。
 * 文字列は大文字小文字を無視した部分一致、RegExp は test() で判定する。
 */
export function validateModelOutput(
  result: string,
  expectedContent: string | (string | RegExp)[] | null = null,
  testName = '',
): boolean {
  // First, check if there's any output at all
  // まず、そもそも出力があるかを確認する
  if (!result || result.trim().length === 0) {
    throw new Error('Expected model to return some output');
  }

  // If expectedContent is provided, check for it and warn if missing
  // expectedContent が指定されていれば含まれているか確認し、無ければ警告する
  if (expectedContent) {
    const contents = Array.isArray(expectedContent)
      ? expectedContent
      : [expectedContent];
    const missingContent = contents.filter((content) => {
      if (typeof content === 'string') {
        return !result.toLowerCase().includes(content.toLowerCase());
      } else if (content instanceof RegExp) {
        return !content.test(result);
      }
      return false;
    });

    if (missingContent.length > 0) {
      console.warn(
        `Warning: Model did not include expected content in response: ${missingContent.join(', ')}.`,
        'This is not ideal but not a test failure.',
      );
      console.warn(
        'The tool was called successfully, which is the main requirement.',
      );
      return false;
    } else if (process.env['VERBOSE'] === 'true') {
      console.log(`${testName}: Model output validated successfully.`);
    }
    return true;
  }

  return true;
}

/**
 * Print debug information when tests fail
 *
 * 日本語
 * テスト失敗時のデバッグ情報を出力する。
 * 【補足】メッセージ数・type の並び・assistant テキストの先頭/末尾 500 文字・呼ばれたツール名・
 * 呼び出し側が渡した追加情報（context）を stderr に出す。実モデル相手の E2E は再現が難しいので、
 * 失敗時のログから原因を推測できるようにするためのもの。
 */
export function printDebugInfo(
  messages: SDKMessage[],
  context: Record<string, unknown> = {},
): void {
  console.error('Test failed - Debug info:');
  console.error('Message count:', messages.length);

  // Print message types
  // メッセージの type を出力
  const messageTypes = messages.map((m) => m.type);
  console.error('Message types:', messageTypes.join(', '));

  // Print assistant text
  // assistant のテキストを出力（長い場合は先頭と末尾 500 文字ずつ）
  const assistantText = getAssistantText(messages);
  console.error(
    'Assistant text (first 500 chars):',
    assistantText.substring(0, 500),
  );
  if (assistantText.length > 500) {
    console.error(
      'Assistant text (last 500 chars):',
      assistantText.substring(assistantText.length - 500),
    );
  }

  // Print tool calls
  // ツール呼び出しを出力
  const toolCalls = findToolCalls(messages);
  console.error(
    'Tool calls found:',
    toolCalls.map((tc) => tc.toolUse.name),
  );

  // Print any additional context provided
  // 呼び出し側から渡された追加情報があれば出力
  Object.entries(context).forEach(([key, value]) => {
    console.error(`${key}:`, value);
  });
}

/**
 * Create detailed error message for tool call expectations
 *
 * 日本語
 * 「期待したツール呼び出しが無かった」ときの詳細なエラーメッセージを作る。
 * 【補足】期待ツール名（複数なら 'A or B'）、実際に見つかったツール名、出力の先頭 200 文字を含める。
 */
export function createToolCallErrorMessage(
  expectedTools: string | string[],
  foundTools: string[],
  messages: SDKMessage[],
): string {
  const expectedStr = Array.isArray(expectedTools)
    ? expectedTools.join(' or ')
    : expectedTools;

  const assistantText = getAssistantText(messages);
  const preview = assistantText
    ? assistantText.substring(0, 200) + '...'
    : 'no output';

  return (
    `Expected to find ${expectedStr} tool call(s). ` +
    `Found: ${foundTools.length > 0 ? foundTools.join(', ') : 'none'}. ` +
    `Output preview: ${preview}`
  );
}

// ============================================================================
// Shared Test Options Helper
// ============================================================================
// 共通テストオプションのヘルパー

/**
 * Create shared test options with CLI path
 *
 * 日本語
 * CLI のパスを含む共通テストオプションを作る。
 * 【補足】SDK の query() は内部で qwen CLI を子プロセスとして起動する。pathToQwenExecutable に
 * TEST_CLI_PATH（テスト対象のビルド済みバンドル）を指定することで、グローバルにインストールされた
 * qwen ではなく、このリポジトリでビルドした CLI をテストできる。overrides で他のオプションを追加・上書きする。
 */
export function createSharedTestOptions(
  overrides: Record<string, unknown> = {},
) {
  const TEST_CLI_PATH = process.env['TEST_CLI_PATH'];
  if (!TEST_CLI_PATH) {
    throw new Error('TEST_CLI_PATH environment variable not set');
  }

  return {
    pathToQwenExecutable: TEST_CLI_PATH,
    ...overrides,
  };
}

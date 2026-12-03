/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト用 MCP（Model Context Protocol）サーバーの「設定」を組み立てる型とビルダー。
// ここで作った TestMcpConfig は JSON として書き出され、test-mcp-server-template.mjs が子プロセスとして
// それを読み込み、stdio 経由で本物の MCP サーバーとして振る舞う。
// TestRig（test-rig.ts）の addTestMcpServer() と組み合わせ、外部 API に依存せずツール呼び出しの E2E を検証できる。

/**
 * Response structure for a test tool call.
 *
 * 日本語
 * テスト用ツールを呼び出したときに返すレスポンスの構造（MCP の tools/call の結果形式に合わせている）。
 */
export interface TestToolResponse {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

/**
 * Definition of a test tool.
 *
 * 日本語
 * テスト用ツール 1 つ分の定義。response は呼び出し引数に関係なく常に同じ値が返る（固定応答）。
 */
export interface TestTool {
  name: string;
  description: string;
  /** JSON Schema for input arguments （入力引数の JSON Schema） */
  inputSchema?: Record<string, unknown>;
  response: TestToolResponse;
}

/**
 * Configuration structure for the generic test MCP server template.
 *
 * 日本語
 * 汎用テスト MCP サーバーのテンプレート（test-mcp-server-template.mjs）に渡す設定の構造。
 */
export interface TestMcpConfig {
  name: string;
  version?: string;
  tools: TestTool[];
}

/**
 * Builder to easily configure a Test MCP Server in tests.
 *
 * 日本語
 * テストでテスト用 MCP サーバーを手軽に設定するためのビルダー。
 * 【補足】Java の Builder パターンと同じく、addTool() が `this` を返すのでメソッドチェーンで書ける。
 * 例: new TestMcpServerBuilder('weather').addTool('get_weather', 'Get weather', 'It is rainy').build()
 */
export class TestMcpServerBuilder {
  private config: TestMcpConfig;

  constructor(name: string) {
    this.config = { name, tools: [] };
  }

  /**
   * Adds a tool to the test server configuration.
   *
   * 日本語
   * テストサーバーの設定にツールを 1 つ追加する。
   * 【補足】response に文字列を渡すと、`{ content: [{ type: 'text', text }] }` 形式に自動で包む。
   * `'text' as const` は型を string ではなくリテラル型 'text' に固定するための指定。
   * @param name Tool name（ツール名）
   * @param description Tool description（ツールの説明）
   * @param response The response to return. Can be a string for simple text responses.（返す応答。単純なテキスト応答なら文字列でよい）
   * @param inputSchema Optional JSON Schema for validation/documentation（検証・説明用の任意の JSON Schema）
   */
  addTool(
    name: string,
    description: string,
    response: TestToolResponse | string,
    inputSchema?: Record<string, unknown>,
  ): this {
    const responseObj =
      typeof response === 'string'
        ? { content: [{ type: 'text' as const, text: response }] }
        : response;

    this.config.tools.push({
      name,
      description,
      inputSchema,
      response: responseObj,
    });
    return this;
  }

  build(): TestMcpConfig {
    return this.config;
  }
}

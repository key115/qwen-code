/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool definition helper for SDK-embedded MCP servers
 */
/**
 * 日本語
 * SDK 内に埋め込む MCP サーバー用のツール定義ヘルパー。
 *
 * 【補足】このファイルの役割: tool() 関数で「名前・説明・Zod スキーマ・ハンドラー」をまとめ、
 * スキーマから引数の型を自動推論させる。createSdkMcpServer.ts がこの定義を受け取って登録する。
 * 前半の型定義はすべて「Zod スキーマ → ハンドラー引数の型」を計算するための型レベルの処理。
 * 【注意】このファイル（src/mcp/）は src/daemon-mcp/tool.ts と同内容のコピー。公開 API
 * （index.ts の `export { tool }`）は daemon-mcp 側を使う。こちらは同ディレクトリの
 * createSdkMcpServer.ts と test/unit/mcp-tool-schema.test.ts から import される。
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

// 【補足】以下は型レベルの計算（実行時には消える）。Java のジェネリクスより強力で、
// 型そのものを条件分岐・マッピングできる。
// - ToolSchemaField: Zod のフィールド 1 つ。Standard Schema の '~standard' を持ち、
//   Zod v4（_zod）または v3（_def / _output）のどちらかの形を持つもの（`&` は交差型、`|` はユニオン型）。
// - ToolFieldOutput: そのフィールドを parse した後の出力型。
// - OptionalToolKeys: 出力型に undefined を含む（= .optional() 等）キーだけを取り出す。
//   `undefined extends X ? Key : never` は条件型（conditional type）。
// - ToolArgs: 必須キーは通常プロパティ、任意キーは `?:` にしたオブジェクト型を組み立てる。
//   例: { a: z.number(), b: z.string().optional() } → { a: number } & { b?: string }
type ToolSchemaField = {
  readonly '~standard': {
    readonly types?: { readonly output: unknown } | undefined;
  };
} & (
  | { readonly _zod: unknown }
  | { readonly _def: unknown; readonly _output: unknown }
);
type ToolSchema = Record<string, ToolSchemaField>;
type ToolFieldOutput<Field extends ToolSchemaField> = NonNullable<
  Field['~standard']['types']
>['output'];
type OptionalToolKeys<Schema extends ToolSchema> = {
  [Key in keyof Schema]: undefined extends ToolFieldOutput<Schema[Key]>
    ? Key
    : never;
}[keyof Schema];
type ToolArgs<Schema extends ToolSchema> = {
  [Key in Exclude<keyof Schema, OptionalToolKeys<Schema>>]: ToolFieldOutput<
    Schema[Key]
  >;
} & {
  [Key in OptionalToolKeys<Schema>]?: ToolFieldOutput<Schema[Key]>;
};

/**
 * SDK MCP Tool Definition with Zod schema type inference
 *
 * 日本語
 * Zod スキーマから型推論される SDK MCP ツール定義。
 * 【補足】handler の第 2 引数 extra は MCP SDK から渡される付加情報（中断シグナル等）で、型は unknown のまま扱う。
 */
export type SdkMcpToolDefinition<Schema extends ToolSchema = ToolSchema> = {
  name: string;
  description: string;
  inputSchema: Schema;
  handler: (args: ToolArgs<Schema>, extra: unknown) => Promise<CallToolResult>;
};

/**
 * Create an SDK MCP tool definition with Zod schema inference
 *
 * 日本語
 * Zod スキーマ推論付きで SDK MCP ツール定義を作成する。
 * 【補足】実行時に行うのは引数の簡易検証（空文字・型違いの検出）だけで、名前の形式チェックは
 * createSdkMcpServer() 側の validateToolName() で行う。例中の args は { a: number, b: number } と推論される。
 *
 *
 * @example
 * ```typescript
 * import { z } from 'zod';
 * import { tool } from '@qwen-code/sdk';
 *
 * const calculatorTool = tool(
 *   'calculate_sum',
 *   'Calculate the sum of two numbers',
 *   { a: z.number(), b: z.number() },
 *   async (args) => {
 *     // args is inferred as { a: number, b: number }
 *     return { content: [{ type: 'text', text: String(args.a + args.b) }] };
 *   }
 * );
 * ```
 */
export function tool<Schema extends ToolSchema>(
  name: string,
  description: string,
  inputSchema: Schema,
  handler: (args: ToolArgs<Schema>, extra: unknown) => Promise<CallToolResult>,
): SdkMcpToolDefinition<Schema> {
  if (!name || typeof name !== 'string') {
    throw new Error('Tool name must be a non-empty string');
  }

  if (!description || typeof description !== 'string') {
    throw new Error(`Tool '${name}' must have a description (string)`);
  }

  if (!inputSchema || typeof inputSchema !== 'object') {
    throw new Error(`Tool '${name}' must have an inputSchema (object)`);
  }

  if (!handler || typeof handler !== 'function') {
    throw new Error(`Tool '${name}' must have a handler (function)`);
  }

  return { name, description, inputSchema, handler };
}

// 【補足】ツール名の形式チェック。createSdkMcpServer() から呼ばれる。
// 先頭は英字、以降は英数字とアンダースコアのみ、最大 64 文字（LLM プロバイダー側の
// ツール名制約に合わせたもの【推測】）。
export function validateToolName(name: string): void {
  if (!name) {
    throw new Error('Tool name cannot be empty');
  }

  if (name.length > 64) {
    throw new Error(
      `Tool name '${name}' is too long (max 64 characters): ${name.length}`,
    );
  }

  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(
      `Tool name '${name}' is invalid. Must start with a letter and contain only letters, numbers, and underscores.`,
    );
  }
}

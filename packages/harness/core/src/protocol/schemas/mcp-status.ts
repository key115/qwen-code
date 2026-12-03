/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Zod schema for `McpServerStatus` (carried by the `mcp_status` control
 * response). Aligned to `../wire/mcp.ts` via
 * `satisfies z.ZodType<...>`.
 *
 * The MCP server-config sub-types are kept loose for now — the CLI is the
 * authoritative source of these values, so over-strict validation here
 * would just reject legitimate future fields.
 *
 * 日本語
 * `McpServerStatus`（`mcp_status` 制御レスポンスで運ばれる）の Zod スキーマ。
 * `satisfies z.ZodType<...>` により `../wire/mcp.ts` の型定義と一致していることを保証する。
 *
 * MCP サーバー設定のサブ型は、今のところ緩めに定義している。これらの値の正となる情報源は CLI なので、
 * ここで厳しすぎる検証をすると、将来追加される正当なフィールドを拒否してしまうだけだからである。
 *
 * 【補足】このファイルの役割: MCP（Model Context Protocol）サーバーの接続状態を表すデータの実行時検証用スキーマ。
 * Zod は TypeScript 向けのスキーマ検証ライブラリで、Java の Bean Validation のように実行時に値を検証できる。
 * `satisfies` は「この値がその型に適合するかをコンパイル時に確認するが、推論された型は保ったまま」という
 * TypeScript の演算子（Java には相当するものがない）。スキーマと wire 型のずれをコンパイルエラーで検出できる。
 * core/src/protocol/index.ts から再エクスポートされる。
 */

import { z } from 'zod';
import type { McpServerStatus as ProtoMcpServerStatus } from '../wire/index.js';
import { lazySchema } from '../utils/lazySchema.js';

// 【補足】以下はサーバーの接続方式ごとの設定スキーマ（stdio: 子プロセス起動、sse/http: ネットワーク接続、
// sdk: SDK 内で動くサーバー、claudeai-proxy: プロキシ経由）。type フィールドで区別する。

const mcpStdioServerConfigSchema = z.object({
  type: z.literal('stdio').optional(),
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

const mcpSseServerConfigSchema = z.object({
  type: z.literal('sse'),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
});

const mcpHttpServerConfigSchema = z.object({
  type: z.literal('http'),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
});

const mcpSdkServerConfigSchema = z.object({
  type: z.literal('sdk'),
  name: z.string(),
});

const mcpClaudeAIProxyServerConfigSchema = z.object({
  type: z.literal('claudeai-proxy'),
  url: z.string(),
  id: z.string(),
});

const mcpServerStatusConfigSchema = z.union([
  mcpStdioServerConfigSchema,
  mcpSseServerConfigSchema,
  mcpHttpServerConfigSchema,
  mcpSdkServerConfigSchema,
  mcpClaudeAIProxyServerConfigSchema,
]);

// 【補足】lazySchema は初回呼び出し時にだけスキーマを構築してキャッシュする関数を返す（遅延初期化）。
// モジュール読み込み時のコストを抑えるため。利用側は `mcpServerStatusSchema()` のように関数として呼ぶ。
// status は接続状態（connected/failed/needs-auth=認証待ち/pending/disabled）、tools は公開ツール一覧。
export const mcpServerStatusSchema = lazySchema(
  () =>
    z.object({
      name: z.string(),
      status: z.enum([
        'connected',
        'failed',
        'needs-auth',
        'pending',
        'disabled',
      ]),
      serverInfo: z
        .object({ name: z.string(), version: z.string() })
        .optional(),
      error: z.string().optional(),
      config: mcpServerStatusConfigSchema.optional(),
      scope: z.string().optional(),
      tools: z
        .array(
          z.object({
            name: z.string(),
            description: z.string().optional(),
            annotations: z
              .object({
                readOnly: z.boolean().optional(),
                destructive: z.boolean().optional(),
                openWorld: z.boolean().optional(),
              })
              .optional(),
          }),
        )
        .optional(),
    }) satisfies z.ZodType<ProtoMcpServerStatus>,
);

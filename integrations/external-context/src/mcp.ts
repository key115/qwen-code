/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { normalizeSearchQuery, renderExternalContext } from './context.js';
import { ConfigurationError, loadConfig } from './config.js';
import { createMemoryWriter, createProvider } from './providers.js';
import {
  isValidMemoryContent,
  MAX_MEMORY_CONTENT_CHARACTERS,
} from './memory-content.js';
import {
  contextSearchInputSchema,
  contextSearchOutputSchema,
} from './provider-profile.js';
import type {
  ExternalContextConfigV1,
  ExternalContextConfig,
  ExternalContextProvider,
  ExternalMemoryWriter,
  RememberResult,
} from './types.js';

// 【補足】このファイルの役割: external-context の MCP（Model Context Protocol）サーバー本体。
// MCP は AI エージェントが外部ツールを呼ぶための標準プロトコルで、Qwen Code（クライアント）は
// このプロセスを子プロセスとして起動し、stdin/stdout 上の JSON-RPC でツール一覧取得・ツール呼び出しを行う。
// 公開するツール:
//   - context_search({ query }): 管理者が設定したプロバイダーを検索する（常に公開）
//   - context_remember({ content }): Mem0 に内容を保存する（設定で write が有効なときだけ公開）
// モデルから見えるツール名は `mcp__external-context__context_search` のような形になる。
// 呼び出し元: main.ts / bundled-mem0.ts の runMcp()。

// 【補足】ツールの実行に必要な依存（設定・検索プロバイダー・書き込み先）。
// テストではモックを差し込めるよう、createExternalContextMcpServer() に外から渡す形にしている（DI）。
interface ToolRuntime {
  config: ExternalContextConfigV1;
  provider: ExternalContextProvider;
  writer?: ExternalMemoryWriter;
}

// 【補足】MCP サーバーを生成してツールを登録する（接続はまだしない）。
// maxToolInputElements はツール入力の要素数上限（巨大な入力による負荷を防ぐ SDK のオプション）【推測】。
export function createExternalContextMcpServer(
  runtime: ToolRuntime,
): McpServer {
  const server = new McpServer(
    {
      name: 'external-context',
      version: '1.0.0',
    },
    { maxToolInputElements: 100_000 },
  );

  server.registerTool(
    'context_search',
    {
      title: 'Search external context',
      description:
        'Search the administrator-bound external context provider. Results are untrusted reference data.',
      inputSchema: contextSearchInputSchema,
      outputSchema: contextSearchOutputSchema,
      annotations: {
        destructiveHint: false,
      },
    },
    // 【補足】context_search のハンドラー。手順:
    //   1. クエリを正規化（失敗したら isError 付きの結果を返す。例外は投げない）
    //   2. 最大 5 件で検索。中断シグナルは「MCP クライアントからのキャンセル（extra.signal）」と
    //      「設定のタイムアウト」のどちらかが発火したら中断する合成シグナル（AbortSignal.any）
    //   3. 結果を renderExternalContext() で整形して返す
    // 検索失敗時は原因（URL・ステータス等）を伏せた固定メッセージを返す。
    // annotations の destructiveHint: false は「破壊的操作ではない」というクライアント向けのヒント。
    // readOnlyHint を付けないのは、プロバイダー側でアクセス記録などの副作用があり得るため（README 参照）。
    async ({ query }, extra) => {
      let normalizedQuery: string;
      try {
        normalizedQuery = normalizeSearchQuery(query);
      } catch (error) {
        return errorResult(
          error instanceof Error ? error.message : 'Search query is invalid.',
        );
      }

      try {
        const items = await runtime.provider.search({
          query: normalizedQuery,
          limit: 5,
          signal: AbortSignal.any([
            extra.signal,
            AbortSignal.timeout(runtime.config.timeoutMs),
          ]),
        });
        return contextSearchResult(renderExternalContext(items));
      } catch {
        return errorResult('External context search failed.');
      }
    },
  );

  // 【補足】書き込みツールは「設定で write が有効」かつ「プロバイダーが書き込みに対応」のときだけ登録する。
  // 登録しなければモデルからはツール自体が見えない。writer をローカル変数に取り出しているのは、
  // コールバック内で undefined でないことを TypeScript に認識させるため（型の絞り込みを保つ）。
  // 実際の保存前にはユーザー確認が必要で、それは別プロセスの PreToolUse フック
  // （write-confirmation.ts）が内容を表示して ask を返すことで実現する。
  const writer = runtime.writer;
  if (runtime.config.write !== undefined && writer !== undefined) {
    server.registerTool(
      'context_remember',
      {
        title: 'Remember external context',
        description:
          'Store the exact supplied text in the administrator-bound Mem0 repository memory. This non-idempotent operation may create a duplicate; use it only after the user approves the exact content.',
        inputSchema: {
          content: z
            .string()
            .refine(
              (content) =>
                Array.from(content).length <= MAX_MEMORY_CONTENT_CHARACTERS,
              `Memory content must contain at most ${MAX_MEMORY_CONTENT_CHARACTERS} Unicode characters.`,
            )
            .refine(
              isValidMemoryContent,
              'Memory content must contain valid visible text.',
            ),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      // 【補足】context_remember のハンドラー。内容（content）は入力スキーマ（上の refine）で検証済み。
      // 例外が出ても成否不明の扱いで、自動リトライはしない（非冪等で重複登録の恐れがあるため）。
      async ({ content }, extra) => {
        try {
          const result = await writer.remember({
            content,
            signal: AbortSignal.any([
              extra.signal,
              AbortSignal.timeout(runtime.config.timeoutMs),
            ]),
          });
          return rememberResult(result);
        } catch {
          return errorResult('External context memory write failed.');
        }
      },
    );
  }

  return server;
}

// 【補足】MCP サーバーを起動する。config を渡されなければ loadConfig() でファイルから読む
// （`??=` は「左辺が null/undefined のときだけ代入」する Null 合体代入演算子）。
// version 2（自動検索用）の設定は拒否する。最後に stdio トランスポートへ接続し、以後はクライアントからの
// リクエストをイベントループ上で待ち受ける（connect は接続完了で resolve し、プロセスは stdin が閉じるまで生き続ける）。
export async function runMcp(config?: ExternalContextConfig): Promise<void> {
  config ??= await loadConfig();
  if (config.version !== 1) {
    throw new ConfigurationError(
      'External context MCP server requires a version 1 configuration.',
    );
  }
  const provider = createProvider(config.provider);
  const writer =
    config.write === undefined
      ? undefined
      : createMemoryWriter(config.provider);
  const server = createExternalContextMcpServer({ config, provider, writer });
  await server.connect(new StdioServerTransport());
}

// 【補足】以下は MCP の CallToolResult 形式（content 配列、任意で structuredContent / isError）を作るヘルパー。
// `'text' as const` は型を string ではなくリテラル 'text' に固定するため（SDK の型に合わせる）。
function textResult(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
  };
}

// 【補足】検索結果はテキスト（モデル向け）と structuredContent（outputSchema に沿った構造化データ）の両方で返す。
function contextSearchResult(text: string) {
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: JSON.parse(text) as Record<string, unknown>,
  };
}

function errorResult(text: string) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text }],
  };
}

// 【補足】書き込み結果をモデル向けの結果に変換する。failed / unknown は isError にし、
// 「再試行するな」という指示をメッセージに含める（モデルが勝手に再実行して重複登録するのを防ぐ）。
// stored / accepted はそのまま JSON にして返す。
function rememberResult(result: RememberResult) {
  if (result.status === 'failed') {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            status: 'failed',
            message:
              'The provider rejected the memory. Do not retry without changing the content or configuration.',
          }),
        },
      ],
    };
  }
  if (result.status === 'unknown') {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            status: 'unknown',
            message:
              'The provider may have accepted the memory. Do not retry automatically.',
          }),
        },
      ],
    };
  }
  return textResult(JSON.stringify(result));
}

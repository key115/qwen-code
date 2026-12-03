/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバーが提供する「プロンプト（prompts）」機能の検出と呼び出し。
// - discoverPrompts: prompts/list をページングしながら全件取得し、呼び出し用クロージャ invoke を付けて返す
// - invokeMcpPrompt: prompts/get を呼んで、引数を埋め込んだプロンプト本文（メッセージ列）を取得する
// MCP の「プロンプト」はサーバー側で用意された定型プロンプトのテンプレートで、CLI ではスラッシュコマンド等として見せる。
// 呼び出し元: packages/harness/core/src/mcp/client/mcpClient.ts（接続時・一覧更新時の検出）。
import type { Client  } from '@modelcontextprotocol/client';
import type { GetPromptResult, Prompt } from '@modelcontextprotocol/client';
import { getMcpErrorMessage } from '../errors.js';
import type { McpClientContext } from '../mcpClientContext.js';
import { resolveMcpRequestTimeoutMs } from './mcp-timeouts.js';
import { McpCursorPager } from './mcp-pagination.js';
import { runLogger } from '../../utils/runLogger.js';

// 【補足】MCP SDK の Prompt 型に、取得元サーバー名・元の名前・呼び出し関数を足した型。
// `A & { ... }` は交差型（intersection type）で、両方のプロパティを併せ持つ型になる（Java ならクラス継承でフィールド追加するイメージ）。
export type DiscoveredMCPPrompt = Prompt & {
  serverName: string;
  /**
   * The raw, unqualified prompt name as returned by the MCP server. Stays
   * stable across catalog consumers that qualify prompt names, so internal
   * callers — invoke closures, refresh diffs, UI rendering — keep operating
   * on the original identifier.
   *
   * 日本語
   * MCP サーバーが返した、修飾なしの生のプロンプト名。プロンプト名を修飾する
   * カタログ利用側があっても変わらないため、内部の呼び出し側（invoke のクロージャ、
   * 一覧更新時の差分比較、UI 描画）は元の識別子のまま扱い続けられる。
   */
  originalName: string;
  invoke: (params: Record<string, unknown>) => Promise<GetPromptResult>;
};

/**
 * Enum representing the connection status of an MCP server
 *
 * 日本語
 * MCP サーバーの接続状態を表す列挙型
 * 【注意: 実装との差異】この JSDoc は直下の discoverPrompts 関数の説明ではなく、別の場所から残った古いコメントと思われる。
 * discoverPrompts は「サーバーのプロンプト一覧を取得する関数」であり、列挙型ではない。
 */

// 【補足】options.timeout / options.signal（AbortSignal: 外部からの中断シグナル）は既定のタイムアウト設定を上書きする。
// 失敗しても例外は投げず、診断メッセージを出して空配列を返す（プロンプトが無くてもツール等は使えるようにするため）。
export async function discoverPrompts(
  mcpServerName: string,
  mcpClient: Client,
  cliConfig: McpClientContext,
  options?: { timeout?: number; signal?: AbortSignal },
): Promise<DiscoveredMCPPrompt[]> {
  // Only request prompts if the server supports them.
  // サーバーがプロンプト機能をサポートしている場合にだけ要求する。
  // 【補足】`== null` は null と undefined の両方に一致する（`===` との違いに注意）。
  if (mcpClient.getServerCapabilities()?.prompts == null) return [];

  try {
    const prompts: DiscoveredMCPPrompt[] = [];
    const pager = new McpCursorPager();
    let cursor: string | undefined;
    // 【補足】do-while でカーソルが返らなくなるまで次ページを取得する。pager.next() が同じカーソルの再来や
    // ページ数超過を検出すると例外を投げ、下の catch で処理される。
    do {
      const response = await mcpClient.listPrompts(
        cursor ? { cursor } : {},
        { timeout: resolveMcpRequestTimeoutMs(), ...options },
      );
      cursor = response.nextCursor ?? undefined;
      pager.next(cursor, 'prompts/list');
      prompts.push(
        ...response.prompts.map((prompt) => ({
          ...prompt,
          serverName: mcpServerName,
          originalName: prompt.name,
          // 【補足】各プロンプトに「このサーバー・この名前で呼ぶ」ことを覚えたクロージャを持たせる。
          // 呼び出し側はサーバーやクライアントを意識せず prompt.invoke(params) だけで実行できる。
          invoke: (params: Record<string, unknown>) =>
            invokeMcpPrompt(
              mcpServerName,
              mcpClient,
              prompt.name,
              params,
              cliConfig,
            ),
        })),
      );
    } while (cursor);
    return prompts;
  } catch (error) {
    // It's okay if the method is not found, which is a common case.
    // メソッドが見つからない（Method not found）のはよくあるケースなので問題ない。
    if (error instanceof Error && error.message?.includes('Method not found')) {
      return [];
    }
    cliConfig.emitMcpDiagnostic(
      'error',
      `Error discovering prompts from ${mcpServerName}: ${getMcpErrorMessage(
        error,
      )}`,
      error,
      mcpServerName,
    );
    return [];
  }
}

// 【補足】1 つのプロンプトを実行する。引数は null/undefined を除き、すべて文字列に変換して渡す
// （MCP のプロンプト引数は文字列のみを受け付ける仕様のため）。
// 失敗時は Method not found 以外なら診断を出したうえで、呼び出し元へ例外をそのまま再送出する。
export async function invokeMcpPrompt(
  mcpServerName: string,
  mcpClient: Client,
  promptName: string,
  promptParams: Record<string, unknown>,
  cliConfig: McpClientContext,
): Promise<GetPromptResult> {
  const startedAt = Date.now();
  try {
    const sanitizedParams: Record<string, string> = {};
    for (const [key, value] of Object.entries(promptParams)) {
      if (value !== undefined && value !== null) {
        sanitizedParams[key] = String(value);
      }
    }

    const response = await mcpClient.getPrompt({
      name: promptName,
      arguments: sanitizedParams,
    });
    runLogger.log(
      `[mcp-prompt] invoke completed server=${mcpServerName} prompt=${promptName} durationMs=${Date.now() - startedAt}`,
    );
    return response;
  } catch (error) {
    runLogger.log(
      `[mcp-prompt] invoke failed server=${mcpServerName} prompt=${promptName} durationMs=${Date.now() - startedAt}`,
    );
    if (
      error instanceof Error &&
      !error.message?.includes('Method not found')
    ) {
      cliConfig.emitMcpDiagnostic(
        'error',
        `Error invoking prompt '${promptName}' from ${mcpServerName} ${promptParams}: ${getMcpErrorMessage(
          error,
        )}`,
        error,
        mcpServerName,
      );
    }
    throw error;
  }
}

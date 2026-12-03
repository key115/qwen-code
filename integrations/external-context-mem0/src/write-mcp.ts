/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  renderRememberResult,
  isValidMemoryContent,
  writeInputSchema,
  writeOutputSchema,
} from './write-profile.js';
import type { RememberProvider } from './types.js';

// 【補足】このファイルの役割: 書き込み用 MCP サーバーを生成し、context_remember ツールを登録する。
// write-main.ts から呼ばれる。実際の HTTP 送信は注入された remember 関数（write-request-engine.ts）が行う。
// ユーザー承認は Qwen Code 本体の通常の MCP 権限確認（permissions.ask と trust: false）に任せる
// （README: ACP では PreToolUse フックの ask が拒否扱いになるため、確認フックは使わない）。
// annotations の意味:
//   readOnlyHint: false = 外部状態を変更する、idempotentHint: false = 繰り返すと重複が起きる
//   （Core が透過的に再実行しないようにする）、destructiveHint: false = 既存データは壊さない、
//   openWorldHint: true = 外部サービスとやり取りする
export function createMem0WriteMcpServer(
  remember: RememberProvider,
): McpServer {
  const server = new McpServer(
    {
      name: 'external-context-mem0-write',
      version: '0.1.0',
    },
    { maxToolInputElements: 100_000 },
  );
  server.registerTool(
    'context_remember',
    {
      title: 'Remember external context',
      description:
        'Store the exact supplied text in the administrator-bound workspace memory. Call only when the user explicitly asks to save a memory. This non-idempotent operation can create duplicates; never retry an unknown or accepted write automatically.',
      inputSchema: writeInputSchema,
      outputSchema: writeOutputSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    // 【補足】context_remember のハンドラー。内容が不正、またはすでにキャンセル済みなら送信せず failed。
    // remember() は例外を投げない設計だが、万一投げた場合は「送信したかもしれない」ので unknown として返す。
    // タイムアウトは書き込みエンジン側で設定の timeoutMs を合成する。
    async ({ content }, extra) => {
      if (!isValidMemoryContent(content) || extra.signal.aborted) {
        return renderRememberResult({ status: 'failed' });
      }
      try {
        return renderRememberResult(
          await remember({ content, signal: extra.signal }),
        );
      } catch {
        return renderRememberResult({ status: 'unknown' });
      }
    },
  );
  return server;
}

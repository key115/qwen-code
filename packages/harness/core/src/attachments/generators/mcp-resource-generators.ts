/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseAtMentions } from '../at-mentions.js';
import {
  type AttachmentExternalContext,
  McpResourceAttachment,
} from '../types.js';
import { raceWithAbortSignal } from '../../utils/abort-race.js';
import { runLogger } from '../../utils/runLogger.js';

// 【補足】このファイルの役割:
// - ユーザー入力中の `@server:resource` 形式のメンション（`:` を含むもの）を MCP リソースとして解決し、
//   その内容を mcp_resource 添付としてモデルに渡す。
// - 呼び出し元は attachments/get-attachments.ts の getAttachments()（Layer 1。@ファイル参照と並行実行）。
// - 各リソースの読み込みは Promise.all で並列に行い、それぞれ 10 秒のタイムアウトを持つ。
//   タイムアウトや失敗は個別に null となり、他のリソースの成功には影響しない。
// - ただし外側の中断シグナル（ユーザーのキャンセル等）が立った場合は例外を投げて全体を中断する。

// 【補足】中断の仕組み: リソースごとに AbortController を作り、10 秒後に abort() する。
// AbortSignal.any([...]) で「外側の signal」と「タイムアウト用 signal」のどちらかが中断されたら
// 中断される合成シグナルを作り、readResource（MCP の RPC）に渡して実際の通信も取り消す。
// raceWithAbortSignal は、RPC 側が signal を無視しても中断時点で待ちを打ち切るための保険。
/** Each resource fails independently. Timeouts also cancel the underlying RPC. （各リソースは独立して失敗する。タイムアウトは下層の RPC も取り消す） */
export async function processMcpResourceMentions(
  input: string,
  externalContext?: AttachmentExternalContext,
  signal?: AbortSignal,
): Promise<McpResourceAttachment[]> {
  signal?.throwIfAborted();
  const source = externalContext?.mcpResources;
  if (!source) return [];

  const identifiers = new Set(
    parseAtMentions(input)
      .map(({ value }) => value)
      .filter((value) => value.includes(':')),
  );
  const attachments = await Promise.all(
    [...identifiers].map(
      async (identifier): Promise<McpResourceAttachment | null> => {
        const controller = new AbortController();
        const readSignal = signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal;
        const timer = setTimeout(() => controller.abort(), 10_000);
        try {
          readSignal.throwIfAborted();
          const resource = source.findResource(identifier);
          if (!resource || !source.canUseServer(resource.serverName))
            return null;
          const content = await raceWithAbortSignal(
            source.readResource(resource.serverName, resource.uri, readSignal),
            readSignal,
          );
          if (!content) return null;
          return new McpResourceAttachment({
            type: 'mcp_resource',
            server: resource.serverName,
            uri: resource.uri,
            name: resource.name,
            description: resource.description,
            content,
          });
        } catch (error) {
          signal?.throwIfAborted();
          runLogger.warn(
            `[attachment] Failed to read MCP resource @${identifier}`,
            error,
          );
          return null;
        } finally {
          clearTimeout(timer);
        }
      },
    ),
  );
  signal?.throwIfAborted();
  return attachments.filter((a): a is McpResourceAttachment => a !== null);
}

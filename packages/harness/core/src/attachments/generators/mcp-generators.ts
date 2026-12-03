/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview MCP instructions delta attachment generator.
 *
 * Computes the delta between currently connected MCP servers with instructions
 * and previously announced servers. This avoids rebuilding MCP instructions in
 * the system prompt on every turn, which would invalidate provider prompt
 * caching whenever a server connects/disconnects late.
 *
 * Design:
 *   - State is tracked in AttachmentToolUseContext.announcedMcpInstructionServers
 *   - Delta is computed by comparing announced set vs current connected set
 *   - Added servers' instructions are emitted as mcp_instructions_delta attachment
 *   - Removed servers (announced but no longer connected) are listed for retraction
 *   - After compaction, the announced set should be reset to force re-announcement
 *
 * 日本語
 * MCP の instructions（サーバーが提供する利用上の指示文）の差分添付ジェネレーター。
 *
 * instructions を持つ現在接続中の MCP サーバーと、以前に告知済みのサーバーとの差分を計算する。
 * これにより、システムプロンプト内の MCP instructions を毎ターン組み直さずに済む。
 * 組み直すと、サーバーが遅れて接続・切断するたびにプロバイダーのプロンプトキャッシュが無効になってしまう。
 *
 * 設計:
 *   - 状態は AttachmentToolUseContext.announcedMcpInstructionServers で追跡する
 *   - 差分は告知済み集合と現在の接続集合を比較して計算する
 *   - 追加されたサーバーの instructions を mcp_instructions_delta 添付として出力する
 *   - 削除されたサーバー（告知済みだがもう接続していない）は撤回用に列挙する
 *   - 圧縮後は告知済み集合をリセットし、再告知を強制すべきである
 */

// 【補足】このファイルの役割:
// - getMcpInstructionsDeltaAttachments() は attachments/get-attachments.ts の getAttachments()（Layer 2）から、
//   resetMcpInstructionsDeltaState() は圧縮後の処理（compression-v2/post-compact-finalize.ts 等）から呼ばれる。
// - 告知済みかどうかはサーバー名だけで判定するため、接続したまま instructions の内容が
//   変わった場合は再告知されない（再接続や圧縮後のリセットで初めて反映される）。

import {
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  McpInstructionsDeltaAttachment,
} from '../types.js';
import { runLogger } from '../../utils/runLogger.js';

/**
 * Compute MCP instructions delta and return 0 or 1 delta attachments.
 *
 * Returns an empty array when:
 *   - No mcpClientManager is available in externalContext
 *   - No servers have been added or removed since last announcement
 *
 * When a delta exists, updates ctx.announcedMcpInstructionServers in-place.
 *
 * 日本語
 * MCP instructions の差分を計算し、0 件または 1 件の差分添付を返す。
 *
 * 次の場合は空配列を返す:
 *   - externalContext に mcpClientManager が無い
 *   - 前回の告知以降、追加・削除されたサーバーが無い
 *
 * 差分がある場合は ctx.announcedMcpInstructionServers をその場で（in-place）更新する。
 */
export function getMcpInstructionsDeltaAttachments(
  ctx: AttachmentToolUseContext,
  externalContext?: AttachmentExternalContext,
): McpInstructionsDeltaAttachment[] {
  const mcpManager = externalContext?.mcpClientManager;
  if (!mcpManager) return [];

  const serverInfos = mcpManager.getConnectedServerInstructions();

  runLogger.log(
    `[MCP InstructionsDelta] Connected servers: ${serverInfos.length}, ` +
      `with instructions: ${
        serverInfos
          .filter((s) => s.instructions)
          .map((s) => s.serverName)
          .join(', ') || '(none)'
      }, ` +
      `already announced: ${[...ctx.announcedMcpInstructionServers].join(', ') || '(none)'}`,
  );

  // Build current connected set (only servers that have instructions)
  // 現在の接続集合を作る（instructions を持つサーバーだけを Map に入れる。接続名は全サーバー分）
  const currentWithInstructions = new Map<string, string>();
  const connectedNames = new Set<string>();
  for (const info of serverInfos) {
    connectedNames.add(info.serverName);
    if (info.instructions) {
      currentWithInstructions.set(info.serverName, info.instructions);
    }
  }

  const announced = ctx.announcedMcpInstructionServers;

  // Phase 1: Compute added (have instructions, not yet announced)
  // フェーズ 1: 追加分を求める（instructions を持ち、まだ告知していないもの）
  const added: Array<{ name: string; block: string }> = [];
  for (const [name, instructions] of currentWithInstructions) {
    if (!announced.has(name)) {
      added.push({ name, block: `## ${name}\n${instructions}` });
    }
  }

  // Phase 2: Compute removed (announced but no longer connected)
  // フェーズ 2: 削除分を求める（告知済みだが、もう接続していないもの）
  const removedNames: string[] = [];
  for (const name of announced) {
    if (!connectedNames.has(name)) {
      removedNames.push(name);
    }
  }

  // No changes
  // 変化なし
  if (added.length === 0 && removedNames.length === 0) {
    runLogger.log('[MCP InstructionsDelta] No delta — skipping.');
    return [];
  }

  // Sort for deterministic output
  // 出力を決定的（毎回同じ順序）にするためソートする
  added.sort((a, b) => a.name.localeCompare(b.name));
  removedNames.sort();

  const addedNames = added.map((a) => a.name);
  const addedBlocks = added.map((a) => a.block);

  // Update tracking state
  // 追跡状態を更新する
  for (const name of addedNames) {
    announced.add(name);
  }
  for (const name of removedNames) {
    announced.delete(name);
  }

  runLogger.log(
    `[MCP InstructionsDelta] Delta emitted — ` +
      `added: [${addedNames.join(', ')}], ` +
      `removed: [${removedNames.join(', ')}], ` +
      `announced after update: [${[...announced].join(', ')}]`,
  );

  return [
    new McpInstructionsDeltaAttachment({
      type: 'mcp_instructions_delta',
      addedNames,
      addedBlocks,
      removedNames,
    }),
  ];
}

/**
 * Reset the MCP instructions delta tracking state.
 *
 * Should be called after compaction to force re-announcement of all
 * currently connected servers' instructions.
 *
 * 日本語
 * MCP instructions の差分追跡状態をリセットする。
 *
 * 圧縮の後に呼び、現在接続中の全サーバーの instructions を再告知させること。
 * 【補足】呼び出し元は compression-v2/post-compact-finalize.ts。
 */
export function resetMcpInstructionsDeltaState(
  ctx: AttachmentToolUseContext,
): void {
  runLogger.log(
    `[MCP InstructionsDelta] Reset — clearing ${ctx.announcedMcpInstructionServers.size} announced servers (post-compaction).`,
  );
  ctx.announcedMcpInstructionServers.clear();
}

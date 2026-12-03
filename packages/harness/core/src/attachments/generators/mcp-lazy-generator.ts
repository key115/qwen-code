/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Lazy MCP tool catalog reminder.
 *
 * 首次（或 compact、resume 丢失基线后）发送完整目录，之后只在工具集变化时
 * 发送增删；无变化不发送。增量比完整目录还长时改发完整目录。离开目录的工具
 * 若已改为直接声明，提示改为直接调用而不是不可用。已告知集合
 * 记录全部已发现工具（而非目录中展示的部分），并由 transcript-state 在
 * resume / fork 时从附件回放。
 * 按 Agent 注册表选择 CodeMode 脚本发现或 MCP 元工具提示。
 *
 * 日本語
 * MCP ツールの遅延読み込み（lazy loading）用カタログのリマインダー。
 *
 * 最初（または compact・resume で基準を失った後）は完全なカタログを送り、それ以降は
 * ツール集合が変化したときだけ追加・削除を送る。変化がなければ何も送らない。差分が
 * 完全なカタログより長くなる場合は、代わりに完全なカタログを送る。カタログから外れた
 * ツールがすでに直接宣言（通常のツール定義）に切り替わっている場合は、「使えなくなった」
 * ではなく「直接呼び出すように」と案内する。告知済み集合には（カタログに表示した一部ではなく）
 * 発見済みの全ツールを記録し、resume / fork 時には transcript-state が添付から再生して復元する。
 * Agent のツールレジストリに応じて、CodeMode のスクリプトによる発見か、MCP メタツールの
 * 案内かを選ぶ。
 */

// 【補足】このファイルの役割:
// - MCP ツールを最初から全部ツール定義として送るとトークンを大量に消費するため、
//   「遅延読み込み」モードでは名前一覧（カタログ）だけを添付で知らせ、必要なときに
//   メタツール経由で詳細を取得させる。その一覧の告知・差分告知を担う。
// - getLazyMcpReminderAttachments() は attachments/get-attachments.ts の getAttachments()（Layer 2）から、
//   resetLazyMcpReminderState() は compression-v2/post-compact-finalize.ts から呼ばれる。
// - 添付はシステムプロンプト（キャッシュ対象のプレフィックス）の外に置くので、
//   カタログが変わってもプロンプトキャッシュを壊さない。

import type {
  AttachmentToolUseContext,
  AttachmentExternalContext,
} from '../types.js';
import { McpLazyToolsDeltaAttachment } from '../models/mcp-attachments.js';
import {
  buildLazyMcpCatalogText,
  buildLazyMcpDeltaText,
} from '../../tools/mcp-lazy/tool-list-text.js';
import { runLogger } from '../../utils/runLogger.js';

// 【補足】処理の流れ:
//   1. MCP クライアントマネージャーから遅延読み込み対象サーバーのスナップショットを得る
//      （null なら遅延読み込みが無効なので何もしない）。
//   2. 現在のツール名集合と、告知済み集合 ctx.announcedLazyMcpTools を比べて追加・削除を求める。
//   3. 完全なカタログ文と（告知済みがあれば）差分文を両方作り、短い方を採用する
//      （カタログの方が短いか同じなら isInitial=true として完全版を送る）。
//   4. 告知済み集合を現在の集合で置き換え、mcp_lazy_tools_delta 添付を返す。
// removed がある場合だけ、直接宣言済みのツール名（getDeclaredMcpToolNames）を差分文に渡す。
export function getLazyMcpReminderAttachments(
  ctx: AttachmentToolUseContext,
  externalContext?: AttachmentExternalContext,
): McpLazyToolsDeltaAttachment[] {
  const manager = externalContext?.mcpClientManager;
  const snapshot = manager?.getLazyMcpServerSnapshot?.() ?? null;
  if (snapshot === null) return [];

  const announced = ctx.announcedLazyMcpTools;
  const current = new Set(snapshot.flatMap((server) => server.toolNames));
  const added = [...current].filter((name) => !announced.has(name)).sort();
  const removed = [...announced].filter((name) => !current.has(name)).sort();
  if (added.length === 0 && removed.length === 0) return [];

  const registry = externalContext?.toolRegistry ?? ctx.config?.getToolRegistry();
  const options = {
    codeMode: registry?.getCodeModeExposure?.() !== undefined,
  };
  const catalog = buildLazyMcpCatalogText(snapshot, options);
  const delta =
    announced.size > 0
      ? buildLazyMcpDeltaText(snapshot, added, removed, {
          ...options,
          declaredNames: new Set(
            removed.length > 0 ? manager?.getDeclaredMcpToolNames?.() : [],
          ),
        })
      : null;
  const isInitial =
    catalog !== null && (delta === null || catalog.length <= delta.length);
  const content = isInitial ? catalog : delta;
  if (!content) return [];

  runLogger.log(
    `[MCP LazyDelta] ${isInitial ? 'catalog' : 'delta'} added=${added.length} removed=${removed.length}`,
  );
  announced.clear();
  for (const name of current) announced.add(name);

  return [
    new McpLazyToolsDeltaAttachment({
      type: 'mcp_lazy_tools_delta',
      content,
      isInitial,
      addedNames: isInitial ? [...current].sort() : added,
      removedNames: isInitial ? [] : removed,
    }),
  ];
}

/**
 * Forget the announced catalog so the next reminder re-sends it in full.
 * Called from post-compact finalization.
 *
 * 日本語
 * 告知済みのカタログを忘れ、次のリマインダーで完全版を送り直させる。
 * 圧縮後の仕上げ処理（compression-v2/post-compact-finalize.ts）から呼ばれる。
 */
export function resetLazyMcpReminderState(ctx: AttachmentToolUseContext): void {
  if (ctx.announcedLazyMcpTools.size === 0) return;
  runLogger.log(
    `[MCP LazyDelta] Reset — clearing ${ctx.announcedLazyMcpTools.size} announced tool(s) (post-compaction).`,
  );
  ctx.announcedLazyMcpTools.clear();
}

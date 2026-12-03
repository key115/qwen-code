/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Agent swarm attachment generators.
 *
 *   getTeamContextAttachment()       — live team state (delta by hash)
 *
 * 日本語
 * エージェントの群れ（agent swarm）用の添付ジェネレーター群。
 *
 *   getTeamContextAttachment()       — チームの現在の状態（ハッシュによる差分判定）
 */

// 【補足】このファイルの役割:
// - 並行して動いているサブエージェントの進捗（名前・状態・最近の活動・表示色）を
//   team_context 添付としてモデルに伝える。
// - 呼び出し元は attachments/get-attachments.ts の getAttachments()（Layer 2、maybe() 経由）。
// - 【推測】入力となる externalContext.subagentProgress は types.ts で定義されているが、
//   このパッケージ内の本番コードで値を設定している箇所は見当たらない（ホスト側が設定する想定か）。

import { sha1 } from '../../utils/paths.js';
import {
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  TeamContextAttachment,
} from '../types.js';

// ── getTeamContextAttachment ──────────────────────────────────────────────────
// ── getTeamContextAttachment（チーム状態の通知） ──

/**
 * Emit a TeamContextAttachment when the subagent progress list changes.
 *
 * Uses SHA-1 hash of the JSON-serialized progress list for delta detection.
 * Only emits when the team state has changed since last turn.
 *
 * 日本語
 * サブエージェントの進捗一覧が変化したときに TeamContextAttachment を出力する。
 *
 * 差分検出には、進捗一覧を JSON 文字列化したものの SHA-1 ハッシュを使う。
 * 前のターンからチーム状態が変わったときだけ出力する。
 * 【補足】前回のハッシュは ctx.lastSubagentHash に保存される（セッション単位の可変状態）。
 * 一覧全体を保持して比較する代わりに、ハッシュ 1 つで済ませている。
 */
export async function getTeamContextAttachment(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
): Promise<TeamContextAttachment[]> {
  const progress = externalCtx?.subagentProgress;
  if (!progress || progress.length === 0) return [];

  const agents = progress.map((entry) => ({
    agentName: entry.agentName,
    state: entry.state,
    recentActivity: entry.recentActivity,
    color: entry.color,
  }));
  const hash = sha1(JSON.stringify(agents));
  if (hash === ctx.lastSubagentHash) return [];
  ctx.lastSubagentHash = hash;

  return [
    new TeamContextAttachment({
      type: 'team_context' as const,
      agents,
    }),
  ];
}

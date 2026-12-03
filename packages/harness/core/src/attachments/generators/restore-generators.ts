/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { estimateTextTokens } from '../../utils/tokenCalculation.js';
import { registerRestoredFileReads } from '../transcript-state.js';
import {
  type Attachment,
  type AttachmentToolUseContext,
  PostCompactRestoredFilesAttachment,
  type PlanFileReferenceAttachment,
} from '../types.js';

// 【補足】このファイルの役割:
// - 圧縮（compaction）後に復元すべきもの（最近読んだファイル・承認済みプラン・各種差分添付の再告知）を、
//   ctx に一時保管されたキューから取り出して（drain）添付として返す。
// - 圧縮がツール呼び出しの途中（tool_use に対する tool_result 待ち）で起きた場合、
//   その場で添付を注入すると tool_use と tool_result の対応が崩れるため、ctx に溜めておき、
//   次のツール実行後の添付収集（attachments/get-attachments.ts の getAttachments()）で取り出す。
// - キューへの格納は compression-v2/apply-post-compact.ts や attachments/transcript-state.ts が行う。
// - drain 系はいずれも「一度きり」で、取り出した後は ctx の値を null に戻す。

/** Maximum number of files to restore. （復元するファイル数の上限） */
export const POST_COMPACT_MAX_FILES = 5;

/** Total token budget across all restored files. （復元する全ファイル合計のトークン予算） */
const POST_COMPACT_FILE_TOKEN_BUDGET = 50_000;

// 【補足】候補（新しい順に並んでいる前提【推測】）の先頭 POST_COMPACT_MAX_FILES 件から、
// 合計トークンが予算に収まるものを選ぶ。トークン数は実際に送る添付の形を JSON 化して見積もる。
// 予算を超える候補はスキップするだけで打ち切らないため、後ろの小さいファイルは選ばれ得る。
// referenceOnly の候補は内容を含まない参照（compact_file_reference）として見積もる。
// 呼び出し元: 下の drainPostCompactRestoreAttachments() と compression-v2/post-compact-finalize.ts。
export function selectFilesWithinBudget(
  candidates: Readonly<PostCompactRestoredFilesAttachment['files']>,
): PostCompactRestoredFilesAttachment['files'] {
  const picked: PostCompactRestoredFilesAttachment['files'] = [];
  let used = 0;
  for (const candidate of candidates.slice(0, POST_COMPACT_MAX_FILES)) {
    const attachment = candidate.referenceOnly
      ? {
          type: 'compact_file_reference',
          filename: candidate.filePath,
          displayPath: candidate.displayPath ?? candidate.filePath,
        }
      : {
          type: 'file',
          filename: candidate.filePath,
          content: candidate.readResult ?? candidate.content,
          displayPath: candidate.displayPath ?? candidate.filePath,
        };
    const sectionTokens = estimateTextTokens(JSON.stringify(attachment));
    if (used + sectionTokens > POST_COMPACT_FILE_TOKEN_BUDGET) continue;
    used += sectionTokens;
    picked.push(candidate);
  }
  return picked;
}

// ── drainPostCompactRestoreAttachments ────────────────────────────────────────
// ── drainPostCompactRestoreAttachments（ファイル復元の取り出し） ──

/**
 * Drain ctx.postCompactCandidates and return a PostCompactRestoredFilesAttachment.
 *
 * One-shot: after draining, ctx.postCompactCandidates is set back to null.
 * Returns [] if no restoration is pending.
 *
 * Candidates are already truncated to per-file limits at collection time.
 * This function only applies the total token budget (50,000 tokens).
 *
 * 日本語
 * ctx.postCompactCandidates を取り出し、PostCompactRestoredFilesAttachment を返す。
 *
 * 一度きり: 取り出した後、ctx.postCompactCandidates は null に戻される。
 * 復元待ちが無ければ [] を返す。
 *
 * 候補は収集時点ですでに 1 ファイルあたりの上限まで切り詰められている。
 * この関数は合計のトークン予算（50,000 トークン）だけを適用する。
 * 【補足】復元したファイルは registerRestoredFileReads() で fileReadState に「読み込み済み」として
 * 登録され、圧縮後も Edit/Write ツールが Read をやり直さずに使えるようにする。
 */
export function drainPostCompactRestoreAttachments(
  ctx: AttachmentToolUseContext,
): PostCompactRestoredFilesAttachment[] {
  if (ctx.postCompactCandidates === null) return [];

  const files = selectFilesWithinBudget(ctx.postCompactCandidates);
  ctx.postCompactCandidates = null;

  if (files.length === 0) return [];

  registerRestoredFileReads(ctx.fileReadState, files);
  return [
    new PostCompactRestoredFilesAttachment({
      type: 'post_compact_restored_files' as const,
      files,
    }),
  ];
}

// ── drainPostCompactPlanAttachment ────────────────────────────────────────────
// ── drainPostCompactPlanAttachment（プラン復元の取り出し） ──

/**
 * Drain ctx.postCompactPlanAttachment and return a PlanFileReferenceAttachment.
 *
 * One-shot: after draining, ctx.postCompactPlanAttachment is set back to null.
 * Returns [] if no plan attachment is pending.
 *
 * Called by get-attachments.ts on the turn after context compaction to restore
 * the approved plan content so the model does not need to re-read it.
 *
 * 日本語
 * ctx.postCompactPlanAttachment を取り出し、PlanFileReferenceAttachment を返す。
 *
 * 一度きり: 取り出した後、ctx.postCompactPlanAttachment は null に戻される。
 * 保留中のプラン添付が無ければ [] を返す。
 *
 * コンテキスト圧縮の次のターンで get-attachments.ts から呼ばれ、承認済みプランの内容を
 * 復元する。これによりモデルはプランを読み直す必要がない。
 * 【補足】get-attachments.ts ではツール実行後の継続（input === null）のときだけ呼ばれる。
 */
export function drainPostCompactPlanAttachment(
  ctx: AttachmentToolUseContext,
): PlanFileReferenceAttachment[] {
  const attachment = ctx.postCompactPlanAttachment;
  if (!attachment) return [];
  ctx.postCompactPlanAttachment = null;
  return [attachment];
}

// ── drainPendingPostCompactDeltaAttachments ───────────────────────────────────
// ── drainPendingPostCompactDeltaAttachments（保留中の差分添付の取り出し） ──

/**
 * Drain ctx.pendingPostCompactDeltaAttachments and return the queued attachments.
 *
 * These are delta attachments (agent listing, MCP instructions, plan mode, etc.)
 * deferred when compaction fires mid tool-call (hasPendingToolTail=true). Stored
 * as unwrapped `Attachment` objects so they flow through the normal `getAttachments()`
 * pipeline (which returns `Attachment[]` and wraps them in `getAttachmentMessages()`).
 *
 * One-shot: after draining, ctx.pendingPostCompactDeltaAttachments is set to null.
 * Returns [] if no deferred delta attachments are pending.
 *
 * 日本語
 * ctx.pendingPostCompactDeltaAttachments を取り出し、キューに溜まっていた添付を返す。
 *
 * これらは、ツール呼び出しの途中で圧縮が発生した（hasPendingToolTail=true）ために
 * 先送りされた差分添付（エージェント一覧、MCP instructions、プランモードなど）である。
 * ラップしていない `Attachment` オブジェクトとして保存されているので、通常の `getAttachments()`
 * の流れ（`Attachment[]` を返し、`getAttachmentMessages()` でメッセージに包む）にそのまま乗る。
 *
 * 一度きり: 取り出した後、ctx.pendingPostCompactDeltaAttachments は null にされる。
 * 先送りされた差分添付が無ければ [] を返す。
 *
 * 【補足】get-attachments.ts では人間のターン・ツール後の継続のどちらでも最初の機会に取り出す
 * （ツールがキャンセルされると継続を経ずに次の人間のターンへ進むため）。人間のターンで
 * プランのジェネレーターが plan_mode を出した場合は、ここから来た plan_mode の複製は捨てられる。
 */
export function drainPendingPostCompactDeltaAttachments(
  ctx: AttachmentToolUseContext,
): Attachment[] {
  const pending = ctx.pendingPostCompactDeltaAttachments;
  if (!pending || pending.length === 0) {
    ctx.pendingPostCompactDeltaAttachments = null;
    return [];
  }
  ctx.pendingPostCompactDeltaAttachments = null;
  return pending;
}

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Compact recovery attachment generators.
 *
 * These generators are called by the compression pipeline (or the QueryEngine)
 * AFTER a compaction completes, to rebuild the baseline context the LLM needs
 * after its history has been summarized.
 *
 * Spec reference: attachment/08-compact-recovery.md §4.2 – §4.4
 *
 *   createPlanAttachmentIfNeeded()  — restore plan file content (§4.2)
 *   createSkillAttachmentIfNeeded() — restore invoked skill content (§4.4)
 *
 * 日本語
 * 圧縮（compaction）後の復元用添付ジェネレーター群。
 *
 * これらは圧縮が完了した「後」に、圧縮パイプライン（または QueryEngine）から呼ばれ、
 * 履歴が要約された LLM が必要とする基本コンテキストを組み立て直す。
 *
 * 仕様の参照先: attachment/08-compact-recovery.md §4.2 – §4.4
 *
 *   createPlanAttachmentIfNeeded()  — プランファイルの内容を復元する（§4.2）
 *   createSkillAttachmentIfNeeded() — 呼び出し済みスキルの内容を復元する（§4.4）
 */

// 【補足】このファイルの役割:
// - 圧縮で古い履歴が要約に置き換わると、承認済みプランや起動済みスキルの本文が
//   モデルから見えなくなる。それを添付として再注入するための添付オブジェクトを作る。
// - 主な呼び出し元は compression-v2/post-compact-finalize.ts（圧縮後の仕上げ処理）。
// - スキル復元はトークン予算（1 スキルあたり・合計）で上限を設け、圧縮直後に
//   コンテキストウィンドウが再び溢れないようにしている。

import type { Message } from '../../protocol/transcript/message.js';
import { findSkillBodyInHistory } from '../../skills/skillBodyInHistory.js';
import {
  estimateTextTokens,
  limitTextToTokenBudget,
} from '../../utils/tokenCalculation.js';
import {
  PlanFileReferenceAttachment,
  InvokedSkillsAttachment,
} from '../types.js';

// ---------------------------------------------------------------------------
// Token budget constants (mirroring spec §4.4)
// ---------------------------------------------------------------------------
// トークン予算の定数（仕様 §4.4 に合わせたもの）

/** Total token budget for skill restoration. （スキル復元に使うトークン予算の合計） */
const SKILL_TOKEN_BUDGET = 25_000;

/** Per-skill token limit during compact restore. （圧縮後の復元時の、スキル 1 つあたりのトークン上限） */
const PER_SKILL_MAX_TOKENS = 5_000;

// 【補足】切り詰めたスキル本文の末尾に付ける注意書き（モデル向けの英文）。
// 切り詰めた後でも合計が PER_SKILL_MAX_TOKENS に収まるよう、本文側の予算
// TRUNCATED_PREFIX_BUDGET はこの注意書きのトークン数を差し引いて計算している。
const SKILL_TRUNCATION_NOTICE =
  '\n\n[Skill content truncated during compaction recovery. Read the skill file if full instructions are needed.]';

const TRUNCATED_PREFIX_BUDGET =
  PER_SKILL_MAX_TOKENS - estimateTextTokens(SKILL_TRUNCATION_NOTICE);

// ---------------------------------------------------------------------------
// createPlanAttachmentIfNeeded
// ---------------------------------------------------------------------------
// createPlanAttachmentIfNeeded（プラン内容の復元）

/**
 * Create a PlanFileReferenceAttachment for the current plan file, if any.
 *
 * Called after compact to restore the plan content into the new context so
 * the model knows the approved plan without re-reading it.
 *
 * 日本語
 * 現在のプランファイルがあれば、その PlanFileReferenceAttachment を作る。
 *
 * 圧縮後に呼ばれ、プラン内容を新しいコンテキストに戻す。これによりモデルは
 * ファイルを読み直さなくても承認済みのプランを把握できる。
 * 【補足】パスが無い・内容が空・空白だけ、のいずれかなら null を返す（添付しない）。
 *
 * @param planFilePath - Absolute path to the plan file. （プランファイルの絶対パス）
 * @param planContent  - Current plan file content (caller reads from disk). （プランファイルの現在の内容。ディスクからの読み込みは呼び出し側が行う）
 * @returns The attachment, or null if no plan content is available. （添付オブジェクト。プラン内容が無ければ null）
 */
export function createPlanAttachmentIfNeeded(
  planFilePath: string | undefined,
  planContent: string | undefined,
): PlanFileReferenceAttachment | null {
  if (!planFilePath || !planContent || !planContent.trim()) return null;

  return new PlanFileReferenceAttachment({
    type: 'plan_file_reference',
    planFilePath,
    planContent,
  });
}

// ---------------------------------------------------------------------------
// createSkillAttachmentIfNeeded
// ---------------------------------------------------------------------------
// createSkillAttachmentIfNeeded（スキル本文の復元）

/** A skill that was invoked during the current session (caller provides). （現在のセッション中に呼び出されたスキル。呼び出し側が用意する） */
export interface InvokedSkillRecord {
  name: string;
  path: string;
  content: string;
  /** Epoch ms — used to sort most-recently-invoked first. （エポックミリ秒。最近呼び出されたものを先頭に並べるのに使う） */
  invokedAt: number;
}

/**
 * Restore recently invoked skills within the single-skill and total budgets.
 * Keep the invocation cache consistent with the text that survives compaction.
 *
 * 日本語
 * 最近呼び出されたスキルを、1 スキルあたりの予算と合計予算の範囲内で復元する。
 * 呼び出しキャッシュの内容を、圧縮後に残るテキストと一致させておく。
 *
 * 【補足】処理手順:
 *   1. invokedAt の降順（新しい順）に並べる。予算が尽きたとき古いスキルから落ちるようにするため。
 *   2. 圧縮後に残った履歴（retainedHistory）を findSkillBodyInHistory() で調べ、
 *      同じ本文を持つ invoked_skills 添付がすでにあれば（'attachment'）重複注入しない。
 *   3. 本文を PER_SKILL_MAX_TOKENS に収め、超えた場合は注意書き付きで切り詰める。
 *   4. 合計が SKILL_TOKEN_BUDGET を超えるスキルは添付せず、updateCachedBody で
 *      キャッシュを空文字にする。
 *   5. 切り詰めた場合はキャッシュを切り詰め後の本文に更新する。
 * 履歴に本文そのもの（'body'）が残っている場合は、キャッシュとモデルが見ている
 * テキストがすでに一致しているので、キャッシュを書き換えない。
 * updateCachedBody は post-compact-finalize.ts から skillManager.setRenderedBody() として渡される。
 * 【推測】キャッシュをモデルに見えている本文と一致させるのは、スキル再起動時の
 * 「同じ本文がすでにコンテキストにあるか」の重複判定（inlineSkillActivation.ts）を正しく保つため。
 */
export function createSkillAttachmentIfNeeded(
  invokedSkills: readonly InvokedSkillRecord[],
  retainedHistory: readonly Message[] = [],
  updateCachedBody?: (name: string, content: string) => void,
): InvokedSkillsAttachment | null {
  const sorted = [...invokedSkills].sort((a, b) => b.invokedAt - a.invokedAt);
  const skills: InvokedSkillsAttachment['skills'] = [];
  let totalTokens = 0;

  for (const skill of sorted) {
    if (!skill.content) continue;
    const copy = findSkillBodyInHistory(retainedHistory, skill.content);
    if (copy === 'attachment') continue;

    const fitted = limitTextToTokenBudget(skill.content, PER_SKILL_MAX_TOKENS);
    const content = fitted.truncated
      ? limitTextToTokenBudget(fitted.text, TRUNCATED_PREFIX_BUDGET).text +
        SKILL_TRUNCATION_NOTICE
      : fitted.text;
    const tokens = estimateTextTokens(content);

    if (totalTokens + tokens > SKILL_TOKEN_BUDGET) {
      if (copy !== 'body') updateCachedBody?.(skill.name, '');
      continue;
    }

    skills.push({ name: skill.name, path: skill.path, content });
    totalTokens += tokens;
    if (copy !== 'body' && content !== skill.content) {
      updateCachedBody?.(skill.name, content);
    }
  }

  if (skills.length === 0) return null;
  return new InvokedSkillsAttachment({ type: 'invoked_skills', skills });
}

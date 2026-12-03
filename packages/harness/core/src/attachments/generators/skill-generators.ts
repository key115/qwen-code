/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Skill-related attachment generators.
 *
 * Generates skill_listing attachments for the LLM, using delta logic to
 * avoid re-sending unchanged skill lists.
 *
 * 日本語
 * スキル関連の添付ジェネレーター群。
 *
 * LLM 向けの skill_listing 添付を生成する。差分ロジックを使い、変化のないスキル一覧を
 * 送り直さないようにする。
 */

// 【補足】このファイルの役割:
// - モデルが使えるスキル（Skill ツールで起動できる手順書）の「名前: 説明」一覧を作って添付する。
// - コンテキストウィンドウの一定割合（budgetFraction）を超える場合は、利用頻度の高い順に説明を残し、
//   残りは名前だけにする「ソフト予算」で縮める（名前は必ず全件残す）。
// - getSkillListingAttachments() は attachments/get-attachments.ts の getAttachments()（Layer 2）と
//   compression-v2/post-compact-finalize.ts（圧縮後の再告知）から、getSkillListingConfig() は
//   input/processor.ts・event-bus/llm/request-preparation.ts・harness/cli の TUI から呼ばれる。
// - 送信済みのスキル名はエージェントごと（メイン／各サブエージェント）に ctx.sentSkillNames で管理する。

import {
  type AttachmentToolUseContext,
  SkillListingAttachment,
  InvokedSkillsAttachment,
} from '../types.js';
import type { SkillDefinition } from '@qwen-code/resource';
import stringWidth from 'string-width';
import { sha1 } from '../../utils/paths.js';
import { truncateString } from '../../utils/textUtils.js';
import type { Config } from '../../config/config.js';
import type { Model } from '../../provider/model/model.js';
import { getSkillListingColumnsPerToken } from '../../config/models.js';

import {
  DEFAULT_SKILL_LISTING_MAX_DESC_CHARS,
  DEFAULT_SKILL_LISTING_BUDGET_FRACTION,
} from '../../skills/skillListingDefaults.js';

/** Options for skill listing generation, sourced from settings and the model. （スキル一覧の生成オプション。設定とモデル情報から得る） */
export interface SkillListingConfig {
  /** 仅控制既有增量发送策略；简介预算始终保留全部名称。 （既存の差分送信方式だけを切り替える。説明文の予算では常に全スキル名を残す） */
  // 【注意: 実装との差異】formatSkillListing() では preserveNames が true のとき
  // 「(agent: xxx)」の付記も省かれるため、送信方式以外にも影響している。
  preserveNames?: boolean;
  contextWindowTokens?: number;
  /** 当前模型的显示列估算。 （現在のモデルにおける、1 トークンあたりの表示列数の見積もり） */
  columnsPerToken?: 3 | 4;
  getUsageScore?: (name: string) => number;
  /** 单项简介字符上限，包含截断省略号。 （1 項目あたりの説明文の文字数上限。切り詰め時の省略記号を含む） */
  maxDescChars?: number;
  /** 上下文预算比例；零值使用最小软预算，仍保留全部名称。 （コンテキストに対する予算の割合。0 なら最小のソフト予算を使うが、全スキル名は残す） */
  budgetFraction?: number;
  /** Per-skill visibility overrides (for 'name-only' handling in listing). （スキルごとの表示設定の上書き。一覧で 'name-only' を扱うため） */
  visibilityOverrides?: Record<string, string>;
  /** Resolve source-aware visibility through the same manager as discovery. （発見処理と同じマネージャーを通して、出所を考慮した表示設定を解決する） */
  getVisibilityOverride?: (name: string) => string | undefined;
}

/** Shared options for all skill-listing entry points. （スキル一覧のすべての入口で共有するオプションを組み立てる） */
// 【補足】設定値（説明文の上限・予算割合・表示上書き）に、モデル情報（コンテキストウィンドウ長、
// 1 トークンあたりの列数）とスキルマネージャーのコールバック（利用スコア・表示設定）を加えて返す。
// モデル情報の取得が非同期（getModel）なので async 関数になっている。
export async function getSkillListingConfig(
  config: Config,
  options: {
    model?: string;
    modelEntry?: Model;
    contextWindowTokens?: number;
  } = {},
): Promise<SkillListingConfig> {
  const settings: SkillListingConfig = {
    maxDescChars: config.getSkillListingMaxDescChars(),
    budgetFraction: config.getSkillListingBudgetFraction(),
    visibilityOverrides: config.getSkillVisibilityOverrides(),
  };
  const manager = config.getSkillManager();
  const model = options.model ?? config.getModel();
  const modelEntry =
    options.modelEntry ??
    (await config.getModelProviderManager().getModel(model));
  return {
    ...settings,
    preserveNames: true,
    contextWindowTokens:
      options.contextWindowTokens ??
      config.getEffectiveContextWindow?.(modelEntry),
    columnsPerToken: getSkillListingColumnsPerToken(modelEntry, model),
    getUsageScore: (name) => manager.getUsageScore(name),
    getVisibilityOverride: (name) => manager.getSkillVisibilityOverride(name),
  };
}

/**
 * Format a list of skills into a human-readable listing for the LLM.
 * The input is expected to already be the model-visible set
 * (see SkillManager.getModelVisibleSkills), so no further invocation
 * filtering happens here.
 * Skills with 'name-only' visibility override show only their name.
 *
 * 日本語
 * スキルの一覧を、LLM 向けの人が読める形式に整形する。
 * 入力はすでにモデルに見せてよい集合（SkillManager.getModelVisibleSkills を参照）である
 * 前提なので、ここでは呼び出し可否による追加の絞り込みは行わない。
 * 表示設定が 'name-only' に上書きされたスキルは名前だけを表示する。
 *
 * 【補足】ソフト予算の手順:
 *   1. 全行（名前: 説明）の表示幅の合計を stringWidth（全角文字を 2 列と数える）で求める。
 *   2. 上限列数 = コンテキスト長 × 1 トークンあたりの列数 × budgetFraction。
 *   3. 超えた場合、組み込みスキルと name-only 以外を名前だけの行にした「最小形」を作る。
 *   4. 残りの列数の範囲で、利用スコアの高いスキルから順に説明付きの行へ戻す。
 */
function formatSkillListing(
  skills: SkillDefinition[],
  config?: SkillListingConfig,
): string {
  if (skills.length === 0) {
    return 'No skills are currently available.';
  }

  const maxDescChars =
    config?.maxDescChars ?? DEFAULT_SKILL_LISTING_MAX_DESC_CHARS;
  const visibility = (name: string) =>
    config?.getVisibilityOverride
      ? config.getVisibilityOverride(name)
      : config?.visibilityOverrides?.[name];

  const lines = skills.map((s) => {
    // 'name-only' override: list name without description
    // 'name-only' 上書き: 説明なしで名前だけを並べる
    if (visibility(s.name) === 'name-only') {
      return `- ${s.name}`;
    }

    // SK25: combine description + whenToUse, then truncate
    // SK25: description と whenToUse（いつ使うか）を連結してから切り詰める
    // 【補足】'…' は省略記号「…」。maxDescChars には省略記号の 1 文字も含める。
    const desc = s.whenToUse
      ? `${s.description} - ${s.whenToUse}`
      : s.description;
    const shortened =
      desc.length > maxDescChars
        ? truncateString(desc, Math.max(0, maxDescChars - 1), '') + '\u2026'
        : desc;
    const line = `- ${s.name}: ${shortened}`;
    // 保留旧入口的子 Agent 提示，不改变现有发送策略。
    // 旧来の入口向けのサブエージェントの付記（agent: ...）は残し、既存の送信方式は変えない。
    return s.agent && !config?.preserveNames
      ? `${line} (agent: ${s.agent})`
      : line;
  });

  let listing = lines.join('\n');
  const budgetFraction =
    config?.budgetFraction ?? DEFAULT_SKILL_LISTING_BUDGET_FRACTION;
  const estimatedContextTokens = config?.contextWindowTokens ?? 200_000;
  const maxColumns = Math.max(
    1,
    Math.floor(
      estimatedContextTokens * (config?.columnsPerToken ?? 4) * budgetFraction,
    ),
  );
  const lineWidths = lines.map((line) => stringWidth(line));
  const listingWidth = lineWidths.reduce(
    (sum, width) => sum + width,
    lines.length - 1,
  );
  if (listingWidth > maxColumns) {
    // 所有入口统一使用软预算：保留名称、内置简介和显式 name-only。
    // すべての入口で共通のソフト予算を使う: 名前、組み込みスキルの説明、明示的な name-only は残す。
    const minimal = skills.map((skill, i) =>
      skill.isBuiltin || visibility(skill.name) === 'name-only'
        ? lines[i]
        : `- ${skill.name}`,
    );
    const minimalWidths = minimal.map((line) => stringWidth(line));
    let remaining =
      maxColumns -
      minimalWidths.reduce((sum, width) => sum + width, lines.length - 1);
    const candidates = skills
      .map((skill, index) => ({
        index,
        score: config?.getUsageScore?.(skill.name) ?? 0,
      }))
      .filter(({ index }) => minimal[index] !== lines[index]);
    candidates.sort((a, b) => b.score - a.score);
    for (const { index } of candidates) {
      const extra = lineWidths[index] - minimalWidths[index];
      if (extra <= remaining) {
        remaining -= extra;
        minimal[index] = lines[index];
      }
    }
    listing = minimal.join('\n');
  }

  return listing;
}

/** Key under which an agent's already-sent skill names are tracked. （エージェントごとの送信済みスキル名を追跡するためのキー。メインエージェントは 'main'） */
export function skillListingScopeKey(ctx: AttachmentToolUseContext): string {
  return ctx.agentId ?? 'main';
}

/**
 * Reset the skill listing delta tracking state.
 *
 * Should be called after compaction: the previous listing lived in the
 * discarded prefix, so the next generator call must re-emit the full list.
 * The fingerprint is dropped too so an identical listing is not suppressed.
 *
 * 日本語
 * スキル一覧の差分追跡状態をリセットする。
 *
 * 圧縮の後に呼ぶこと: 以前の一覧は破棄されたプレフィックス側にあったので、次の
 * ジェネレーター呼び出しで一覧全体を出し直す必要がある。同一の一覧が抑止されないよう、
 * フィンガープリントも破棄する。
 * 【補足】呼び出し元は compression-v2/post-compact-finalize.ts。リセット後、同ファイルが
 * getSkillListingAttachments() を初回扱いで再実行して一覧を出し直す。
 */
export function resetSkillListingState(ctx: AttachmentToolUseContext): void {
  const agentId = skillListingScopeKey(ctx);
  ctx.sentSkillNames.delete(agentId);
  ctx.sentSkillListingFingerprints?.delete(agentId);
}

/**
 * Generate skill listing attachments for the current agent turn.
 *
 * Interactive discovery sends only names never sent in this agent scope.
 * Legacy entry points also resend on removals.
 *
 * 日本語
 * 現在のエージェントのターン向けに、スキル一覧の添付を生成する。
 *
 * 対話的な発見（preserveNames=true）では、このエージェントのスコープでまだ一度も
 * 送っていない名前だけを送る。旧来の入口では、スキルが削除された場合にも送り直す。
 *
 * 【補足】2 つのモード:
 *   - preserveNames=true（getSkillListingConfig() 経由の現行経路）: 未送信の名前だけを追加送信する。
 *     削除は告知しない。送信済み集合は増える一方。
 *   - それ以外（旧来の経路）: 追加があれば差分、削除があるか初回なら一覧全体を送り直す。
 * 最後に「full/delta の別 + 内容」の SHA-1 フィンガープリントを前回と比べ、同一なら送らない
 * （ホットリロードで送信済み名がクリアされても、同じ一覧の重複送信を防ぐ）。
 *
 * @param ctx - Tool use context (contains sentSkillNames for dedup) （ツール実行コンテキスト。重複排除用の sentSkillNames を持つ）
 * @param skills - Current list of enabled skills from SkillManager.getSkills() （SkillManager.getSkills() から得た、現在有効なスキルの一覧）
 * @param isInitialTurn - True if this is the first turn for this agent （このエージェントの最初のターンなら true）
 * @param config - Optional skill listing config from settings （設定由来のスキル一覧オプション。省略可）
 */
export async function getSkillListingAttachments(
  ctx: AttachmentToolUseContext,
  skills: SkillDefinition[],
  isInitialTurn: boolean = false,
  config?: SkillListingConfig,
): Promise<SkillListingAttachment[]> {
  const agentId = skillListingScopeKey(ctx);
  const sentNames = ctx.sentSkillNames.get(agentId) ?? new Set<string>();
  let skillsToSend: SkillDefinition[];
  let isFullResend: boolean;

  if (config?.preserveNames) {
    ctx.sentSkillNames.set(agentId, sentNames);
    skillsToSend = skills.filter((skill) => !sentNames.has(skill.name));
    if (skillsToSend.length === 0) return [];
    isFullResend = sentNames.size === 0;
    for (const skill of skillsToSend) sentNames.add(skill.name);
  } else {
    const currentNames = new Set(skills.map((s) => s.name));

    // Check if anything changed
    // 何か変化があったかを確認する
    const hasNew = skills.some((s) => !sentNames.has(s.name));
    let hasRemoved = false;
    for (const n of sentNames) {
      if (!currentNames.has(n)) {
        hasRemoved = true;
        break;
      }
    }

    // `sentNames` is the source of truth for what the model has already seen —
    // it survives resume via transcript restore, so an "initial" turn with a
    // restored listing must not resend.
    // `sentNames` は、モデルがすでに見たものについての信頼できる情報源である —
    // トランスクリプトの復元によって resume 後も残るので、一覧が復元済みの「初回」ターンで
    // 送り直してはならない。
    if (!hasNew && !hasRemoved && (!isInitialTurn || sentNames.size > 0)) {
      // No change — don't resend
      // 変化なし — 送り直さない
      return [];
    }

    // Update sent names
    // 送信済みの名前を更新する
    ctx.sentSkillNames.set(agentId, currentNames);

    // On initial turn or when skills were removed, send the full list.
    // Otherwise, send only newly added skills (delta) to save context tokens.
    // 初回ターンかスキルが削除された場合は一覧全体を送る。
    // それ以外は、コンテキストのトークンを節約するため新しく追加されたスキル（差分）だけを送る。
    isFullResend = isInitialTurn || sentNames.size === 0 || hasRemoved;
    skillsToSend = isFullResend
      ? skills
      : skills.filter((s) => !sentNames.has(s.name));
  }

  const content = formatSkillListing(skillsToSend, config);
  const names = skillsToSend.map((skill) => skill.name);

  // A hot reload clears the sent names so the next turn can resend. When the
  // reload left the listing identical, resending it would only repeat context
  // the model already has, so the fingerprint gate stops it here.
  // ホットリロードは送信済みの名前をクリアするので、次のターンで送り直しが起き得る。
  // リロード後も一覧が同一なら、送り直してもモデルがすでに持つコンテキストを繰り返すだけなので、
  // ここでフィンガープリントによる関門が止める。
  const fingerprint = sha1(
    `${isFullResend ? 'full' : 'delta'}\u0000${content}`,
  );
  const fingerprints =
    ctx.sentSkillListingFingerprints ??
    (ctx.sentSkillListingFingerprints = new Map<string, string>());
  if (fingerprints.get(agentId) === fingerprint) {
    return [];
  }
  fingerprints.set(agentId, fingerprint);

  return [
    new SkillListingAttachment({
      type: 'skill_listing',
      content,
      names,
      skillCount: names.length,
      isInitial: isFullResend,
    }),
  ];
}

/**
 * Generate an InvokedSkillsAttachment for skills that have been activated
 * in this session. Used after compact to restore skill context.
 *
 * 日本語
 * このセッションで起動されたスキルについて InvokedSkillsAttachment を生成する。
 * 圧縮後にスキルのコンテキストを復元するために使う。
 * 【補足】このパッケージ内の本番コードでの呼び出しは見当たらず、attachments/index.ts から
 * export されているのみ。圧縮後の実際の復元は compact-generators.ts の
 * createSkillAttachmentIfNeeded()（トークン予算付き）が担っている。
 */
export function buildInvokedSkillsAttachment(
  invokedSkills: Array<{ name: string; path: string; content: string }>,
): InvokedSkillsAttachment | null {
  if (invokedSkills.length === 0) return null;
  return new InvokedSkillsAttachment({
    type: 'invoked_skills',
    skills: invokedSkills,
  });
}

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Plan mode attachment generators.
 *
 * Four generators, each with a distinct responsibility:
 *
 *   getPlanModeAttachments()          — periodic throttled reminder (plan_mode full/sparse)
 *   getPlanModeReentryAttachment()    — one-shot reentry notification (plan_mode_reentry)
 *   getPlanModeExitAttachment()       — one-shot exit notification (plan_mode_exit)
 *   getPlanModeInterTurnAttachment()  — lightweight sparse reminder between tool rounds
 *
 * Throttle / cycling rules (spec: plan-attachment-analysis.md §4.1):
 *   TURNS_BETWEEN_ATTACHMENTS     = 5   (human turns between injections)
 *   FULL_REMINDER_EVERY_N         = 5   (every 5th attachment is 'full', rest 'sparse')
 *
 * State ownership:
 *   - Turn counting / increment lives in getAttachments() (human-turn boundary),
 *     not inside generators, to keep generator side-effects minimal.
 *   - Mode lifecycle flags (exit, reentry) live in PlanStateManager (per-session).
 *   - Plan active state is read from PlanStateManager (the single source of
 *     truth); permission mode is not consulted, since plan is not a permission
 *     mode value.
 *
 * 日本語
 * プランモード（plan mode）の添付ジェネレーター群。
 *
 * 4 つのジェネレーターがあり、それぞれ別の責務を持つ:
 *
 *   getPlanModeAttachments()          — 間引き付きの定期リマインダー（plan_mode の full/sparse）
 *   getPlanModeReentryAttachment()    — 一度だけの再突入通知（plan_mode_reentry）
 *   getPlanModeExitAttachment()       — 一度だけの終了通知（plan_mode_exit）
 *   getPlanModeInterTurnAttachment()  — ツール実行の合間に出す軽量な sparse リマインダー
 *
 * 間引き・切り替えの規則（仕様: plan-attachment-analysis.md §4.1）:
 *   TURNS_BETWEEN_ATTACHMENTS     = 5   （注入と注入の間に必要な人間のターン数）
 *   FULL_REMINDER_EVERY_N         = 5   （5 回に 1 回は 'full'、残りは 'sparse'）
 *
 * 状態の持ち主:
 *   - ターン数の計数・加算は、ジェネレーターの副作用を最小限にするため、ジェネレーター内では
 *     なく getAttachments()（人間のターンの境界）で行う。
 *   - モードのライフサイクルのフラグ（終了・再突入）は PlanStateManager（セッション単位）が持つ。
 *   - プランが有効かどうかは PlanStateManager（唯一の信頼できる情報源）から読む。
 *     プランは権限モードの値ではないので、権限モードは参照しない。
 *
 * 【注意: 実装との差異】このファイルには 5 つ目のジェネレーター
 * getVerifyPlanReminderAttachment()（プラン終了後の検証リマインダー）もある。また、
 * それは内部で planStateManager.incrementTurnsSincePlanExit() を呼んでカウンターを加算しており、
 * 「計数はジェネレーター内で行わない」という上記の方針の例外になっている。
 */

// 【補足】このファイルの役割:
// - プランモード（コードを変更せず、調査と計画立案だけを行うモード）中に、モデルへ
//   「今はプランモードであり、計画はこのファイルに書くこと」を定期的に思い出させる添付を作る。
// - 人間のターン用（getPlanModeAttachments / Reentry / Exit / VerifyPlanReminder）は
//   attachments/get-attachments.ts の getAttachments() の Layer 2 から、ツール実行の合間用
//   （getPlanModeInterTurnAttachment）は同関数の input === null の経路から呼ばれる。
// - プランファイルのパスは PlanStateManager.getPlanFilePath() が plansDir・セッション ID・
//   （サブエージェントなら）エージェント ID から決める。

import { fileExistsSync } from '../../utils/fsOperations.js';
import {
  type AttachmentToolUseContext,
  type AttachmentExternalContext,
  PlanModeAttachment,
  PlanModeReentryAttachment,
  PlanModeExitAttachment,
  VerifyPlanReminderAttachment,
} from '../types.js';
import type { PlanStateManager } from '../../plan/planStateManager.js';
import type { Message } from '../../protocol/transcript/message.js';
import { getAvailableAgentTypeNames } from './agent-generators.js';

// ── Constants ─────────────────────────────────────────────────────────────────
// ── 定数の定義 ──

export const PLAN_MODE_ATTACHMENT_CONFIG = {
  /** Minimum human turns between plan_mode attachment injections. （plan_mode 添付を注入する間隔として必要な、人間のターン数の最小値） */
  TURNS_BETWEEN_ATTACHMENTS: 5,
  /** Emit a 'full' reminder once every N attachments; all others are 'sparse'. （N 回に 1 回 'full' リマインダーを出し、それ以外は 'sparse' にする） */
  FULL_REMINDER_EVERY_N_ATTACHMENTS: 5,
} as const;

// ── getPlanModeAttachments ────────────────────────────────────────────────────
// ── getPlanModeAttachments（定期リマインダー） ──

/**
 * Emit a periodic plan_mode attachment when plan mode is active.
 *
 * The plan attachment count (for full/sparse cycling) and the turn distance
 * since the last attachment (for throttling) are both derived from messages[],
 * so they survive resume without any persistent counter state.
 *
 * Injection is throttled to once every TURNS_BETWEEN_ATTACHMENTS human turns
 * (or on the very first turn after entering plan mode).
 *
 * The reminderType cycles: 'full' on count 1, 6, 11, … ('sparse' otherwise).
 *
 * 日本語
 * プランモードが有効なとき、plan_mode 添付を定期的に出力する。
 *
 * プラン添付の通算数（full/sparse の切り替え用）と、直近の添付からのターン距離（間引き用）は
 * どちらも messages[] から導出するので、永続的なカウンター状態なしで再開（resume）後も維持される。
 *
 * 注入は TURNS_BETWEEN_ATTACHMENTS 回の人間のターンにつき 1 回に間引かれる
 * （プランモードに入った直後の最初のターンは例外で必ず注入する）。
 *
 * reminderType は循環する: 通算 1, 6, 11, … 回目は 'full'、それ以外は 'sparse'。
 *
 * 【補足】get-attachments.ts では getPlanModeReentryAttachment() を先に試し、
 * 再突入通知が出た場合はこの関数を呼ばない（両者は排他）。
 *
 * @param ctx              Per-agent mutable attachment context. （エージェントごとの可変な添付コンテキスト）
 * @param externalCtx      Read-only runtime snapshot (permissionMode, sessionId, etc.). （読み取り専用の実行時スナップショット。permissionMode、sessionId など）
 * @param planStateManager Session-scoped plan lifecycle state. （セッション単位のプランのライフサイクル状態）
 * @param messages         Current conversation history (used to derive counts). （現在の会話履歴。各カウントの導出に使う）
 */
export function getPlanModeAttachments(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
  planStateManager: PlanStateManager,
  messages?: readonly Message[],
): PlanModeAttachment[] {
  if (!externalCtx) return [];
  // Plan is an independent state; check planStateManager instead of permissionMode.
  // プランは独立した状態なので、permissionMode ではなく planStateManager を確認する。
  if (!planStateManager.isActive) return [];

  const plansDir = externalCtx.plansDir;
  const sessionId = externalCtx.sessionId;
  if (!plansDir || !sessionId) return [];

  // ── Throttle: count human turns since last plan_mode or plan_mode_reentry ──
  // ── 間引き: 直近の plan_mode または plan_mode_reentry 以降の人間のターン数を数える ──
  const { turnCount, foundPlanAttachment } =
    countTurnsSinceLastPlanAttachment(messages);
  if (
    foundPlanAttachment &&
    turnCount < PLAN_MODE_ATTACHMENT_CONFIG.TURNS_BETWEEN_ATTACHMENTS
  ) {
    return [];
  }

  // ── Full/sparse cycling: count plan_mode attachments since last exit ──
  // When no prior plan attachment exists this is unambiguously attachment #1;
  // skip the second scan entirely.
  // ── full/sparse の切り替え: 直近の終了以降の plan_mode 添付の数を数える ──
  // 以前のプラン添付が無い場合は、明らかに 1 回目の添付なので 2 回目の走査は丸ごと省く。
  const attachmentCount = foundPlanAttachment
    ? countPlanAttachmentsSinceLastExit(messages) + 1
    : 1;
  const reminderType: 'full' | 'sparse' =
    attachmentCount %
      PLAN_MODE_ATTACHMENT_CONFIG.FULL_REMINDER_EVERY_N_ATTACHMENTS ===
    1
      ? 'full'
      : 'sparse';

  const planFilePath = planStateManager.getPlanFilePath(
    plansDir,
    sessionId,
    planScopedAgentId(ctx),
  );
  // 【補足】プランファイルがすでにあるかどうかで、リマインダーの文面（新規作成か追記・編集か）が変わる。
  // 利用可能なサブエージェント名も渡し、調査を委譲できることをモデルに伝える。
  const planExists = fileExistsSync(planFilePath);
  const availableAgentTypes = getAvailableAgentTypeNames(externalCtx);

  return [
    new PlanModeAttachment({
      type: 'plan_mode' as const,
      reminderType,
      isActive: true,
      isSubAgent: !ctx.isMainAgent,
      planFilePath,
      planExists,
      ...(ctx.config?.isAsyncUserInteractionEnabled() ? { asyncUserInteraction: true } : {}),
      interviewPhase: planStateManager.interviewPhaseEnabled,
      phase4Variant: planStateManager.phase4Variant,
      ...(availableAgentTypes ? { availableAgentTypes } : {}),
    }),
  ];
}

// ── getPlanModeReentryAttachment ──────────────────────────────────────────────
// ── getPlanModeReentryAttachment（再突入の通知） ──

/**
 * Emit a one-shot plan_mode_reentry attachment when the user re-enters plan
 * mode after having previously exited it.
 *
 * Consumes the reentryPending flag from PlanStateManager (one-shot: returns
 * [] on all subsequent calls until enter() fires again after a new exit).
 *
 * 日本語
 * ユーザーが一度プランモードを抜けた後に再び入ったとき、一度だけ plan_mode_reentry 添付を出力する。
 *
 * PlanStateManager の reentryPending フラグを消費する（一度きり: 新たな終了の後に
 * enter() が再び呼ばれるまで、以降の呼び出しはすべて [] を返す）。
 * 【補足】添付の文面（models/plan-attachments.ts）は「以前のプランファイルがある」ことを伝え、
 * まずそれを読み、今回の依頼が別タスクなら上書き、同じタスクの続きなら修正するよう指示する。
 */
export function getPlanModeReentryAttachment(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
  planStateManager: PlanStateManager,
): PlanModeReentryAttachment[] {
  // Bail out WITHOUT consuming the flag so it can be retried on the next turn.
  // フラグを消費「せずに」抜ける。次のターンで再試行できるようにするため。
  const plansDir = externalCtx?.plansDir;
  const sessionId = externalCtx?.sessionId;
  if (!plansDir || !sessionId) return [];

  if (!planStateManager.consumeReentryFlag()) return [];

  const planFilePath = planStateManager.getPlanFilePath(
    plansDir,
    sessionId,
    planScopedAgentId(ctx),
  );

  return [
    new PlanModeReentryAttachment({
      type: 'plan_mode_reentry' as const,
      planFilePath,
    }),
  ];
}

// ── getPlanModeExitAttachment ─────────────────────────────────────────────────
// ── getPlanModeExitAttachment（終了の通知） ──

/**
 * Emit a one-shot plan_mode_exit attachment on the turn after plan mode exits.
 *
 * Consumes the exitAttachmentFlag from PlanStateManager.
 *
 * Race-condition guard: if the user re-entered plan mode before this turn ran
 * (permissionMode === 'plan'), we discard the flag and return [] to avoid
 * sending a misleading "you have exited plan mode" message while still in it.
 *
 * 日本語
 * プランモードが終了した次のターンで、一度だけ plan_mode_exit 添付を出力する。
 *
 * PlanStateManager の exitAttachmentFlag を消費する。
 *
 * 競合状態への対策: このターンが実行される前にユーザーが再びプランモードに入っていた場合
 * （permissionMode === 'plan'）、フラグを捨てて [] を返す。まだプランモード中なのに
 * 「プランモードを終了しました」という誤解を招くメッセージを送らないため。
 *
 * 【注意: 実装との差異】実装は permissionMode ではなく planStateManager.isActive で
 * 再突入を判定している（ファイル冒頭の方針どおり、プランは権限モードの値ではない）。
 * 【補足】ツール実行の合間に終了した場合は、get-attachments.ts の inter-turn 経路が先に
 * plan_mode_exit を出してフラグを消費するので、この関数との二重通知は起きない。
 */
export function getPlanModeExitAttachment(
  ctx: AttachmentToolUseContext,
  externalCtx: AttachmentExternalContext | undefined,
  planStateManager: PlanStateManager,
): PlanModeExitAttachment[] {
  if (!planStateManager.consumeExitAttachmentFlag()) return [];

  // Plan state is managed by planStateManager, not by permissionMode value.
  // プランの状態は permissionMode の値ではなく planStateManager が管理する。
  if (planStateManager.isActive) return [];

  const plansDir = externalCtx?.plansDir;
  const sessionId = externalCtx?.sessionId;

  let planFilePath = '';
  let planExists = false;

  if (plansDir && sessionId) {
    planFilePath = planStateManager.getPlanFilePath(
      plansDir,
      sessionId,
      planScopedAgentId(ctx),
    );
    planExists = fileExistsSync(planFilePath);
  }

  return [
    new PlanModeExitAttachment({
      type: 'plan_mode_exit' as const,
      planFilePath,
      planExists,
    }),
  ];
}

// ── getPlanModeInterTurnAttachment ────────────────────────────────────────────
// ── getPlanModeInterTurnAttachment（ツール実行の合間のリマインダー） ──

/**
 * Emit a plan_mode reminder between tool rounds (inter-turn).
 *
 * This is called by agent-loop after each tool-execution cycle to keep the model
 * aware it is still in plan mode, even deep into a long tool chain.
 *
 * Design constraints:
 *   - Does NOT touch throttle counters (those are human-turn only).
 *   - Reads the current plan-active state from getAttachments(), plus
 *     currentPlanFilePath and planModeJustEntered from ctx.
 *
 * Reminder type:
 *   - 'full'   when planModeJustEntered=true (first inter-turn after entering
 *              plan mode mid-turn via enter_plan_mode tool — model needs the
 *              complete 5-phase workflow instructions in the same turn)
 *   - 'sparse' for all subsequent inter-turn calls
 *
 * Returns [] when plan mode is not active.
 *
 * 日本語
 * ツール実行の合間（inter-turn）に plan_mode リマインダーを出力する。
 *
 * agent-loop がツール実行のサイクルごとに呼び出し、長いツール呼び出しの連鎖の
 * 奥深くでも、モデルがまだプランモード中であることを意識し続けられるようにする。
 *
 * 設計上の制約:
 *   - 間引き用のカウンターには触れない（それらは人間のターン専用）。
 *   - 現在のプラン有効状態は getAttachments() から受け取り、currentPlanFilePath と
 *     planModeJustEntered は ctx から読む。
 *
 * リマインダーの種類:
 *   - 'full'   planModeJustEntered=true のとき（ターン途中で enter_plan_mode ツールにより
 *              プランモードに入った直後の最初の inter-turn — モデルは同じターン内で
 *              5 フェーズのワークフローの完全な指示を必要とする）
 *   - 'sparse' それ以降の inter-turn 呼び出しすべて
 *
 * プランモードが有効でなければ [] を返す。
 *
 * 【補足】実際の呼び出し元は get-attachments.ts の getAttachments() の input === null 経路
 * （agent-loop がツールラウンド後に呼ぶ）で、1 アシスタントターンにつき最大 1 回に制限されている。
 * ホットパスなので planExists は常に false とし、ファイル存在確認（同期 I/O）を省いている。
 */
export function getPlanModeInterTurnAttachment(
  isPlanActive: boolean,
  isMainAgent?: boolean,
  planFilePath?: string,
  justEntered?: boolean,
  availableAgentTypes?: string[],
  asyncUserInteraction = false,
): PlanModeAttachment[] {
  if (!isPlanActive) return [];

  return [
    new PlanModeAttachment({
      type: 'plan_mode' as const,
      reminderType: justEntered ? 'full' : 'sparse',
      isActive: true,
      isSubAgent: !isMainAgent,
      planFilePath: planFilePath ?? '',
      planExists: false,
      ...(asyncUserInteraction ? { asyncUserInteraction: true } : {}),      ...(availableAgentTypes ? { availableAgentTypes } : {}),
    }),
  ];
}

// ── Helpers ───────────────────────────────────────────────────────────────────
// ── ヘルパー ──

/**
 * Returns the agent ID to scope the plan file path to.
 * Main agent uses undefined (the root plan file); sub-agents use their own ID.
 *
 * 日本語
 * プランファイルのパスを区別するためのエージェント ID を返す。
 * メインエージェントは undefined（ルートのプランファイル）、サブエージェントは自身の ID を使う。
 */
function planScopedAgentId(ctx: AttachmentToolUseContext): string | undefined {
  return ctx.isMainAgent ? undefined : ctx.agentId;
}

/**
 * Count human turns since the last plan_mode or plan_mode_reentry attachment.
 *
 * Iterates backwards from the end of messages[]. Counts non-tool-result user
 * messages as "human turns". Stops when it hits a plan_mode, plan_mode_reentry,
 * or plan_mode_exit attachment (the exit boundary prevents scanning the entire
 * history in sessions that left plan mode long ago).
 *
 * 日本語
 * 直近の plan_mode または plan_mode_reentry 添付以降の、人間のターン数を数える。
 *
 * messages[] の末尾から逆順に走査する。ツール結果ではないユーザーメッセージを
 * 「人間のターン」として数える。plan_mode・plan_mode_reentry・plan_mode_exit の
 * いずれかの添付に当たったら停止する（終了の境界があることで、ずっと前にプランモードを
 * 抜けたセッションで履歴全体を走査せずに済む）。
 */
function countTurnsSinceLastPlanAttachment(
  messages: readonly Message[] | undefined,
): {
  turnCount: number;
  foundPlanAttachment: boolean;
} {
  if (!messages || messages.length === 0) {
    return { turnCount: 0, foundPlanAttachment: false };
  }

  let turnCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];

    if (msg.type === 'attachment') {
      const { type } = msg.attachment;
      if (type === 'plan_mode' || type === 'plan_mode_reentry') {
        return { turnCount, foundPlanAttachment: true };
      }
      if (type === 'plan_mode_exit') break;
    } else if (
      msg.type === 'user' &&
      !msg.sourceToolAssistantUUID // skip tool-result user messages （ツール結果のユーザーメッセージは除く）
    ) {
      turnCount++;
    }
  }

  return { turnCount, foundPlanAttachment: false };
}

/**
 * Count plan_mode attachments since the last plan_mode_exit (or from session
 * start if no exit has occurred).
 *
 * Drives the full/sparse cycling: count % N === 1 → full.
 * The cycle resets each time the user exits and re-enters plan mode.
 *
 * 日本語
 * 直近の plan_mode_exit 以降（終了がまだなければセッション開始以降）の plan_mode 添付の数を数える。
 *
 * full/sparse の切り替えを決める: count % N === 1 なら full。
 * ユーザーがプランモードを抜けて再び入るたびに周期はリセットされる。
 */
function countPlanAttachmentsSinceLastExit(
  messages: readonly Message[] | undefined,
): number {
  if (!messages || messages.length === 0) return 0;

  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];

    if (msg.type === 'attachment') {
      const { type } = msg.attachment;
      if (type === 'plan_mode_exit') break;
      if (type === 'plan_mode') count++;
    }
  }

  return count;
}

// ── getVerifyPlanReminderAttachment ───────────────────────────────────────────
// ── getVerifyPlanReminderAttachment（プラン検証のリマインダー） ──

/**
 * Emit a verify_plan_reminder attachment every 10 human turns after plan mode exit.
 *
 * Increments the turn counter and returns the attachment when the counter
 * hits a multiple of 10. Returns [] for all other turns and when still in
 * plan mode.
 *
 * 日本語
 * プランモード終了後、人間のターン 10 回ごとに verify_plan_reminder 添付を出力する。
 *
 * ターンカウンターを加算し、カウンターが 10 の倍数になったら添付を返す。それ以外の
 * ターンや、まだプランモード中のときは [] を返す。
 * 【補足】承認されたプランどおりに実装が進んでいるかをモデルに確認させるためのもの。
 * カウンターは PlanStateManager（プロセス内メモリ）にあるため、他のプラン系と違い
 * resume では引き継がれない【推測】。セッション中に一度もプランを終了していなければ加算されない。
 *
 * @param planStateManager Session-scoped plan lifecycle state. （セッション単位のプランのライフサイクル状態）
 */
export function getVerifyPlanReminderAttachment(
  planStateManager: PlanStateManager,
): VerifyPlanReminderAttachment[] {
  // Do not emit while still in plan mode.
  // まだプランモード中なら出力しない。
  if (planStateManager.isActive) return [];

  planStateManager.incrementTurnsSincePlanExit();
  if (!planStateManager.shouldSendVerifyReminder()) return [];

  return [
    new VerifyPlanReminderAttachment({ type: 'verify_plan_reminder' as const }),
  ];
}

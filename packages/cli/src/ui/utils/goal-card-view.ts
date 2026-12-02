/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Render-ready views of the two Goal cards: the v2 `goal_state` card and the
 * legacy `goal_status` one. Pure, so every lifecycle state is unit-testable,
 * and shared, so the ink and OpenTUI renderers cannot word the same record
 * differently. Text is returned as recorded; a renderer that writes to a
 * terminal sanitizes it.
 *
 * 日本語
 * 2 種類の Goal カード（v2 の `goal_state` カードと旧形式の `goal_status` カード）を、
 * そのまま描画できる形（ビュー）に変換する。純粋関数なのでライフサイクルの全状態を単体テストでき、
 * 共有されているので Ink と OpenTUI の 2 つのレンダラーが同じレコードを異なる文言で表示することはない。
 * テキストは記録されたまま返す。端末に書き出すレンダラー側でサニタイズ（制御文字の除去等）する。
 */

// 【補足】このファイルの役割（補足）: ビューモデル（表示用データ）を作る層で、色は意味的な名前
// （GoalCardColor）で返し、実際の色への対応はレンダラー側が行う。
// 利用元: packages/cli/src/ui/components/messages/GoalStatusMessage.tsx（Ink）、
// packages/cli/src/ui/opentui/transcript-view.tsx（OpenTUI）。

import { ICON } from '../constants.js';
import { formatTokenCount } from '../statusLinePresets.js';
import { formatDuration } from './formatters.js';

/** Loose GoalSnapshotV2 shape (goal-protocol.ts) for display purposes. （表示用に緩めた GoalSnapshotV2（goal-protocol.ts）の形。全項目が省略可能） */
export type GoalSnapshotLike = {
  goal?: {
    objective?: string;
    status?: string;
    turnCount?: number;
    turnBudget?: number;
    activeTimeMs?: number;
    activeTimeBudgetMs?: number;
    tokensUsed?: number;
    tokenBudget?: number;
    lastReason?: string;
  } | null;
  activity?: string;
};

/** The fields of a legacy `goal_status` history item a card is drawn from. （旧形式 `goal_status` 履歴アイテムのうち、カード描画に使う項目） */
export type GoalLegacyCardData = {
  kind: string;
  condition: string;
  iterations?: number;
  durationMs?: number;
  lastReason?: string;
};

/** Semantic palette slot of a goal card; the backend maps it to theme colors. （Goal カードの意味的な色の枠。描画側がテーマの色に対応付ける） */
export type GoalCardColor =
  | 'secondary'
  | 'accent'
  | 'warning'
  | 'error'
  | 'success';

// 【補足】下の GoalCardView は `state` を判別キーとするユニオン型（判別可能なユニオン / discriminated union）。
// `view.state === 'card'` と判定した分岐では icon や title に安全にアクセスできる。

/** Render-ready view of a v2 goal_state card (ink GoalStateCard). （v2 goal_state カードの描画用ビュー。Ink の GoalStateCard に相当） */
export type GoalCardView =
  | { state: 'hidden' }
  | { state: 'cleared' }
  | {
      state: 'card';
      icon: string;
      color: GoalCardColor;
      title: string;
      subtitle: string | null;
      objective: string;
      reason?: string;
    };

/** Computes the GoalStateCard view (icon/title/subtitle/objective/reason)
 * from a v2 snapshot, pure so every lifecycle state is unit-testable.
 * （v2 スナップショットから GoalStateCard のビュー（アイコン/タイトル/サブタイトル/目的/理由）を計算する。
 * 純粋関数なのでライフサイクルの全状態を単体テストできる）
 * 【補足】手順:
 * 1. goal が無ければ、cause が 'clear' なら「クリア済み」、それ以外は非表示
 * 2. status（未設定なら active）と activity（running / verifying）からアイコン・色・タイトルを決める
 * 3. 使用ターン数・稼働時間・トークン数を「使用量/予算」の形で subtitle にまとめる（例: "3/10 turns · 5s · 1.2k tokens"）
 * 4. 停止系の状態や検証中のときだけ lastReason（最後の判定理由）を reason として付ける */
export function describeGoalCard(
  snapshot: GoalSnapshotLike | undefined,
  cause?: string,
): GoalCardView {
  const goal = snapshot?.goal ?? null;
  if (!goal) {
    return cause === 'clear' ? { state: 'cleared' } : { state: 'hidden' };
  }
  const activity = snapshot?.activity;
  let lifecycle: {
    icon: string;
    color: GoalCardColor;
    title: string;
  } | null;
  switch (goal.status ?? 'active') {
    case 'active':
      if (activity === 'verifying') {
        lifecycle = {
          icon: ICON.CIRCLE_EMPTY,
          color: 'secondary',
          title: 'Goal checking',
        };
      } else {
        lifecycle = {
          icon: ICON.BULLSEYE,
          color: 'accent',
          title: activity === 'running' ? 'Goal running' : 'Goal active',
        };
      }
      break;
    case 'paused':
      lifecycle = { icon: '!', color: 'warning', title: 'Goal paused' };
      break;
    case 'blocked':
      lifecycle = { icon: ICON.CROSS, color: 'error', title: 'Goal blocked' };
      break;
    case 'usage_limited':
      lifecycle = { icon: '!', color: 'warning', title: 'Goal usage limited' };
      break;
    case 'complete':
      lifecycle = {
        icon: ICON.CHECK,
        color: 'success',
        title: 'Goal complete',
      };
      break;
    default:
      lifecycle = null;
  }
  if (!lifecycle) return { state: 'hidden' };
  const stats: string[] = [];
  const turnCount = goal.turnCount ?? 0;
  if (turnCount > 0) {
    const turns = goal.turnBudget ?? turnCount;
    stats.push(
      `${turnCount}${goal.turnBudget === undefined ? '' : `/${goal.turnBudget}`} ${turns === 1 ? 'turn' : 'turns'}`,
    );
  }
  const activeTimeMs = goal.activeTimeMs ?? 0;
  if (activeTimeMs > 0) {
    const used = formatDuration(activeTimeMs, { hideTrailingZeros: true });
    stats.push(
      goal.activeTimeBudgetMs === undefined
        ? used
        : `${used}/${formatDuration(goal.activeTimeBudgetMs, { hideTrailingZeros: true })}`,
    );
  }
  const tokensUsed = goal.tokensUsed ?? 0;
  if (tokensUsed > 0) {
    const used = formatTokenCount(tokensUsed);
    stats.push(
      goal.tokenBudget === undefined
        ? `${used} tokens`
        : `${used}/${formatTokenCount(goal.tokenBudget)} tokens`,
    );
  }
  const reason =
    (goal.status ?? 'active') !== 'active' || activity === 'verifying'
      ? goal.lastReason?.trim()
      : undefined;
  return {
    state: 'card',
    icon: lifecycle.icon,
    color: lifecycle.color,
    title: lifecycle.title,
    subtitle: stats.length > 0 ? stats.join(' · ') : null,
    objective: goal.objective ?? '',
    reason,
  };
}

/** Render-ready view of a legacy goal_status card (ink kind form). （旧形式 goal_status カードの描画用ビュー。Ink の kind 別表示に相当） */
export type LegacyGoalCardView =
  | {
      state: 'checking';
      title: string;
      condition: string;
      judgeReason?: string;
    }
  | {
      state: 'card';
      icon: string;
      color: GoalCardColor;
      title: string;
      subtitle: string | null;
      condition: string;
      lastCheck?: string;
    }
  | { state: 'hidden' };

/** Computes the legacy goal card view from a goal_status item's fields,
 * pure so every kind is unit-testable.
 * （goal_status アイテムの項目から旧形式の Goal カードのビューを計算する。純粋関数なので全 kind を単体テストできる）
 * 【補足】kind が 'checking'（判定中・未達成）は専用の形、set/achieved/cleared/failed/aborted/paused は
 * 対応表（titleByKind）でアイコン・色・タイトルを決め、未知の kind は非表示にする。
 * 終了系（achieved/aborted/failed）のときだけ最後の判定理由を lastCheck として付ける。 */
export function describeLegacyGoalCard(
  legacy: GoalLegacyCardData,
): LegacyGoalCardView {
  const reason = legacy.lastReason?.trim();
  if (legacy.kind === 'checking') {
    return {
      state: 'checking',
      title: `Goal check${
        legacy.iterations && legacy.iterations > 0
          ? ` · turn ${legacy.iterations}`
          : ''
      } · not yet met`,
      condition: legacy.condition,
      judgeReason: reason,
    };
  }
  const titleByKind: Record<
    string,
    { icon: string; color: GoalCardColor; title: string }
  > = {
    set: { icon: ICON.BULLSEYE, color: 'accent', title: 'Goal set' },
    achieved: { icon: ICON.CHECK, color: 'success', title: 'Goal achieved' },
    cleared: {
      icon: ICON.CIRCLE_EMPTY,
      color: 'secondary',
      title: 'Goal cleared',
    },
    failed: {
      icon: ICON.CROSS,
      color: 'error',
      title: 'Goal could not be achieved',
    },
    aborted: { icon: '!', color: 'warning', title: 'Goal aborted' },
    paused: { icon: '!', color: 'warning', title: 'Goal paused' },
  };
  const card = titleByKind[legacy.kind];
  if (!card) return { state: 'hidden' };
  const stats: string[] = [];
  if (legacy.iterations && legacy.iterations > 0) {
    stats.push(
      `${legacy.iterations} ${legacy.iterations === 1 ? 'turn' : 'turns'}`,
    );
  }
  if (typeof legacy.durationMs === 'number') {
    stats.push(formatDuration(legacy.durationMs, { hideTrailingZeros: true }));
  }
  const lastCheck =
    legacy.kind === 'achieved' ||
    legacy.kind === 'aborted' ||
    legacy.kind === 'failed'
      ? reason
      : undefined;
  return {
    state: 'card',
    icon: card.icon,
    color: card.color,
    title: card.title,
    subtitle: stats.length > 0 ? stats.join(' · ') : null,
    condition: legacy.condition,
    lastCheck,
  };
}

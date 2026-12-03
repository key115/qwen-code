/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  GOAL_PAUSE_REASON_COMMAND,
  type GoalControlRequest,
  type GoalRecord,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: ゴール（自律的に目標達成を目指す機能）の操作リクエスト
// （作成・置換・編集・一時停止・再開・解除）をデーモン API 用の形式で組み立てる。
// 主な呼び出し元: App.tsx、components/ChatPane.tsx（分割ビュー）、components/dialogs/GoalsDialog.tsx。
export type GoalControlAction =
  | 'create'
  | 'replace'
  | 'edit'
  | 'pause'
  | 'resume'
  | 'clear';

/**
 * Build the versioned control request for `action` against the goal the daemon
 * just reported.
 *
 * Shared by the main composer and the split-view pane: both read a fresh
 * snapshot, then stamp `expectedGoalId`/`expectedRevision` from it. Keeping the
 * construction in one place is what stops the two surfaces from drifting apart
 * on the optimistic-concurrency contract.
 *
 * 日本語
 * デーモンが直前に報告したゴールに対する `action` 用の、バージョン付き制御リクエストを組み立てる。
 *
 * メインの入力欄と分割ビューのペインで共有している。どちらも最新のスナップショットを読み、
 * そこから `expectedGoalId` / `expectedRevision` を設定する。組み立てを 1 か所にまとめておくことで、
 * 楽観的排他制御（optimistic concurrency）の約束事が 2 つの画面で食い違うのを防いでいる。
 * 【補足】楽観的排他制御: 「このリビジョンのゴールに対する操作です」と送り、サーバー側で
 * リビジョンが変わっていたら拒否する方式（JPA の @Version と同じ考え方）。
 * 別タブ等で先にゴールが変更されていた場合に、古い状態に基づく操作を上書きしないため。
 * errors 引数は、エラー時に投げるメッセージ（i18n 済み文字列）を呼び出し側から受け取るもの。
 */
export function buildGoalControlRequest(
  action: GoalControlAction,
  goal: GoalRecord | null | undefined,
  objective: string | undefined,
  errors: { emptyObjective: string; goalUnavailable: string },
): GoalControlRequest {
  if (action === 'create' || action === 'replace') {
    if (!objective) throw new Error(errors.emptyObjective);
    // Replacing nothing is a create; the daemon rejects a replace that names a
    // goal it no longer holds.
    // 置き換える対象がなければそれは作成（create）である。デーモンは、もう保持していないゴールを
    // 指定した replace を拒否する。
    return goal
      ? {
          action: 'replace',
          objective,
          expectedGoalId: goal.goalId,
          expectedRevision: goal.revision,
        }
      : { action: 'create', objective };
  }
  if (!goal) throw new Error(errors.goalUnavailable);
  // A pause without a reason clears `lastReason`, and this card renders that
  // field -- so an unreasoned pause here would blank the very line the user
  // is looking at. The daemon accepts `reason` on `pause` alone.
  // 理由なしで一時停止すると `lastReason` が消え、このカードはそのフィールドを表示しているので、
  // 理由なしの pause はユーザーが見ているその行を空にしてしまう。デーモンが `reason` を
  // 受け付けるのは `pause` のときだけ。
  // 【補足】`...(条件 ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文のイディオム。
  // edit のときだけ objective、pause のときだけ reason を含める。
  return {
    action,
    ...(action === 'edit' ? { objective: objective ?? goal.objective } : {}),
    ...(action === 'pause' ? { reason: GOAL_PAUSE_REASON_COMMAND } : {}),
    expectedGoalId: goal.goalId,
    expectedRevision: goal.revision,
  } as GoalControlRequest;
}

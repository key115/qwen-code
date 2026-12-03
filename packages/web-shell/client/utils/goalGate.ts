/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GoalSnapshotV2, GoalStatus } from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: 「ゴール（Goal）」機能の状態に基づく操作可否の判定。
// ゴール: ユーザーが目標を設定すると、エージェントが達成まで自律的にターンを回し続ける機能。
// ゴールが実行中のセッションでは、別のコマンドや自動実行が割り込まないようにブロックする。
// 主な呼び出し元: App.tsx、components/ChatPane.tsx、hooks/useContextUsageControls.ts、
// components/GoalStatusStrip.tsx、components/dialogs/GoalsDialog.tsx。

/** The slice of the daemon connection the Goal gate reads. （ゴールゲートが参照するデーモン接続情報の一部） */
export interface GoalGateConnection {
  sessionId?: string | undefined;
  goalState?: GoalSnapshotV2 | undefined;
}

/**
 * Whether a local action must be held back because a Goal owns the session.
 *
 * Fails CLOSED while `goalState` is still hydrating: the session load clears
 * `loadingTranscript` (making the composer writable) before its `goal()` fetch
 * resolves, so an unknown Goal state on a real session has to read as "a Goal
 * may be active". Commands and automatic runs must not start against that
 * unknown ownership state.
 *
 * Command and automatic/manual run guards go through here. Ordinary chat
 * submissions are routed only by the session's streaming state.
 *
 * 日本語
 * ゴールがセッションを占有しているために、ローカルの操作を保留すべきかを返す。
 *
 * `goalState` の読み込み（hydrate）中は「安全側に倒して（fail closed）」ブロックする。
 * セッション読み込みは `goal()` の取得が終わる前に `loadingTranscript` を解除して入力欄を
 * 書き込み可能にするため、実在するセッションでゴール状態が不明なら「ゴールが動いているかもしれない」
 * と解釈する必要がある。占有状態が不明なまま、コマンドや自動実行を始めてはならない。
 *
 * コマンドと自動/手動実行のガードはここを通る。通常のチャット送信は、セッションの
 * ストリーミング状態だけで振り分ける。
 */
export function isGoalGateBlocked(connection: GoalGateConnection): boolean {
  return (
    connection.sessionId !== undefined &&
    (connection.goalState === undefined ||
      connection.goalState.goal?.status === 'active')
  );
}

/** The slice of a Goal record the resume gate reads. （再開ゲートが参照するゴールレコードの一部） */
export interface GoalResumeGateRecord {
  status: GoalStatus;
}

/**
 * Whether `resume` is a transition the reducer will accept for this Goal.
 *
 * Stated as the reducer states it (`reduceGoalControl`), not as an
 * approximation of it: every Goal resume affordance in the client goes through
 * here, so an offered Resume button cannot dead-end in an invalid-transition
 * 409 that the UI itself promised would not happen. The reducer accepts resume
 * for every stopped status -- an evidence-limited Goal resumes by restarting
 * its evidence window -- so status is the whole contract.
 *
 * 日本語
 * このゴールに対する `resume`（再開）が、reducer に受け入れられる状態遷移かを返す。
 *
 * reducer（`reduceGoalControl`）の規則をそのまま表現したもので、近似ではない。クライアント内の
 * ゴール再開 UI はすべてここを通るので、表示された「再開」ボタンを押したら、UI 自身が起きないと
 * 約束したはずの無効遷移エラー（HTTP 409）で行き止まる、ということが起きない。reducer は
 * 停止状態のすべてで再開を受け付ける（証拠数の上限で止まったゴールは証拠ウィンドウを
 * リセットして再開する）ので、判定は status だけで完結する。
 * 【補足】complete（完了）と active（実行中）以外なら再開可能。
 */
export function canResumeGoal(goal: GoalResumeGateRecord): boolean {
  if (goal.status === 'complete' || goal.status === 'active') return false;
  return true;
}

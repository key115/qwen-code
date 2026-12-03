/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TrajectoryLifecycleProjection } from './project-trajectory-lifecycle';
import type { TrajectoryWindowFailure } from './useTrajectoryWindow';

// 【補足】このファイルの役割: トラジェクトリ画面の状態表示（ステータスピル・警告・エラーメッセージ・
// 上端の境界行）を、入力状態から決める純粋関数群。React に依存しないので単体テストしやすい。
// - components/artifacts/TrajectoryPanel.tsx / TrajectorySummaryBar.tsx から使われる。

/** What the summary bar's single status control says. （集計バーにある唯一のステータス表示（ピル）が示す内容） */
export type TrajectoryPillState =
  | 'none'
  | 'live'
  | 'connecting'
  | 'reconnecting'
  | 'paused'
  | 'returning'
  | 'history';

// 【補足】優先順: ウィンドウ移動から最新へ戻る途中 → 'returning'、過去履歴を表示中 → 'history'、
// 最新を追従していない → 'paused'、それ以外はライブストアの状態に応じて live/connecting/reconnecting/none。
export function trajectoryPillState(input: {
  windowMode: 'latest' | 'history';
  following: boolean;
  returning: boolean;
  liveStatus: TrajectoryLifecycleProjection['status'];
}): TrajectoryPillState {
  if (input.returning) return 'returning';
  if (input.windowMode === 'history') return 'history';
  if (!input.following) return 'paused';
  switch (input.liveStatus) {
    case 'live':
      return 'live';
    case 'catching-up':
      return 'connecting';
    case 'stale':
      return 'reconnecting';
    default:
      return 'none';
  }
}

// 【補足】警告の種類: 再読み込み失敗・ページ移動失敗・履歴の欠落（history-gap）・ライフサイクル情報の欠損。
export type TrajectoryWarning =
  | { kind: 'refresh-failed'; failure: TrajectoryWindowFailure }
  | { kind: 'navigation-failed'; failure: TrajectoryWindowFailure }
  | { kind: 'history-gap' }
  | { kind: 'lifecycle-incomplete' };

/**
 * Conditions worth acting on or knowing about while records are on screen,
 * most urgent first. A read that failed with nothing loaded is not a warning:
 * the list itself says so.
 *
 * 日本語
 * 記録が画面に表示されている間に、対処すべき・知っておくべき状況を緊急度の高い順に返す。
 * 何も読み込めていない状態で読み取りに失敗したのは警告ではない: 一覧自体がそれを表示するため。
 */
export function trajectoryWarnings(input: {
  hasTrajectory: boolean;
  error?: TrajectoryWindowFailure;
  navigationError?: TrajectoryWindowFailure;
  historyStale: boolean;
  lifecycleIncomplete: boolean;
}): TrajectoryWarning[] {
  const warnings: TrajectoryWarning[] = [];
  if (input.error && input.hasTrajectory)
    warnings.push({ kind: 'refresh-failed', failure: input.error });
  if (input.navigationError)
    warnings.push({
      kind: 'navigation-failed',
      failure: input.navigationError,
    });
  if (input.historyStale) warnings.push({ kind: 'history-gap' });
  if (input.lifecycleIncomplete)
    warnings.push({ kind: 'lifecycle-incomplete' });
  return warnings;
}

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

/** What a failed read says, wherever it is shown. （読み取り失敗時に表示する文言。表示場所を問わず共通） */
// 【補足】t は i18n の翻訳関数。failure.kind から trajectory.window.<kind> のキーを組み立てる。
export function trajectoryFailureText(
  failure: TrajectoryWindowFailure,
  t: Translate,
): string {
  if (failure.kind === 'partial') return t('trajectory.partial');
  if (failure.kind === 'unreadable')
    return t('trajectory.loadFailed', { message: failure.message });
  return t(`trajectory.window.${failure.kind}`);
}

/** Only an unreadable or partial page can be read again with the same cursor. （同じカーソルで再読み込みできるのは、読めなかったページか一部だけ読めたページのみ） */
export function isRetryableFailure(failure: TrajectoryWindowFailure): boolean {
  return failure.kind === 'partial' || failure.kind === 'unreadable';
}

/** The row above the first record: what lies before the loaded window. （最初の記録の上に出す行: 読み込み済みウィンドウより前に何があるか） */
// 【補足】'start' = セッションの先頭、'earlier' = さらに古い記録がある、'loading' = 読み込み中、'failed' = 読み込み失敗。
export type TrajectoryTopBoundary = 'start' | 'earlier' | 'loading' | 'failed';

export function trajectoryTopBoundary(input: {
  truncated: boolean;
  loading: boolean;
  olderFailure?: TrajectoryWindowFailure;
}): TrajectoryTopBoundary {
  if (input.olderFailure) return 'failed';
  if (input.loading) return 'loading';
  return input.truncated ? 'earlier' : 'start';
}

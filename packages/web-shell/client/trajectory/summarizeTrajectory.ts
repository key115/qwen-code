/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildTimeline } from './buildTimeline';
import type { Trajectory } from './types';

// 【補足】このファイルの役割: トラジェクトリ全体の集計値（ターン数・リクエスト数・ツール数・失敗数・
// 経過時間・稼働時間・トークン数など）を計算し、画面上部の集計バーに表示する。
// - components/artifacts/TrajectoryPanel.tsx / TrajectorySummaryBar.tsx から使われる。
// 【補足】集計結果。主なフィールド:
// - mainRequestMs: メインセッションの LLM リクエスト所要時間の合計。
// - elapsedMs / activeMs: タイムライン（clock モード）上の全体の経過時間と、何かが動いていた時間。
// - plottedCount: タイムラインに描けた行数。missingStartCount: 開始時刻が無く描けない行数。
// - missingTimingCount: タイミング情報自体が無いツール行数（実行中・古いセッション）。

export interface TrajectorySummary {
  turnCount: number;
  requestCount: number;
  toolCount: number;
  requestFailures: number;
  toolFailures: number;
  mainRequestMs?: number;
  elapsedMs?: number;
  activeMs?: number;
  plottedCount: number;
  missingStartCount: number;
  missingTimingCount: number;
  /** Main-session requests that reported usage; absent when none did. （使用量を報告したメインセッションのリクエストの合計トークン数。報告が 1 件も無ければ無し） */
  tokens?: { input: number; output: number };
}

// 【補足】行を 1 回走査して数え上げ、最後に buildTimeline(clock) で経過時間・稼働時間を得る。
// リクエスト/ツール以外の行（ユーザー発言等）は continue で描画可否のカウントから外す。
export function summarizeTrajectory(trajectory: Trajectory): TrajectorySummary {
  const summary: TrajectorySummary = {
    turnCount: trajectory.turns.length,
    requestCount: 0,
    toolCount: 0,
    requestFailures: 0,
    toolFailures: 0,
    plottedCount: 0,
    missingStartCount: 0,
    missingTimingCount: 0,
  };
  for (const row of trajectory.rows) {
    if (row.kind === 'request') {
      summary.requestCount++;
      if (row.status === 'error') summary.requestFailures++;
      if (row.depth === 0) {
        summary.mainRequestMs =
          (summary.mainRequestMs ?? 0) + row.timing.durationMs;
        if (row.usage) {
          summary.tokens ??= { input: 0, output: 0 };
          summary.tokens.input += row.usage.inputTokens;
          summary.tokens.output += row.usage.outputTokens;
        }
      }
    } else if (row.kind === 'tool') {
      summary.toolCount++;
      const status = row.toolStatus ?? row.block.status;
      if (status === 'error' || status === 'failed') summary.toolFailures++;
      if (row.timing === undefined) {
        summary.missingTimingCount++;
        continue;
      }
    } else {
      continue;
    }
    if (row.timing?.startedAt === undefined) summary.missingStartCount++;
    else summary.plottedCount++;
  }
  const timeline = buildTimeline(trajectory, { mode: 'clock' });
  if (timeline) {
    summary.elapsedMs = timeline.total;
    summary.activeMs = timeline.activeMs;
  }
  return summary;
}

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import {
  hasRunActivity,
  persistSessionUsage,
} from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';

function persistLiveUsage(config: Config, sessionId: string): void {
  try {
    const metrics = uiTelemetryService.getLiveMetrics();
    if (!hasRunActivity(metrics)) return;
    const startTime = uiTelemetryService.getRunStartTime();
    const endTime = new Date(Math.max(startTime.getTime(), Date.now()));
    persistSessionUsage({
      sessionId,
      startTime,
      endTime,
      project: config.getProjectRoot(),
      metrics,
    });
  } catch {
    // Best-effort — usage must not block a session transition or shutdown.
    //
    // 日本語
    // 使用量の保存は可能な範囲で行う。失敗してもセッションの切り替えや終了を妨げない。
  }
}

/**
 * The exit path writes only this run's counters: replayed history belongs to
 * the run that originally spent it.
 *
 * 日本語
 * 終了時に書き込むのは今回の実行のカウンターだけ。再生した履歴の使用量は、
 * 実際にそれを消費した元の実行に属する。
 */
export function persistRunUsageOnExit(config: Config): void {
  persistLiveUsage(config, config.getSessionId());
}

/**
 * Commits the outgoing run before a successful /resume or /branch. Reset only
 * the live bucket: the incoming transcript has already been replayed into the
 * display aggregate and must remain visible.
 *
 * 日本語
 * /resume または /branch に成功する前に、切り替え元の実行の記録を確定する。
 * リセットするのは現在の集計だけ。切り替え先のトランスクリプトは表示用の集計へ
 * すでに再生されているので、引き続き表示する必要がある。
 */
export function flushRunUsageOnSessionSwap(
  config: Config,
  outgoingSessionId: string,
): void {
  persistLiveUsage(config, outgoingSessionId);
  uiTelemetryService.resetLiveMetrics();
}

/**
 * Commits a single daemon/ACP session's own live spend when that session is
 * closed, retired, or torn down on daemon shutdown. Must run before
 * `uiTelemetryService.removeSession(sessionId)` discards the per-session live
 * bucket. Replayed/restored history is excluded by `getLiveMetricsForSession`.
 *
 * 日本語
 * デーモンや ACP の 1 セッションを閉じる、管理を終える、またはデーモンの終了時に片付ける場合に、
 * そのセッション自身の今回の使用量を確定する。`uiTelemetryService.removeSession(sessionId)` が
 * セッション単位の現在の集計を破棄する前に実行する必要がある。
 * `getLiveMetricsForSession` は再生または復元した履歴を除外する。
 */
export function persistSessionUsageOnClose(
  config: Config,
  sessionId: string,
): void {
  try {
    const metrics = uiTelemetryService.getLiveMetricsForSession(sessionId);
    if (!metrics || !hasRunActivity(metrics)) return;
    const startTime =
      uiTelemetryService.getRunStartTimeForSession(sessionId) ?? new Date();
    const endTime = new Date(Math.max(startTime.getTime(), Date.now()));
    const project = config.getProjectRoot?.();
    if (!project) return;
    persistSessionUsage({
      sessionId,
      startTime,
      endTime,
      project,
      metrics,
    });
  } catch {
    // Best-effort — usage must not block session teardown or shutdown.
    //
    // 日本語
    // 使用量の保存は可能な範囲で行う。失敗してもセッションの片付けや終了を妨げない。
  }
}

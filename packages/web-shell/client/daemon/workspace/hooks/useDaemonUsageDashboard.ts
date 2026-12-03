/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type { DaemonUsageRange } from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceActions } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';

// 【補足】このファイルの役割: トークン使用量の集計ダッシュボード（期間別サマリーとヒートマップ）を
// デーモンから読み込む読み取り専用の React フック。daemon-react-sdk.ts では useUsageDashboard として公開され、
// デーモン状態ダイアログの「Usage」タブが利用する。

export interface DaemonUsageDashboardOptions extends DaemonResourceOptions {
  /** Summary window: `today` (default) / `week` (7D) / `month` (30D). （集計する期間: `today`（既定）/ `week`（7 日間）/ `month`（30 日間）のいずれか） */
  range?: DaemonUsageRange;
  /** Trailing days for the heatmap; the server default (~6 months) is used
   * when omitted. Clamped server-side to 1..366.
   *
   * 日本語
   * ヒートマップに含める直近の日数。省略時はサーバーの既定値（約 6 か月）を使う。
   * サーバー側で 1〜366 の範囲に丸められる。 */
  heatmapDays?: number;
}

/**
 * Loads the aggregate token-usage dashboard (`GET /usage/dashboard`) behind the
 * Daemon Status "统计 / Usage" tab. Like {@link useDaemonStatusReport}, this is a
 * read-only resource; callers typically fetch on open + manual refresh rather
 * than polling, since the underlying aggregation can be I/O heavy.
 *
 * 日本語
 * デーモン状態画面の「统计 / Usage」タブの裏側にある、トークン使用量の集計ダッシュボード
 * （`GET /usage/dashboard`）を読み込む。{@link useDaemonStatusReport} と同様に読み取り専用リソースで、
 * 集計処理は I/O 負荷が高くなり得るため、呼び出し側は通常ポーリングせず、開いた時と手動更新時に取得する。
 * 【補足】range / heatmapDays が変わると load の参照が変わり、autoLoad 有効時は自動で再取得される。
 */
export function useDaemonUsageDashboard(
  options: DaemonUsageDashboardOptions = {},
) {
  const { range, heatmapDays, ...resourceOptions } = options;
  const workspaceActions = useDaemonWorkspaceActions();
  const load = useCallback(
    () => workspaceActions.loadUsageDashboard({ range, heatmapDays }),
    [workspaceActions, range, heatmapDays],
  );
  const result = useDaemonResource(load, resourceOptions);
  return {
    ...result,
    dashboard: result.data,
  };
}

/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { useState, useEffect, useCallback } from 'react';
import { theme } from '../semantic-colors.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { loadStatsData, type StatsData } from '../utils/statsDataService.js';
import {
  hasRunActivity,
  metricsToRunUsageRecord,
} from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import type { TimeRange } from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import { useSessionStats } from '../contexts/SessionContext.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { t } from '../../i18n/index.js';
import {
  type StatsTab,
  TAB_DEFS,
  RANGE_CYCLE,
  getRangeLabel,
} from './stats-helpers.js';
import { SessionTab } from './StatsSessionTab.js';
import { ActivityTab } from './StatsActivityTab.js';
import { EfficiencyTab } from './StatsEfficiencyTab.js';

// 【補足】このファイルの役割: `/stats` で開く統計ダイアログ。3 つのタブを持つ:
//   - Session: 現在のセッションの統計（StatsSessionTab.tsx）
//   - Activity: 期間内の利用状況（StatsActivityTab.tsx）
//   - Efficiency: モデル・ツール別の効率（StatsEfficiencyTab.tsx）
// Activity / Efficiency は過去の利用履歴を非同期に読み込む（loadStatsData:
// packages/cli/src/ui/utils/statsDataService.ts）。期間は r キーで all → month → week → today と循環する。
// 呼び出し元は 2 つ:
//   1. packages/cli/src/ui/components/DialogManager.tsx（単独のダイアログとして全画面表示）
//   2. packages/cli/src/ui/components/SettingsDialog.tsx の Stats タブ（埋め込みモード:
//      availableHeight と isFocused を渡し、高さ制限とキー入力の受け付けを親が制御する）

// Fixed rows of chrome the embedded Efficiency tab renders around the model
// table, subtracted from the host's availableHeight when capping the model
// list. Itemized: dialog border (2) + padding (2) + tab bar (1) + performance
// cards (3) + cards marginBottom (1) + range indicator (2) + hint row (2) +
// inter-section spacing + "Models" header (2). A height-based estimate,
// deliberately left with headroom.
//
// 日本語
// 埋め込み時の Efficiency タブがモデル表の周囲に描画する固定の装飾行（chrome）の数。
// モデル一覧の行数上限を決める際に、ホストの availableHeight から差し引く。
// 内訳: ダイアログ枠 (2) + パディング (2) + タブバー (1) + パフォーマンスカード (3)
// + カード下マージン (1) + 期間インジケーター (2) + ヒント行 (2) + セクション間の余白
// + "Models" 見出し (2)。高さに基づく概算で、意図的に余裕を持たせてある。
const EFFICIENCY_CHROME_ROWS = 24;
// The tool leaderboard, when present, adds its data rows plus 3 fixed rows
// (title + column header + marginBottom); when empty it renders nothing.
// ツールランキング（tool leaderboard）は、存在する場合はデータ行に加えて固定 3 行
// （タイトル + 列見出し + 下マージン）を使う。空なら何も描画しない。
const TOOL_LEADERBOARD_FIXED_ROWS = 3;
// In embedded (height-limited) mode the tool leaderboard is itself capped so a
// long tool list can't eat the entire height budget and force the model table
// to overflow. Mirrors how the model table is capped via maxModelRows.
// 埋め込み（高さ制限あり）モードでは、ツールランキング自体にも行数上限を設ける。
// 長いツール一覧が高さの予算を食い尽くし、モデル表をはみ出させるのを防ぐため。
// モデル表を maxModelRows で制限しているのと同じ考え方。
const MAX_EMBEDDED_TOOL_ROWS = 5;
// The Code Impact section, rendered only when there are line changes, occupies
// one row below the model table. Subtract it when present so the model list
// can't overestimate its available space and overflow the host view.
// Code Impact セクション（行の追加・削除がある場合のみ描画）はモデル表の下に 1 行を占める。
// 存在する場合はこれも差し引き、モデル一覧が使える高さを過大評価してホスト画面から
// はみ出さないようにする。
const CODE_IMPACT_ROWS = 1;

// 【補足】タブバー。アクティブなタブは背景色を反転して強調する。hint は埋め込み時の
// 「(Tab で切り替え)」表示用。
const StatsTabs: React.FC<{ activeTab: StatsTab; hint?: string }> = ({
  activeTab,
  hint,
}) => (
  <Box flexDirection="row">
    {TAB_DEFS.map(({ tab, label }) => {
      const active = tab === activeTab;
      return (
        <Box key={tab} marginLeft={tab === 'session' ? 0 : 1}>
          <Text
            color={active ? theme.background.primary : theme.text.primary}
            backgroundColor={active ? theme.text.accent : undefined}
          >
            {` ${label()} `}
          </Text>
        </Box>
      );
    })}
    {hint && (
      <Box marginLeft={2}>
        <Text color={theme.text.secondary}>{hint}</Text>
      </Box>
    )}
  </Box>
);

// 【補足】期間（All · Month · Week · Today）を横に並べ、選択中の期間を太字・下線で示す。
const RangeIndicator: React.FC<{ range: TimeRange }> = ({ range }) => (
  <Box flexDirection="row" marginTop={1}>
    {RANGE_CYCLE.map((r, i) => (
      <Box key={r}>
        <Text
          bold={r === range}
          color={r === range ? theme.text.accent : theme.text.secondary}
          underline={r === range}
        >
          {getRangeLabel(r)}
        </Text>
        {i < RANGE_CYCLE.length - 1 && (
          <Text color={theme.text.secondary}> · </Text>
        )}
      </Box>
    ))}
  </Box>
);

// 【補足】実行中セッションのメトリクスを、履歴と同じ形式の利用記録（RunUsageRecord）に変換する。
// 【推測】実行中セッションの分はまだ履歴に確定していないため、ここで「ライブ記録」として
// 作り、loadStatsData() に渡して集計に含める。活動が無ければ undefined。
// `import('...').SessionMetrics` はインポート文なしで型だけを参照する TS の import 型構文。
export function buildCurrentSessionRecord(
  sessionId: string,
  startTime: Date,
  project: string,
  metrics: import('@qwen-code/qwen-code-core').SessionMetrics,
) {
  if (!hasRunActivity(metrics)) return undefined;
  const startMs = startTime.getTime();
  return metricsToRunUsageRecord(
    sessionId,
    project,
    startMs,
    Math.max(startMs, Date.now()),
    metrics,
  );
}

interface StatsDialogProps {
  onClose: () => void;
  width?: number;
  /**
   * When false, the dialog stops consuming keyboard input. Used when the dialog
   * is embedded inside another view (e.g. the Settings dialog's Stats tab) so it
   * only reacts to keys while that tab's content is focused.
   *
   * 日本語
   * false の間、ダイアログはキーボード入力を消費しない。別のビュー（例: 設定ダイアログの
   * Stats タブ）に埋め込まれたときに使い、そのタブの中身にフォーカスがある間だけキーに反応させる。
   */
  isFocused?: boolean;
  /**
   * Rows available for the dialog content. When set (embedded mode), the
   * Efficiency tab's model table is capped so it cannot overflow the host view.
   *
   * 日本語
   * ダイアログの中身に使える行数。指定された場合（埋め込みモード）、Efficiency タブの
   * モデル表の行数を制限し、ホスト画面からはみ出さないようにする。
   * 【補足】この値が指定されているかどうか（`!= null`）が「埋め込みモードか」の判定にも使われる。
   */
  availableHeight?: number;
}

export const StatsDialog: React.FC<StatsDialogProps> = ({
  onClose,
  width,
  isFocused = true,
  availableHeight,
}) => {
  const [activeTab, setActiveTab] = useState<StatsTab>('session');
  const [rangeIndex, setRangeIndex] = useState(0);
  const [chartMonthOffset, setChartMonthOffset] = useState(0);
  const [data, setData] = useState<StatsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const { stats } = useSessionStats();
  const config = useConfig();

  // 【補足】幅は最低 72 文字を確保し、本文幅は枠線とパディング分（6）を引いたもの。
  const range = RANGE_CYCLE[rangeIndex]!;
  const safeWidth = Math.max(72, width ?? 100);
  const bodyWidth = safeWidth - 6;

  // 【補足】期間（range）かセッション ID が変わるたびに統計データを非同期で再読み込みする。
  // stale フラグ: useEffect のクリーンアップ関数（return () => ...）で true にし、
  // 古いリクエストの結果が後から届いても state を上書きしないようにする（競合状態の回避）。
  // Java でいう「キャンセル済みタスクの結果を捨てる」処理に相当する。
  useEffect(() => {
    let stale = false;
    setLoading(true);
    const liveRecord = buildCurrentSessionRecord(
      stats.sessionId,
      uiTelemetryService.getRunStartTime(),
      config.getProjectRoot(),
      uiTelemetryService.getLiveMetrics(),
    );
    loadStatsData(range, liveRecord, stats.sessionId, config.getProjectRoot())
      .then((d) => {
        if (!stale) {
          setData(d);
          setError(false);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!stale) {
          setError(true);
          setLoading(false);
        }
      });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only reload on range/session change, not every metrics tick
  }, [range, stats.sessionId]);

  // 【補足】direction（+1 / -1）だけタブを循環移動する。`+ TAB_DEFS.length` は負の剰余を避けるため。
  const handleTabChange = useCallback(
    (direction: 1 | -1) => {
      const idx = TAB_DEFS.findIndex((td) => td.tab === activeTab);
      const next = (idx + direction + TAB_DEFS.length) % TAB_DEFS.length;
      setActiveTab(TAB_DEFS[next]!.tab);
    },
    [activeTab],
  );

  // 【補足】キー操作:
  // - Esc: 閉じる / Tab・Shift+Tab: タブ切り替え / r: 期間を循環
  // - ←/h, →/l: Activity タブかつ全期間のときだけ、グラフの表示月を過去 / 新しい方へ移動
  //   （オフセットはデータのある月数 - 1 を上限、0 を下限に丸める）
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onClose();
        return;
      }
      if (key.name === 'tab') {
        handleTabChange(key.shift ? -1 : 1);
        return;
      }
      if (key.name === 'r') {
        setRangeIndex((i) => (i + 1) % RANGE_CYCLE.length);
        return;
      }
      if (
        (key.name === 'left' || key.name === 'h') &&
        activeTab === 'activity' &&
        range === 'all' &&
        data
      ) {
        const months = [
          ...new Set(data.tokensPerDay.map((d) => d.date.slice(0, 7))),
        ];
        const maxOffset = Math.max(0, months.length - 1);
        setChartMonthOffset((o) => Math.min(maxOffset, o + 1));
        return;
      }
      if (
        (key.name === 'right' || key.name === 'l') &&
        activeTab === 'activity' &&
        range === 'all'
      ) {
        setChartMonthOffset((o) => Math.max(0, o - 1));
        return;
      }
    },
    { isActive: isFocused },
  );

  // 【補足】下部の操作ヒント（埋め込みでフォーカスが無いときは空）。\xB7 は中黒「·」、\u2190\u2192 は矢印「←→」のエスケープ表記。
  const hintText = !isFocused
    ? ''
    : activeTab === 'session'
      ? 'tab \xB7 esc'
      : activeTab === 'activity' && range === 'all'
        ? 'tab \xB7 r dates \xB7 \u2190\u2192 month \xB7 esc'
        : 'tab \xB7 r dates \xB7 esc';

  return (
    <Box flexDirection="column" width={safeWidth} flexShrink={0}>
      <Box
        borderColor={theme.border.default}
        borderStyle="single"
        width={safeWidth}
      >
        <Box
          flexDirection="column"
          paddingX={2}
          paddingY={1}
          width={safeWidth - 2}
        >
          <StatsTabs
            activeTab={activeTab}
            hint={
              availableHeight != null && isFocused
                ? t('(Tab to switch)')
                : undefined
            }
          />

          <Box marginTop={1}>
            {activeTab === 'session' && <SessionTab />}
            {activeTab !== 'session' && loading && (
              <Text color={theme.text.secondary}>{t('Loading stats...')}</Text>
            )}
            {activeTab !== 'session' && !loading && error && (
              <Text color={theme.status.error}>
                {t('Failed to load stats. Press r to retry.')}
              </Text>
            )}
            {activeTab === 'activity' && !loading && data && (
              <ActivityTab
                data={data}
                bodyWidth={bodyWidth}
                chartMonthOffset={chartMonthOffset}
                range={range}
              />
            )}
            {activeTab === 'efficiency' && !loading && data && (
              <EfficiencyTab
                data={data}
                bodyWidth={bodyWidth}
                maxToolRows={
                  availableHeight != null ? MAX_EMBEDDED_TOOL_ROWS : undefined
                }
                maxModelRows={
                  availableHeight != null
                    ? Math.max(
                        3,
                        availableHeight -
                          EFFICIENCY_CHROME_ROWS -
                          (data.toolLeaderboard.length > 0
                            ? // The tool leaderboard is capped in embedded mode,
                              // so only the visible rows (plus a "+N more" line
                              // when truncated) consume height here.
                              // 埋め込みモードではツールランキングに上限があるため、
                              // 高さを使うのは表示される行（切り詰め時は「+N more」行を加える）のみ。
                              Math.min(
                                data.toolLeaderboard.length,
                                MAX_EMBEDDED_TOOL_ROWS,
                              ) +
                              TOOL_LEADERBOARD_FIXED_ROWS +
                              (data.toolLeaderboard.length >
                              MAX_EMBEDDED_TOOL_ROWS
                                ? 1
                                : 0)
                            : 0) -
                          (data.report.files.linesAdded > 0 ||
                          data.report.files.linesRemoved > 0
                            ? CODE_IMPACT_ROWS
                            : 0),
                      )
                    : undefined
                }
              />
            )}
          </Box>

          {activeTab !== 'session' && <RangeIndicator range={range} />}

          <Box marginTop={1}>
            <Text italic color={theme.text.secondary}>
              {hintText}
            </Text>
          </Box>
        </Box>
      </Box>
    </Box>
  );
};

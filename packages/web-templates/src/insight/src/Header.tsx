// eslint-disable-next-line @typescript-eslint/no-unused-vars
import React from 'react';
import type { InsightData } from './types';

// 【補足】このファイルの役割: インサイト画面の見出し部分と、数値サマリーの行（StatsRow）を描画する。
// StatsRow は App.tsx から使われる。Header は App.tsx では使われておらず（App は独自の見出しを描画）、
// 現状は未使用の可能性がある【推測】。

// Header Component
// 見出しコンポーネント
export function Header({
  data,
  dateRangeStr,
}: {
  data: InsightData;
  dateRangeStr: string;
}) {
  const { totalMessages, totalSessions } = data;

  return (
    <header className="mb-8 space-y-3 text-center">
      <h1 className="text-3xl font-semibold text-slate-900 md:text-4xl">
        Qwen Code Insights
      </h1>
      <p className="text-sm text-slate-600">
        {totalMessages
          ? `${totalMessages} messages across ${totalSessions} sessions`
          : 'Your personalized coding journey and patterns'}
        {dateRangeStr && ` | ${dateRangeStr}`}
      </p>
    </header>
  );
}

// 【補足】メッセージ数・追加/削除行数・ファイル数・期間日数・1 日あたりメッセージ数を横並びで表示する。
// 分割代入の `= 0` は、プロパティが undefined のときの既定値（Java には無い構文）。
export function StatsRow({ data }: { data: InsightData }) {
  const {
    totalMessages = 0,
    totalLinesAdded = 0,
    totalLinesRemoved = 0,
    totalFiles = 0,
    // totalSessions = 0,
    // totalHours = 0,
    // （上の 2 行は現在使っていない項目をコメントアウトしたもの）
  } = data;

  // 【補足】heatmap のキーは日付文字列（日ごとの活動量）。最古と最新の日付の差から、両端を含む日数を求める。
  // 例: 1/1 と 1/3 → 差 2 日 → +1 で 3 日。
  const heatmapKeys = Object.keys(data.heatmap || {});
  let daysSpan = 0;
  if (heatmapKeys.length > 0) {
    const dates = heatmapKeys.map((d) => new Date(d));
    const timestamps = dates.map((d) => d.getTime());
    const minDate = new Date(Math.min(...timestamps));
    const maxDate = new Date(Math.max(...timestamps));
    const diffTime = Math.abs(maxDate.getTime() - minDate.getTime());
    daysSpan = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;
  }

  const msgsPerDay = daysSpan > 0 ? Math.round(totalMessages / daysSpan) : 0;

  return (
    <div className="stats-row">
      <div className="stat">
        <div className="stat-value">{totalMessages}</div>
        <div className="stat-label">Messages</div>
      </div>
      <div className="stat">
        <div className="stat-value">
          +{totalLinesAdded}/-{totalLinesRemoved}
        </div>
        <div className="stat-label">Lines</div>
      </div>
      <div className="stat">
        <div className="stat-value">{totalFiles}</div>
        <div className="stat-label">Files</div>
      </div>
      <div className="stat">
        <div className="stat-value">{daysSpan}</div>
        <div className="stat-label">Days</div>
      </div>
      <div className="stat">
        <div className="stat-value">{msgsPerDay}</div>
        <div className="stat-label">Msgs/Day</div>
      </div>
    </div>
  );
}

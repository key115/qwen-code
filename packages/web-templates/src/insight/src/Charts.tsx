import type { InsightData } from './types';
import { dayKey } from './dates';

// eslint-disable-next-line @typescript-eslint/no-unused-vars
import React from 'react';

// 【補足】このファイルの役割: インサイト画面のグラフ類（時間帯別の活動量バー、過去 1 年の活動ヒートマップ）を
// ライブラリを使わず素の HTML/SVG で描画するコンポーネント群。
// Qualitative.tsx の InteractionStyle（「How You Use Qwen Code」セクション）から DashboardCards と HeatmapSection が使われる。
// 元データ（activeHours / heatmap）は CLI の packages/cli/src/services/insight/generators/DataProcessor.ts が集計する。

// -----------------------------------------------------------------------------
// Existing Components
// 既存のコンポーネント
// -----------------------------------------------------------------------------

// Dashboard Cards Component
// ダッシュボードのカード群（現状は時間帯別グラフ 1 枚だけ）
export function DashboardCards({ insights }: { insights: InsightData }) {
  const cardClass = 'glass-card p-6';
  const sectionTitleClass =
    'text-lg font-semibold tracking-tight text-slate-900';

  return (
    <div className="grid gap-4 md:grid-cols-2 md:gap-6">
      <ActiveHoursChart
        activeHours={insights.activeHours}
        cardClass={cardClass}
        sectionTitleClass={sectionTitleClass}
      />
    </div>
  );
}

// Active Hours Chart Component
// 活動時間帯のグラフコンポーネント
// 【補足】activeHours は { 時(0〜23): 件数 }。これを朝・昼・夕・夜の 4 区分に合算し、
// 最大の区分を 100% とした横棒グラフで表示する。Record<number, number> は Java の Map<Integer, Integer> 相当の型。
export function ActiveHoursChart({
  activeHours,
  cardClass,
  sectionTitleClass,
}: {
  activeHours: Record<number, number>;
  cardClass: string;
  sectionTitleClass: string;
}) {
  const phases = [
    {
      label: 'Morning',
      time: '06:00 - 12:00',
      hours: [6, 7, 8, 9, 10, 11],
      color: '#fbbf24', // amber-400 （Tailwind CSS の色名）
    },
    {
      label: 'Afternoon',
      time: '12:00 - 18:00',
      hours: [12, 13, 14, 15, 16, 17],
      color: '#0ea5e9', // sky-500 （Tailwind CSS の色名）
    },
    {
      label: 'Evening',
      time: '18:00 - 22:00',
      hours: [18, 19, 20, 21],
      color: '#6366f1', // indigo-500 （Tailwind CSS の色名）
    },
    {
      label: 'Night',
      time: '22:00 - 06:00',
      hours: [22, 23, 0, 1, 2, 3, 4, 5],
      color: '#475569', // slate-600 （Tailwind CSS の色名）
    },
  ];

  const data = phases.map((phase) => {
    const total = phase.hours.reduce(
      (acc, hour) => acc + (activeHours[hour] || 0),
      0,
    );
    return { ...phase, total };
  });

  const maxTotal = Math.max(...data.map((d) => d.total));

  return (
    <div className={`${cardClass} h-full flex flex-col min-h-[320px]`}>
      <div className="flex items-center justify-between mb-4">
        <h3 className={sectionTitleClass}>Active Hours</h3>
      </div>
      <div className="flex-1 flex flex-col justify-center gap-4">
        {data.map((item) => (
          <div key={item.label} className="space-y-2">
            <div className="flex justify-between items-center text-sm">
              <div className="flex items-center gap-2">
                <span
                  className="rounded-full"
                  style={{
                    width: '12px',
                    height: '12px',
                    backgroundColor: item.color,
                  }}
                ></span>
                <span className="font-medium text-slate-700">{item.label}</span>
                <span className="text-xs text-slate-400 hidden xl:inline">
                  {item.time}
                </span>
              </div>
              <span className="font-semibold text-slate-900">{item.total}</span>
            </div>
            <div
              className="w-full rounded-full overflow-hidden"
              style={{ height: '12px', backgroundColor: '#e2e8f0' }}
            >
              <div
                className="h-full rounded-full"
                style={{
                  width: `${maxTotal > 0 ? (item.total / maxTotal) * 100 : 0}%`,
                  backgroundColor: item.color,
                }}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Heatmap Section Component
// ヒートマップのセクション（カード枠 + ヒートマップ本体 + 凡例）
export function HeatmapSection({
  heatmap,
}: {
  heatmap: Record<string, number>;
}) {
  const cardClass = 'glass-card p-6';
  const sectionTitleClass =
    'text-lg font-semibold tracking-tight text-slate-900';

  return (
    <div className={`${cardClass} mt-4 md:mt-6`}>
      <div className="mb-3">
        <h3 className={sectionTitleClass}>Activity Heatmap</h3>
        <p className="text-xs text-slate-500">Showing past year of activity</p>
      </div>
      <div className="heatmap-container">
        <div className="min-w-[720px] rounded-xl bg-white/70">
          <ActivityHeatmap heatmapData={heatmap} />
        </div>
      </div>
      <HeatmapLegend />
    </div>
  );
}

// Activity Heatmap Component
// 活動ヒートマップのコンポーネント
// 【補足】GitHub の「草（contribution graph）」と同じ形式の SVG。列 = 週、行 = 曜日（日〜土）で、
// 1 年前の今日から今日までの各日をマス目にし、その日の件数に応じて 5 段階の緑で塗る。
function ActivityHeatmap({
  heatmapData,
}: {
  heatmapData: Record<string, number>;
}) {
  const width = 1000;
  const height = 130;
  const cellSize = 14;
  const cellPadding = 2;

  const today = new Date();
  const oneYearAgo = new Date(today);
  oneYearAgo.setFullYear(today.getFullYear() - 1);

  // Generate all dates for the past year
  // 過去 1 年分のすべての日付を生成する
  const dates = [];
  const currentDate = new Date(oneYearAgo);
  while (currentDate <= today) {
    dates.push(new Date(currentDate));
    currentDate.setDate(currentDate.getDate() + 1);
  }

  // 【補足】色の段階のしきい値。0 件 → colors[0]、1〜3 件 → colors[1]、4〜9 → [2]、10〜19 → [3]、20 以上 → [4]。
  // （getColor は上の段階から順に「しきい値以上か」を見る。2 と 3 も colors[1] になる点に注意）
  const colorLevels = [0, 2, 4, 10, 20];
  // GitHub contribution graph color palette (green)
  // GitHub のコントリビューショングラフと同じ配色（緑系）
  const colors = ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'];

  function getColor(value: number) {
    if (value === 0) return colors[0];
    for (let i = colorLevels.length - 1; i >= 1; i--) {
      if (value >= colorLevels[i]) return colors[i];
    }
    return colors[1];
  }

  const startX = 50;
  const startY = 20;

  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];

  // Calculate start day of week (0 = Sunday, 1 = Monday, etc.)
  // 開始日の曜日を求める（0 = 日曜、1 = 月曜、…）
  // 【補足】最初の週の列で、開始日より前の曜日のマスを空けるためのずらし量として使う。
  // 例: 開始日が水曜（3）なら、index 0 の日は adjustedIndex 3 → 0 列目の 4 行目になる。
  const startDayOfWeek = oneYearAgo.getDay();

  // Generate month labels
  // 月のラベルを生成する
  const monthLabels: Array<{ x: number; text: string }> = [];
  let lastMonth = -1;
  let lastX = -100; // Initialize with a value far to the left （左端よりずっと左の値で初期化し、最初のラベルは必ず置かれるようにする）

  dates.forEach((date, index) => {
    // Calculate position
    // 位置を計算する
    const adjustedIndex = index + startDayOfWeek;
    const week = Math.floor(adjustedIndex / 7);
    const x = startX + week * (cellSize + cellPadding);

    const currentMonth = date.getMonth();

    // Add month label if month changes
    // 月が変わったら月ラベルを追加する
    if (currentMonth !== lastMonth) {
      // Only add label if there is enough space from the previous one
      // Approximate width of a month label is about 25-30px
      // 直前のラベルから十分な間隔があるときだけ追加する（ラベル同士の重なり防止）。
      // 月ラベルの幅はおよそ 25〜30px。
      if (x - lastX > 30) {
        monthLabels.push({
          x,
          text: months[currentMonth],
        });
        lastX = x;
      }
      lastMonth = currentMonth;
    }
  });

  // 【補足】以下の JSX 内コメントの訳: 「Render heatmap cells」= 各日のマス目を描画、
  // 「Render month labels」= 上端に月ラベルを描画。各マスの <title> はマウスオーバー時のツールチップになる。
  return (
    <svg
      className="heatmap-svg"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
    >
      {/* Render heatmap cells */}
      {dates.map((date, index) => {
        // Calculate grid position based on calendar week and day
        // 暦の週と曜日からマス目の位置を計算する（列 = 週、行 = 曜日）
        const adjustedIndex = index + startDayOfWeek;
        const week = Math.floor(adjustedIndex / 7);
        const day = date.getDay(); // 0 (Sun) to 6 (Sat) （0 = 日曜 〜 6 = 土曜）

        const x = startX + week * (cellSize + cellPadding);
        const y = startY + day * (cellSize + cellPadding);

        // Local key to match both the local grid cursor above and the
        // local storage keys (#6835) — the previous UTC key landed the
        // value under a weekday label off by one day for non-UTC viewers.
        // ローカル時刻のキーを使い、上のローカル基準のマス目の位置と、ローカル基準で保存された
        // 集計キー（#6835）の両方に合わせる。以前の UTC 基準のキーでは、UTC 以外の地域の閲覧者に対して
        // 値が 1 日ずれた曜日の行に表示されていた。
        const dateKey = dayKey(date);
        const value = heatmapData[dateKey] || 0;
        const color = getColor(value);

        return (
          <rect
            key={dateKey}
            className="heatmap-day"
            x={x}
            y={y}
            width={cellSize}
            height={cellSize}
            rx="2"
            fill={color}
            data-date={dateKey}
            data-count={value}
          >
            <title>
              {dateKey}: {value} activities
            </title>
          </rect>
        );
      })}

      {/* Render month labels */}
      {monthLabels.map((label, index) => (
        <text key={index} x={label.x} y="15" fontSize="12" fill="#64748b">
          {label.text}
        </text>
      ))}
    </svg>
  );
}

// Heatmap Legend Component (outside SVG)
// ヒートマップの凡例コンポーネント（SVG の外に置く）。色は ActivityHeatmap の colors と揃えている。
function HeatmapLegend() {
  const colors = ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'];

  return (
    <div className="flex items-center gap-2 mt-4">
      <span className="text-xs text-slate-500">Less</span>
      {colors.map((color, index) => (
        <span
          key={index}
          className="inline-block rounded"
          style={{
            width: '10px',
            height: '10px',
            backgroundColor: color,
          }}
        />
      ))}
      <span className="text-xs text-slate-500">More</span>
    </div>
  );
}

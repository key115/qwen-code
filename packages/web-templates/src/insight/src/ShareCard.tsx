// eslint-disable-next-line @typescript-eslint/no-unused-vars
import React from 'react';
import type { InsightData } from './types';
import { dayKey, parseDayKey } from './dates';

// 【補足】このファイルの役割: insight レポートの「Share as Card」機能用のカード画像の元になる
// React コンポーネント群。
// - App.tsx が <ShareCard data={data} theme={cardTheme} /> を画面外に常時描画しておき、
//   ユーザーがボタンを押すと document.getElementById('share-card') で取り出して
//   html2canvas（DOM を canvas に描き写すライブラリ）で PNG 化する。
// - html2canvas は外部 CSS の再現が不完全なため、Tailwind クラスではなく
//   すべてインライン style で見た目を指定している【推測】。
// - 上段に統計値、左にミニヒートマップ（直近約 26 週）、右に時間帯別アクティビティと
//   LLM による定性分析（interactionStyle / memorableMoment）を表示する。
// - 先頭の `import React` は未使用に見えるが、tsconfig の `"jsx": "react"` では JSX が
//   React.createElement(...) に変換されるためスコープに必要（eslint の誤検知を抑止している）。

/**
 * Theme configuration for the share card
 *
 * 日本語
 * シェアカードのテーマ設定（ライト / ダーク）。
 * 【補足】`'light' | 'dark'` は文字列リテラルのユニオン型で、Java の enum に近い役割を
 * 型レベルだけで果たす（実行時の値はただの文字列）。
 */
export type Theme = 'light' | 'dark';

// 【補足】テーマごとの配色一式。下の各サブコンポーネント（StatBox など）に `theme` として渡される。
interface ThemeConfig {
  background: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  cardBackground: string;
  cardBackgroundSecondary: string;
  borderColor: string;
  heatmapColors: string[];
  heatmapEmpty: string;
}

// 【補足】`Record<Theme, ThemeConfig>` は「Theme の全キーを必ず持つマップ」の型。
// 'light' / 'dark' のどちらかを書き忘れるとコンパイルエラーになる（Java の EnumMap に近いが網羅が強制される）。
const themes: Record<Theme, ThemeConfig> = {
  light: {
    background: 'linear-gradient(135deg, #f8fafc 0%, #f1f5f9 100%)',
    textPrimary: '#0f172a',
    textSecondary: '#475569',
    textMuted: '#64748b',
    cardBackground: 'rgba(255,255,255,0.7)',
    cardBackgroundSecondary: 'rgba(255,255,255,0.5)',
    borderColor: '#e2e8f0',
    // GitHub contribution graph color palette (light mode)
    // GitHub の草（contribution graph）と同じ配色（ライトモード）。薄い→濃いの 4 段階
    heatmapColors: ['#9be9a8', '#40c463', '#30a14e', '#216e39'],
    heatmapEmpty: '#ebedf0',
  },
  dark: {
    background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
    textPrimary: '#f8fafc',
    textSecondary: '#e2e8f0',
    textMuted: '#94a3b8',
    cardBackground: 'rgba(255,255,255,0.05)',
    cardBackgroundSecondary: 'rgba(255,255,255,0.04)',
    borderColor: 'rgba(255,255,255,0.08)',
    // GitHub contribution graph color palette (dark mode)
    // GitHub の草（contribution graph）と同じ配色（ダークモード）
    heatmapColors: ['#0e4429', '#006d32', '#26a641', '#39d353'],
    heatmapEmpty: '#2d333b',
  },
};

/**
 * A hidden 1200x675 card optimized for Twitter/X sharing.
 * Rendered off-screen; captured by html2canvas when the user clicks "Share as Card".
 *
 * 日本語
 * Twitter/X での共有向けに最適化した、非表示の 1200x675 のカード。
 * 画面外に描画しておき、ユーザーが「Share as Card」をクリックすると html2canvas でキャプチャされる。
 * 【補足】「画面外」は style の position: absolute + left/top: -9999px で実現している。
 * display: none にすると html2canvas がレイアウトを計算できないため、見えない位置に置く方式【推測】。
 * id="share-card" は App.tsx が要素を探すキーなので変更しないこと。
 * 引数は分割代入（`{ data, theme = 'light' }`）で受け取り、theme 省略時は 'light'。
 */
export function ShareCard({
  data,
  theme = 'light',
}: {
  data: InsightData;
  theme?: Theme;
}) {
  const t = themes[theme];

  // 【補足】data から必要な値を分割代入で取り出し、未定義なら 0 / {} を既定値にする。
  // 古いデータや欠損があってもカードの描画が落ちないようにするため。
  const {
    totalMessages = 0,
    totalSessions = 0,
    totalLinesAdded = 0,
    totalLinesRemoved = 0,
    totalFiles = 0,
    currentStreak = 0,
    longestStreak = 0,
    activeHours = {},
  } = data;

  // Calculate active days
  // 活動日数（ヒートマップに記録がある日の数）と、表示用の期間文字列「最古日 — 最新日」を計算する
  const heatmapKeys = Object.keys(data.heatmap || {});
  let activeDays = 0;
  let dateRangeStr = '';
  if (heatmapKeys.length > 0) {
    activeDays = heatmapKeys.length;
    const timestamps = heatmapKeys.map((d) => parseDayKey(d).getTime());
    const minDate = new Date(Math.min(...timestamps));
    const maxDate = new Date(Math.max(...timestamps));
    const fmt = (d: Date) => dayKey(d);
    dateRangeStr = `${fmt(minDate)} — ${fmt(maxDate)}`;
  }

  // Key pattern (truncated for card)
  // 利用スタイルの特徴的なパターン（カード用に短縮）
  // 【注意: 実装との差異】コメントでは「短縮（truncated）」とあるが、実際には切り詰め処理はなく値をそのまま使う。
  // 【補足】`?.` はオプショナルチェーン（途中が null/undefined なら undefined を返す）、
  // `??` は左辺が null/undefined のときだけ右辺を使う演算子。定性分析が未実行でも安全に null になる。
  const keyPattern = data.qualitative?.interactionStyle?.key_pattern ?? null;

  // Memorable moment headline (truncated)
  // 印象に残った出来事の見出し（短縮）
  // 【注意: 実装との差異】こちらも実際には切り詰めていない。
  const truncatedHeadline = data.qualitative?.memorableMoment?.headline ?? null;

  // Mini heatmap: last 52 weeks (simplified 7-row grid)
  // ミニヒートマップ: 直近 52 週分（簡略化した 7 行のグリッド）
  // 【注意: 実装との差異】buildMiniHeatmap() の weeksToShow は 26 なので、実際は直近約 26 週（約半年）分。

  // 【補足】以下の JSX の構成（JSX 内の英語コメントの訳をここにまとめる）:
  // - Header: タイトル「Qwen Code Insights」、期間、右上に qwen.ai
  // - Stats Grid: メッセージ数・セッション数・変更行数・ファイル数・連続日数・最長連続日数の 6 列
  // - Body: Heatmap + Tools + Moment（本体。2 列グリッド）
  //   - Left: Mini Heatmap（左: ミニヒートマップと凡例）
  //   - Right: Active Hours + Moment（右: 時間帯別アクティビティと印象的な瞬間）
  //     - Active Hours: 朝/昼/夕/夜ごとの活動量バー
  //     - Key Pattern + Memorable Moment: 利用パターンと印象的な出来事。
  //       Decorative large quote mark = 装飾用の大きな引用符「“」
  // - Footer: 生成日と GitHub リポジトリ URL
  const miniHeatmap = buildMiniHeatmap(data.heatmap || {}, t);

  return (
    <div
      id="share-card"
      style={{
        width: '1200px',
        background: t.background,
        color: t.textPrimary,
        fontFamily:
          'ui-sans-serif, system-ui, sans-serif, "Apple Color Emoji", "Segoe UI Emoji"',
        display: 'flex',
        flexDirection: 'column',
        padding: '48px 56px',
        position: 'absolute',
        left: '-9999px',
        top: '-9999px',
        overflow: 'hidden',
        boxSizing: 'border-box',
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: '32px',
        }}
      >
        <div>
          <div
            style={{
              fontSize: '32px',
              fontWeight: 700,
              letterSpacing: '-0.02em',
              lineHeight: 1.2,
            }}
          >
            Qwen Code Insights
          </div>
          <div
            style={{
              fontSize: '14px',
              color: t.textMuted,
              marginTop: '6px',
            }}
          >
            {dateRangeStr}
          </div>
        </div>
        <div
          style={{
            fontSize: '11px',
            color: t.textMuted,
            textTransform: 'uppercase',
            letterSpacing: '0.15em',
            paddingTop: '8px',
          }}
        >
          qwen.ai
        </div>
      </div>

      {/* Stats Grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(6, 1fr)',
          gap: '16px',
          marginBottom: '32px',
        }}
      >
        <StatBox value={String(totalMessages)} label="Messages" theme={t} />
        <StatBox value={String(totalSessions)} label="Sessions" theme={t} />
        <StatBox
          value={`+${totalLinesAdded}/-${totalLinesRemoved}`}
          label="Lines Changed"
          small
          theme={t}
        />
        <StatBox value={String(totalFiles)} label="Files" theme={t} />
        <StatBox value={`${currentStreak}d`} label="Streak" theme={t} />
        <StatBox value={`${longestStreak}d`} label="Best Streak" theme={t} />
      </div>

      {/* Body: Heatmap + Tools + Moment */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: '24px',
          marginBottom: '16px',
        }}
      >
        {/* Left: Mini Heatmap */}
        <div
          style={{
            background: t.cardBackground,
            borderRadius: '12px',
            padding: '20px',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <div
            style={{
              fontSize: '12px',
              fontWeight: 600,
              color: t.textMuted,
              textTransform: 'uppercase',
              letterSpacing: '0.08em',
              marginBottom: '12px',
            }}
          >
            Activity · {activeDays} active days
          </div>
          <div
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <MiniHeatmapGrid cells={miniHeatmap} />
          </div>
          <MiniHeatmapLegend theme={t} />
        </div>

        {/* Right: Active Hours + Moment */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '16px',
          }}
        >
          {/* Active Hours */}
          <div
            style={{
              background: t.cardBackground,
              borderRadius: '12px',
              padding: '20px',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div
              style={{
                fontSize: '12px',
                fontWeight: 600,
                color: t.textMuted,
                textTransform: 'uppercase',
                letterSpacing: '0.08em',
                marginBottom: '12px',
              }}
            >
              Active Hours
            </div>
            <div
              style={{
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                gap: '10px',
              }}
            >
              <ActiveHoursChart activeHours={activeHours} theme={t} />
            </div>
          </div>

          {/* Key Pattern + Memorable Moment */}
          <div
            style={{
              background: t.cardBackgroundSecondary,
              borderRadius: '12px',
              padding: '16px 16px',
              position: 'relative',
            }}
          >
            {/* Decorative large quote mark */}
            <div
              style={{
                position: 'absolute',
                left: '12px',
                fontSize: '64px',
                fontWeight: 700,
                color:
                  theme === 'light'
                    ? 'rgba(99,102,241,0.15)'
                    : 'rgba(99,102,241,0.2)',
                lineHeight: 1,
                fontFamily: 'Georgia, "Times New Roman", serif',
                userSelect: 'none',
                pointerEvents: 'none',
              }}
            >
              &ldquo;
            </div>
            <div
              style={{
                paddingLeft: '40px',
                position: 'relative',
              }}
            >
              {keyPattern && (
                <div
                  style={{
                    fontSize: '13px',
                    color: t.textSecondary,
                    lineHeight: 1.6,
                    marginBottom: truncatedHeadline ? '8px' : 0,
                  }}
                >
                  {keyPattern}
                </div>
              )}
              {truncatedHeadline && (
                <div
                  style={{
                    fontSize: '12px',
                    color: t.textMuted,
                    lineHeight: 1.5,
                    fontStyle: 'italic',
                  }}
                >
                  {truncatedHeadline}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Footer */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginTop: 'auto',
          paddingTop: '24px',
          borderTop: `1px solid ${t.borderColor}`,
          flexShrink: 0,
        }}
      >
        <div style={{ fontSize: '12px', color: t.textMuted }}>
          Generated by Qwen Code · {dayKey(new Date())}
        </div>
        <div style={{ fontSize: '12px', color: t.textMuted }}>
          github.com/QwenLM/qwen-code
        </div>
      </div>
    </div>
  );
}

// 【補足】統計値 1 つ分（大きな数値 + 小さなラベル）を表示する小コンポーネント。
// small=true のとき数値の文字を小さくする（「+123/-45」のような長い値向け）。
function StatBox({
  value,
  label,
  small,
  theme,
}: {
  value: string;
  label: string;
  small?: boolean;
  theme: ThemeConfig;
}) {
  return (
    <div style={{ textAlign: 'center' }}>
      <div
        style={{
          fontSize: small ? '18px' : '28px',
          fontWeight: 700,
          color: theme.textPrimary,
          lineHeight: 1.2,
        }}
      >
        {value}
      </div>
      <div
        style={{
          fontSize: '11px',
          color: theme.textMuted,
          textTransform: 'uppercase',
          letterSpacing: '0.05em',
          marginTop: '4px',
        }}
      >
        {label}
      </div>
    </div>
  );
}

// 【補足】時間帯別アクティビティの横棒グラフ。
// activeHours は「時（0〜23）→ 件数」のマップで、これを Morning / Afternoon / Evening / Night の
// 4 区分に合算し、最大値を 100% とした相対的な長さのバーで表示する。
function ActiveHoursChart({
  activeHours,
  theme,
}: {
  activeHours: { [hour: number]: number };
  theme: ThemeConfig;
}) {
  const phases = [
    {
      label: 'Morning',
      time: '06–12',
      hours: [6, 7, 8, 9, 10, 11],
      color: '#fbbf24',
    },
    {
      label: 'Afternoon',
      time: '12–18',
      hours: [12, 13, 14, 15, 16, 17],
      color: '#0ea5e9',
    },
    {
      label: 'Evening',
      time: '18–22',
      hours: [18, 19, 20, 21],
      color: '#6366f1',
    },
    {
      label: 'Night',
      time: '22–06',
      hours: [22, 23, 0, 1, 2, 3, 4, 5],
      color: '#475569',
    },
  ];

  const data = phases.map((phase) => ({
    ...phase,
    total: phase.hours.reduce((acc, h) => acc + (activeHours[h] || 0), 0),
  }));
  // 【補足】最低値を 1 にしているのは、全区分 0 件のときに 0 除算（NaN）を避けるため。
  const maxTotal = Math.max(...data.map((d) => d.total), 1);

  return (
    <>
      {data.map((item) => {
        const pct = maxTotal > 0 ? (item.total / maxTotal) * 100 : 0;
        return (
          <div key={item.label}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                fontSize: '12px',
                marginBottom: '4px',
              }}
            >
              <div
                style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
              >
                <span
                  style={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    backgroundColor: item.color,
                    display: 'inline-block',
                    flexShrink: 0,
                  }}
                />
                <span style={{ color: theme.textSecondary, fontWeight: 500 }}>
                  {item.label}
                </span>
                <span style={{ color: theme.textMuted, fontSize: '11px' }}>
                  {item.time}
                </span>
              </div>
              <span style={{ color: theme.textMuted, fontWeight: 600 }}>
                {item.total}
              </span>
            </div>
            <div
              style={{
                height: '6px',
                background: theme.borderColor,
                borderRadius: '3px',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${pct}%`,
                  height: '100%',
                  backgroundColor: item.color,
                  borderRadius: '3px',
                }}
              />
            </div>
          </div>
        );
      })}
    </>
  );
}

/** Build a 7x~26 grid of intensity values for the mini heatmap (last ~6 months). （ミニヒートマップ用に、7 行 × 約 26 列の強度グリッドを作る。直近約 6 か月分） */
// 【補足】処理の流れ:
// 1. 今日から 26 週 × 7 日前を開始日とし、その週の日曜日まで戻して揃える。
// 2. 終了日は今週の土曜日。
// 3. 開始日から終了日まで 1 日ずつ進め、heatmap[YYYY-MM-DD] の件数を色に変換して配列に積む。
// 戻り値は 1 次元配列で、MiniHeatmapGrid が「7 件ごとに 1 列（日〜土）」として並べる。
function buildMiniHeatmap(
  heatmap: Record<string, number>,
  theme: ThemeConfig,
): Array<{ color: string }> {
  const today = new Date();
  const weeksToShow = 26;
  const totalDays = weeksToShow * 7;

  const startDate = new Date(today);
  startDate.setDate(startDate.getDate() - totalDays + 1);
  // Align to the beginning of the week (Sunday)
  // 週の始まり（日曜日）に揃える。getDay() は日曜 = 0
  startDate.setDate(startDate.getDate() - startDate.getDay());

  const cells: Array<{ color: string }> = [];

  const endDate = new Date(today);
  endDate.setDate(endDate.getDate() + (6 - endDate.getDay())); // end of this week （今週の終わり＝土曜日）

  const d = new Date(startDate);
  while (d <= endDate) {
    // Local key: the cursor walks local days, and storage keys are local
    // (#6835) — a UTC key here shifted the whole strip for non-UTC viewers.
    // ローカルのキーを使う: カーソル d はローカル日単位で進み、保存されているキーもローカル基準（#6835）。
    // ここで UTC のキーを使うと、UTC 以外のタイムゾーンの閲覧者では帯全体が 1 日ずれていた。
    const key = dayKey(d);
    const val = heatmap[key] || 0;
    cells.push({ color: heatColor(val, theme) });
    d.setDate(d.getDate() + 1);
  }

  return cells;
}

// GitHub contribution graph color palette - theme aware
// GitHub の草と同じ配色を、テーマに応じて返す。
// 【補足】件数 0 → 空色、1 → 1 段目、2〜3 → 2 段目、4〜9 → 3 段目、10 以上 → 最も濃い色。
function heatColor(val: number, theme: ThemeConfig): string {
  if (val === 0) return theme.heatmapEmpty;
  if (val < 2) return theme.heatmapColors[0];
  if (val < 4) return theme.heatmapColors[1];
  if (val < 10) return theme.heatmapColors[2];
  return theme.heatmapColors[3];
}

// 【補足】buildMiniHeatmap() の結果を SVG の正方形（rect）で描画する。
// i 番目のセルは「列 = i / 7（切り捨て）、行 = i % 7」に置く（列 = 週、行 = 曜日）。
function MiniHeatmapGrid({ cells }: { cells: Array<{ color: string }> }) {
  const rows = 7;
  const cols = Math.ceil(cells.length / rows);
  const cellSize = 14;
  const gap = 3;
  const svgWidth = cols * (cellSize + gap);
  const svgHeight = rows * (cellSize + gap);

  return (
    <svg
      width={svgWidth}
      height={svgHeight}
      viewBox={`0 0 ${svgWidth} ${svgHeight}`}
    >
      {cells.map((cell, i) => {
        const col = Math.floor(i / rows);
        const row = i % rows;
        return (
          <rect
            key={i}
            x={col * (cellSize + gap)}
            y={row * (cellSize + gap)}
            width={cellSize}
            height={cellSize}
            rx={2}
            fill={cell.color}
          />
        );
      })}
    </svg>
  );
}

// Mini Heatmap Legend Component for ShareCard (theme aware)
// シェアカード用ミニヒートマップの凡例（Less 〜 More）。テーマ対応
function MiniHeatmapLegend({ theme }: { theme: ThemeConfig }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        marginTop: '12px',
      }}
    >
      <span style={{ fontSize: '11px', color: theme.textMuted }}>Less</span>
      {[
        theme.heatmapEmpty,
        theme.heatmapColors[0],
        theme.heatmapColors[1],
        theme.heatmapColors[2],
        theme.heatmapColors[3],
      ].map((color, index) => (
        <span
          key={index}
          style={{
            width: '10px',
            height: '10px',
            borderRadius: '2px',
            backgroundColor: color,
            display: 'inline-block',
          }}
        />
      ))}
      <span style={{ fontSize: '11px', color: theme.textMuted }}>More</span>
    </div>
  );
}

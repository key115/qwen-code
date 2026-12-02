/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useRef, useState, type MouseEvent } from 'react';
import { useI18n } from '../../i18n';
import { formatMegaTokens } from '../../utils/formatTokenCount';
import styles from './TokenHeatmap.module.css';

// 【補足】このファイルの役割: GitHub の「草（contribution graph）」風の、日別トークン使用量ヒートマップ。
// 呼び出し元は UsageDashboardTab.tsx（約 12 か月分の heatmap と days を渡す）。
// 列 = 週（月曜始まり）、行 = 曜日のグリッドに 1 日 1 マスを並べ、使用量に応じて 0〜4 の 5 段階で色付けする。
// ホバーで日付・トークン数・キャッシュ読み取り率をツールチップ表示する。

const MS_PER_DAY = 86_400_000;
// GitHub-style 5-step ramp: 0 = empty track, 1..4 = increasing intensity.
// GitHub 風の 5 段階の濃淡: 0 = 空のマス、1..4 = 使用量が多いほど濃くなる。
// 【補足】LEVEL_COUNT は最上位レベルの値（4）。MS_PER_DAY は 1 日のミリ秒数（`_` は数値の桁区切り）。
const LEVEL_COUNT = 4;

interface HeatmapDay {
  tokens: number;
  /** cachedTokens / inputTokens for that day, 0..1. （その日のキャッシュ済みトークン / 入力トークン。0..1 の比率） */
  cacheReadRate: number;
}

interface TokenHeatmapProps {
  /** Per-day cells keyed by local `YYYY-MM-DD`. （ローカル日付 `YYYY-MM-DD` をキーにした日ごとのデータ） */
  heatmap: Record<string, HeatmapDay>;
  /** Trailing days the daemon aggregated (drives the rendered window). （デーモンが集計した直近の日数。描画する期間を決める） */
  days: number;
}

// 【補足】以下は描画用の内部モデル型。Cell は 1 マス、MonthLabel は月ラベルの位置（週の列番号）、
// HeatmapModel はグリッド全体、Tooltip はツールチップの表示位置（wrap 要素基準の px）と文言。
interface Cell {
  dateKey: string;
  tokens: number;
  cacheReadRate: number;
  level: number;
  isToday: boolean;
  /** 0 = Monday … 6 = Sunday. （0 = 月曜 … 6 = 日曜 を表す曜日の行番号） */
  weekday: number;
  /** Column index (0-based) from the earliest rendered week. （描画する最も古い週から数えた列番号（0 始まり）） */
  week: number;
}

interface MonthLabel {
  week: number;
  text: string;
}

interface HeatmapModel {
  cells: Cell[];
  months: MonthLabel[];
  weeks: number;
}

interface Tooltip {
  left: number;
  top: number;
  text: string;
}

// 【補足】ローカル時刻でその日の 0:00 を表す Date を返す。
function startOfLocalDay(ms: number): Date {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d;
}

// 【補足】Date をローカル日付の `YYYY-MM-DD` 文字列へ変換する（toISOString は UTC になるため使わない）。
// getMonth() は 0 始まりなので +1 する（Java の旧 Calendar と同じ癖）。
function localDateKey(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Quartile thresholds over the nonzero day totals, so a few heavy days don't
 * flatten every other day to level 1. Returns the 25/50/75 percentile cut
 * points; `levelFor` maps a value onto 0..4 against them.
 *
 * 日本語
 * 0 でない日別合計に対する四分位の閾値。少数の極端に多い日があっても、他の日がすべて
 * レベル 1 に潰れてしまわないようにする。25/50/75 パーセンタイルの区切り値を返し、
 * `levelFor` がそれと比較して値を 0..4 に割り当てる。
 * 【補足】単純に最大値で割る線形スケールだと外れ値に引きずられるため、順位ベースで区切っている。
 * `!`（非 null アサーション）は「この添字は必ず範囲内」とコンパイラに伝える TypeScript 固有の記法。
 */
function quartileThresholds(values: number[]): [number, number, number] {
  const nonzero = values.filter((v) => v > 0).sort((a, b) => a - b);
  if (nonzero.length === 0) return [0, 0, 0];
  const at = (p: number) =>
    nonzero[
      Math.min(nonzero.length - 1, Math.floor(p * (nonzero.length - 1)))
    ]!;
  return [at(0.25), at(0.5), at(0.75)];
}

// 【補足】値を閾値と比較して 0〜4 のレベルに変換する。引数の `[t1, t2, t3]` はタプル型の分割代入。
function levelFor(v: number, [t1, t2, t3]: [number, number, number]): number {
  if (v <= 0) return 0;
  if (v <= t1) return 1;
  if (v <= t2) return 2;
  if (v <= t3) return 3;
  return LEVEL_COUNT;
}

// 【補足】ヒートマップの描画モデルを組み立てる。手順:
//   1. 今日から (days-1) 日前までを表示期間とし、その開始日を含む週の月曜日をグリッド開始日にする。
//   2. グリッド開始日から今日まで 1 日ずつ進め、各日のトークン数・キャッシュ率・曜日（行）・週（列）を記録する。
//   3. 全日の値から四分位の閾値を計算し、各マスにレベルを付ける。
//   4. 各週の月曜日の月が変わったところに月ラベルを置く（locale に合わせた短い月名）。
// 【補足】変数名 window はブラウザのグローバル window を関数内で隠している（シャドーイング）が、ここでは期間の日数の意味。
function buildModel(
  heatmap: Record<string, HeatmapDay>,
  days: number,
  locale: string,
): HeatmapModel {
  const window = Math.max(1, Math.floor(days));
  const today = startOfLocalDay(Date.now());
  const first = startOfLocalDay(today.getTime() - (window - 1) * MS_PER_DAY);
  // Align the first column to a Monday so weeks stack cleanly (Mon..Sun).
  // 最初の列を月曜日に揃え、各週が（月..日）の形できれいに縦に並ぶようにする。
  // 【補足】getDay() は 0=日曜…6=土曜。(+6)%7 で 0=月曜…6=日曜 に変換している。
  const firstWeekday = (first.getDay() + 6) % 7;
  const gridStart = startOfLocalDay(
    first.getTime() - firstWeekday * MS_PER_DAY,
  );

  const totalDays =
    Math.round((today.getTime() - gridStart.getTime()) / MS_PER_DAY) + 1;

  const rawCells: Array<Omit<Cell, 'level'>> = [];
  const values: number[] = [];
  const todayKey = localDateKey(today);
  // Advance by calendar day (DST-safe); a fixed `i * MS_PER_DAY` offset drifts
  // a date across a spring-forward / fall-back transition.
  // 暦日単位で進める（夏時間（DST）に安全）。固定の `i * MS_PER_DAY` オフセットだと、夏時間の
  // 開始・終了をまたぐときに日付がずれてしまう。
  const cursor = new Date(gridStart.getTime());
  for (let i = 0; i < totalDays; i++) {
    const key = localDateKey(cursor);
    const cell = heatmap[key];
    const tokens = cell?.tokens ?? 0;
    values.push(tokens);
    rawCells.push({
      dateKey: key,
      tokens,
      cacheReadRate: cell?.cacheReadRate ?? 0,
      isToday: key === todayKey,
      weekday: i % 7,
      week: Math.floor(i / 7),
    });
    cursor.setDate(cursor.getDate() + 1);
  }

  const thresholds = quartileThresholds(values);
  const cells: Cell[] = rawCells.map((c) => ({
    ...c,
    level: levelFor(c.tokens, thresholds),
  }));
  const weeks = Math.ceil(totalDays / 7);

  // Label a month at the first week whose Monday falls in a new month.
  // Advance the Monday cursor by 7 calendar days (DST-safe), same reason as above.
  // 月曜日が新しい月に入った最初の週に、その月のラベルを付ける。
  // 月曜日のカーソルは暦日で 7 日ずつ進める（上と同じ理由で夏時間に安全）。
  const months: MonthLabel[] = [];
  let lastMonth = -1;
  const monthCursor = new Date(gridStart.getTime());
  for (let w = 0; w < weeks; w++) {
    const m = monthCursor.getMonth();
    if (m !== lastMonth) {
      months.push({
        week: w,
        text: monthCursor.toLocaleDateString(locale, { month: 'short' }),
      });
      lastMonth = m;
    }
    monthCursor.setDate(monthCursor.getDate() + 7);
  }

  return { cells, months, weeks };
}

export function TokenHeatmap({ heatmap, days }: TokenHeatmapProps) {
  const { t, language } = useI18n();
  // 【補足】language（表示言語）も依存に含め、月名の表記を言語切り替えに追従させる。
  const model = useMemo(
    () => buildModel(heatmap, days, language),
    [heatmap, days, language],
  );
  const wrapRef = useRef<HTMLDivElement>(null);
  const [tooltip, setTooltip] = useState<Tooltip | null>(null);

  // Mon/Wed/Fri row labels, matching the mockup (weekday index 0/2/4).
  // 月/水/金の行ラベル。モックアップに合わせる（曜日インデックス 0/2/4）。
  const weekdayLabels: Record<number, string> = {
    0: t('daemon.usage.dowMon'),
    2: t('daemon.usage.dowWed'),
    4: t('daemon.usage.dowFri'),
  };

  // Delegated hover: read the cell's data-* and place a tooltip centered above
  // it, positioned relative to the wrap so horizontal scroll doesn't offset it.
  // Gaps between cells (no data-date) leave the current tooltip untouched to
  // avoid flicker; leaving the grid clears it.
  // イベント委譲（event delegation）によるホバー処理: マスの data-* 属性を読み、そのマスの中央上に
  // ツールチップを置く。位置は wrap 要素からの相対座標なので、横スクロールしてもずれない。
  // マス同士の隙間（data-date が無い）ではちらつきを避けるため現在のツールチップをそのまま残し、
  // グリッドから出たら消す。
  // 【補足】マスごとにハンドラを付ける代わりに親要素 1 か所の onMouseOver で受け、
  // closest('[data-date]') でどのマスかを特定する（365 個のマスにリスナーを付けずに済む）。
  const handlePointer = (e: MouseEvent<HTMLDivElement>) => {
    const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-date]');
    const wrap = wrapRef.current;
    if (!cell || !wrap) return;
    const date = cell.dataset['date'] ?? '';
    const tokens = Number(cell.dataset['tokens'] ?? '0');
    const cache = Number(cell.dataset['cache'] ?? '0');
    const cellRect = cell.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    setTooltip({
      left: cellRect.left - wrapRect.left + cellRect.width / 2,
      top: cellRect.top - wrapRect.top,
      text: t('daemon.usage.cellTokens', {
        date,
        tokens: formatMegaTokens(tokens),
        cache: Math.round(cache * 100),
      }),
    });
  };

  // 【補足】CSS Grid で配置する。1 列目は曜日ラベル、2 列目以降が週（gridColumn = week + 2）。
  // 1 行目は月ラベル、2 行目以降が曜日（gridRow = weekday + 2）。グリッド全体は role="img" とし、
  // 個々のマスではなく見出しで内容を伝える。
  return (
    <div className={styles.wrap} ref={wrapRef}>
      <div className={styles.legend}>
        <span className={styles.legendLabel}>{t('daemon.usage.low')}</span>
        {[0, 1, 2, 3, 4].map((lvl) => (
          <span
            key={lvl}
            className={`${styles.cell} ${styles.legendCell} ${styles[`lvl${lvl}`]}`}
          />
        ))}
        <span className={styles.legendLabel}>{t('daemon.usage.high')}</span>
      </div>
      <div
        className={styles.scroll}
        onMouseOver={handlePointer}
        onMouseLeave={() => setTooltip(null)}
      >
        <div
          className={styles.grid}
          role="img"
          aria-label={t('daemon.usage.heatmapTitle')}
          style={{
            gridTemplateColumns: `auto repeat(${model.weeks}, var(--hm-cell))`,
          }}
        >
          {model.months.map((m) => (
            <div
              key={`m-${m.week}`}
              className={styles.month}
              style={{ gridColumn: m.week + 2, gridRow: 1 }}
            >
              {m.text}
            </div>
          ))}
          {[0, 2, 4].map((wd) => (
            <div
              key={`wd-${wd}`}
              className={styles.weekday}
              style={{ gridColumn: 1, gridRow: wd + 2 }}
            >
              {weekdayLabels[wd]}
            </div>
          ))}
          {model.cells.map((c) => (
            <div
              key={c.dateKey}
              className={`${styles.cell} ${styles[`lvl${c.level}`]} ${
                c.isToday ? styles.today : ''
              }`}
              style={{ gridColumn: c.week + 2, gridRow: c.weekday + 2 }}
              data-date={c.dateKey}
              data-tokens={c.tokens}
              data-cache={c.cacheReadRate}
            />
          ))}
        </div>
      </div>
      {tooltip && (
        <div
          className={styles.tooltip}
          style={{ left: tooltip.left, top: tooltip.top }}
          role="status"
        >
          {tooltip.text}
        </div>
      )}
    </div>
  );
}

import { useMemo, useRef, useState, type PointerEvent } from 'react';
import styles from './SvgLineChart.module.css';

// 【補足】このファイルの役割: 外部ライブラリに依存しない、インライン SVG の折れ線グラフ部品。
// 呼び出し元は DaemonStatusDialog.tsx（デーモン状態ダッシュボードの時系列グラフ）と
// UsageDashboardTab.tsx（トークン使用量の推移）。複数系列を共通の x 軸（時間バケット）上に描き、
// マウスホバーで各系列の値と時刻をツールチップ表示する。凡例には最新値とピーク値を出す。
// `serve --web` のバンドルは CSP（Content Security Policy）が厳しく自己完結が求められるため、
// グラフライブラリを導入せず自前で小さく実装している。

// 【補足】1 本の系列（グラフの線 1 本）のデータ。

export interface ChartSeries {
  /** Legend label. （凡例に表示するラベル。React の key にも使うため系列間で一意であること） */
  label: string;
  /** Data points, oldest→newest; shares the x-axis with the other series. （データ点。古い→新しい順。他の系列と x 軸を共有する） */
  values: number[];
  /** CSS color for the line + swatch, e.g. `'var(--primary)'`. Applied as an
   *  SVG `stroke`/`fill` presentation attribute (not an inline style).
   *  （線と凡例の色見本に使う CSS の色。例: `'var(--primary)'`。インラインスタイルではなく
   *  SVG の `stroke`/`fill` 表示属性として適用する。【推測】CSP でインラインスタイルを避けるため） */
  color: string;
}

interface SvgLineChartProps {
  series: ChartSeries[];
  /** Epoch-ms timestamp per data point, aligned with `values`; drives the
   *  hover tooltip's time line.
   *  （データ点ごとのエポックミリ秒のタイムスタンプ。`values` と位置を揃える。
   *  ホバー時ツールチップの時刻行に使う） */
  timestamps?: number[];
  /** Format a y value for the peak label, per-series current value, and hover. （ピーク表示・系列ごとの最新値・ホバー表示に使う y 値の整形関数） */
  format?: (value: number) => string;
  /** Format a bucket timestamp for the hover tooltip header. （ホバー時ツールチップ見出しに出すバケット時刻の整形関数） */
  formatTime?: (t: number) => string;
  /** Start the y-axis at 0 (default) so magnitudes read honestly, vs. auto-min
   *  which exaggerates small wiggles.
   *  （y 軸を 0 から始める（既定）。量の大小を正直に見せるため。最小値に合わせる自動調整は
   *  小さな揺れを誇張してしまう） */
  zeroBased?: boolean;
  /** Accessible description of what the chart shows. （グラフ内容を説明するアクセシビリティ用ラベル） */
  ariaLabel?: string;
  /** Localized prefix for the peak-value label (default `'peak'`). （ピーク値ラベルの前置きの翻訳文字列。既定は `'peak'`） */
  peakLabel?: string;
}

// A wide, short viewBox stretched to the card width. `preserveAspectRatio:none`
// lets x fill the container (time needs no fixed aspect); `non-scaling-stroke`
// keeps the line crisp despite the non-uniform scale.
//
// 日本語
// 横長で低い viewBox をカード幅いっぱいに引き伸ばす。`preserveAspectRatio:none` により
// x 方向がコンテナ全体に広がる（時間軸には固定の縦横比は不要）。`non-scaling-stroke` を付けると、
// 縦横で拡大率が異なっても線の太さが変わらず、くっきり描ける。
// 【補足】PAD は線や点が端で切れないための余白。INNER_W/INNER_H は余白を除いた描画領域。
const VIEW_W = 320;
const VIEW_H = 64;
const PAD = 3;
const INNER_W = VIEW_W - PAD * 2;
const INNER_H = VIEW_H - PAD * 2;

// 【補足】NaN や Infinity を描画座標に混ぜないためのガード。有限数でなければ代替値を返す。
function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

// Approx. tooltip height (time header + a few series rows + padding). When the
// plot sits within this many px of its scroll container's top edge, the upward
// tooltip would clip, so we flip it below the cursor instead.
//
// 日本語
// ツールチップのおおよその高さ（時刻見出し + 数行の系列 + 余白）。グラフがスクロール
// コンテナの上端からこのピクセル数以内にあると、上向きのツールチップが切れてしまうため、
// 代わりにカーソルの下側へ反転表示する。
const TOOLTIP_CLEARANCE_PX = 84;

/** Nearest scrollable ancestor — its top edge is what clips an upward tooltip
 *  (e.g. DialogShell's `overflow-y: auto` body). Null when none is found.
 *  （最も近いスクロール可能な祖先要素。その上端が上向きツールチップを切り取る
 *  （例: DialogShell の `overflow-y: auto` な本文）。見つからなければ null） */
function findScrollParent(el: Element): Element | null {
  let node: Element | null = el.parentElement;
  while (node) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

// 【補足】formatTime 未指定時の既定: ブラウザのロケールに従った時刻表示。
function defaultFormatTime(t: number): string {
  return new Date(t).toLocaleTimeString();
}

/**
 * Dependency-free inline-SVG line chart for the Daemon Status dashboard. Draws
 * one or more equal-length series on a shared, zero-based y-axis, with a hover
 * cursor that reads out each series' value and the bucket time at that point.
 * Kept deliberately small rather than pulling a charting lib into the
 * self-contained, CSP-strict `serve --web` bundle.
 *
 * 日本語
 * デーモン状態（Daemon Status）ダッシュボード用の、依存ライブラリなしのインライン SVG 折れ線グラフ。
 * 1 本以上の同じ長さの系列を、共通の 0 始まりの y 軸上に描く。ホバーカーソルで、その位置の
 * 各系列の値とバケット時刻を読み取れる。自己完結かつ CSP が厳しい `serve --web` バンドルに
 * グラフライブラリを取り込まないよう、意図的に小さく保っている。
 * 【補足】実際には zeroBased=false で y 軸の最小値をデータに合わせることもできる。
 * また長さの違う系列も受け付け、x 軸は最長の系列に合わせる（短い系列はその分だけ描かれる）。
 */
export function SvgLineChart({
  series,
  timestamps,
  format = (v) => String(Math.round(v)),
  formatTime = defaultFormatTime,
  zeroBased = true,
  ariaLabel,
  peakLabel = 'peak',
}: SvgLineChartProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  // Flip the tooltip below the cursor near a scroll container's top edge.
  // スクロールコンテナの上端付近では、ツールチップをカーソルの下側に反転表示する。
  const [tooltipBelow, setTooltipBelow] = useState(false);
  // Nearest scroll container, resolved once on first hover (undefined = not yet
  // looked up; null = none found).
  // 最も近いスクロールコンテナ。最初のホバー時に一度だけ求める
  // （undefined = まだ探していない、null = 見つからなかった）。
  // 【補足】undefined と null を「未調査」と「該当なし」で使い分ける三状態の ref。
  const scrollParentRef = useRef<Element | null | undefined>(undefined);

  // 【補足】描画用データの計算（series / zeroBased が変わったときだけ再計算する useMemo）。
  //   1. len: 最長系列の長さ（x 軸の点数）。
  //   2. max / lo: 全系列の有限値の最大・最小（zeroBased なら下限は 0 固定）。
  //   3. xFn / yFn: データ添字・値を viewBox 座標へ変換。SVG は y が下向きなので上下を反転する。
  //   4. 各系列の SVG path 文字列 d（"M x,y L x,y ..."）と、最新点に打つ丸（dot）を作る。
  const { paths, maxV, maxLen, min, span } = useMemo(() => {
    const len = series.reduce((m, s) => Math.max(m, s.values.length), 0);
    let max = 0;
    let lo = zeroBased ? 0 : Number.POSITIVE_INFINITY;
    for (const s of series) {
      for (const v of s.values) {
        if (!Number.isFinite(v)) continue;
        if (v > max) max = v;
        if (v < lo) lo = v;
      }
    }
    if (!Number.isFinite(lo)) lo = 0;
    // Flat/all-zero series: a unit span avoids /0 and pins the line to the
    // baseline instead of NaN.
    // 平坦（すべて 0 など）な系列: 幅を 1 にしてゼロ除算を避け、線を NaN ではなく基線に固定する。
    const range = max - lo || 1;
    const xFn = (i: number): number =>
      len <= 1 ? PAD + INNER_W / 2 : PAD + (i / (len - 1)) * INNER_W;
    const yFn = (v: number): number =>
      PAD + INNER_H - ((finiteOr(v, lo) - lo) / range) * INNER_H;
    const built = series.map((s) => {
      const d = s.values
        .map(
          (v, i) =>
            `${i === 0 ? 'M' : 'L'}${xFn(i).toFixed(1)},${yFn(v).toFixed(1)}`,
        )
        .join(' ');
      const lastIdx = s.values.length - 1;
      const dot =
        lastIdx >= 0
          ? { cx: xFn(lastIdx), cy: yFn(s.values[lastIdx]), color: s.color }
          : undefined;
      return { key: s.label, d, color: s.color, dot };
    });
    return { paths: built, maxV: max, maxLen: len, min: lo, span: range };
  }, [series, zeroBased]);

  const hasData = maxLen > 0;

  // Recomputed on hover only; cheap and keeps the memo above dependency-light.
  // ホバー時のみ使うため毎回再生成する。軽い処理であり、上の useMemo の依存配列を少なく保てる。
  const xAt = (i: number): number =>
    maxLen <= 1 ? PAD + INNER_W / 2 : PAD + (i / (maxLen - 1)) * INNER_W;
  const yAt = (v: number): number =>
    PAD + INNER_H - ((finiteOr(v, min) - min) / span) * INNER_H;

  // 【補足】ポインタ移動時: SVG 上の x 位置の割合（0〜1）から最も近いデータ添字を求めて
  // hoverIdx に設定する。範囲外にならないよう 0〜maxLen-1 に丸める。
  const handleMove = (e: PointerEvent<SVGSVGElement>): void => {
    const svg = svgRef.current;
    if (!svg || maxLen === 0) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width === 0) return;
    const rel = (e.clientX - rect.left) / rect.width;
    const idx = Math.max(
      0,
      Math.min(maxLen - 1, Math.round(rel * (maxLen - 1))),
    );
    setHoverIdx(idx);
    // Flip the tooltip below the cursor when the plot is too close to the top
    // of its scroll container for the default upward tooltip to clear the clip
    // boundary — otherwise the topmost chart's readout truncates inside
    // DialogShell's overflow-y:auto body.
    // グラフがスクロールコンテナの上端に近すぎて、既定の上向きツールチップが切り取り境界を
    // 越えられない場合は、カーソルの下側へ反転する。そうしないと一番上のグラフの読み取り表示が
    // DialogShell の overflow-y:auto な本文の内側で切れてしまう。
    if (scrollParentRef.current === undefined) {
      scrollParentRef.current = findScrollParent(svg);
    }
    const scroller = scrollParentRef.current;
    const clipTop = scroller ? scroller.getBoundingClientRect().top : 0;
    setTooltipBelow(rect.top - clipTop < TOOLTIP_CLEARANCE_PX);
  };
  const handleLeave = (): void => setHoverIdx(null);

  const active =
    hoverIdx != null && hoverIdx >= 0 && hoverIdx < maxLen ? hoverIdx : null;
  const cursorX = active != null ? xAt(active) : 0;
  // Position the tooltip horizontally as a percentage of the plot so it tracks
  // the cursor across the responsive-width SVG.
  // ツールチップの横位置をグラフ幅に対する割合（%）で指定し、幅が可変の SVG 上でもカーソルに追従させる。
  const tooltipLeftPct =
    active != null && maxLen > 1 ? (active / (maxLen - 1)) * 100 : 50;

  // 【補足】下の JSX 内コメント（ホバーカーソル）の訳: ホバーカーソルは、縦の時刻線と、
  // ホバー中のバケットにおける各系列上の点で構成する。最新点の丸より前に描画するので、
  // 静止時（ホバーなし）はそちらが上に来る。
  // 描画構成: 基線（x 軸）→ 各系列の線 → ホバー中なら縦線と点 / そうでなければ最新点の丸、
  // その外側にツールチップ（role="tooltip"）と凡例（最新値・ピーク値）を置く。
  return (
    <div className={styles.chart}>
      <div className={styles.plot}>
        <svg
          ref={svgRef}
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={ariaLabel}
          className={styles.svg}
          onPointerMove={handleMove}
          onPointerLeave={handleLeave}
        >
          <line
            x1={PAD}
            y1={VIEW_H - PAD}
            x2={VIEW_W - PAD}
            y2={VIEW_H - PAD}
            className={styles.axis}
            vectorEffect="non-scaling-stroke"
          />
          {paths.map((p) => (
            <path
              key={p.key}
              d={p.d}
              fill="none"
              stroke={p.color}
              strokeWidth={1.5}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {/* Hover cursor: a vertical time line plus a dot on each series at the
              hovered bucket. Rendered before the last-point dots so those stay
              on top at rest. */}
          {active != null && (
            <>
              <line
                x1={cursorX}
                y1={PAD}
                x2={cursorX}
                y2={VIEW_H - PAD}
                className={styles.cursor}
                vectorEffect="non-scaling-stroke"
              />
              {series.map((s) =>
                active < s.values.length ? (
                  <circle
                    key={`${s.label}-hover`}
                    cx={cursorX}
                    cy={yAt(s.values[active])}
                    r={2.5}
                    fill={s.color}
                    vectorEffect="non-scaling-stroke"
                  />
                ) : null,
              )}
            </>
          )}
          {active == null &&
            paths.map((p) =>
              p.dot ? (
                <circle
                  key={`${p.key}-dot`}
                  cx={p.dot.cx}
                  cy={p.dot.cy}
                  r={2}
                  fill={p.dot.color}
                  vectorEffect="non-scaling-stroke"
                />
              ) : null,
            )}
        </svg>
        {active != null && (
          <div
            className={`${styles.tooltip} ${
              tooltipBelow ? styles.tooltipBelow : ''
            }`}
            style={{ left: `${tooltipLeftPct}%` }}
            role="tooltip"
          >
            {timestamps && timestamps[active] != null && (
              <div className={styles.tooltipTime}>
                {formatTime(timestamps[active])}
              </div>
            )}
            {series.map((s) =>
              active < s.values.length ? (
                <div key={s.label} className={styles.tooltipRow}>
                  <svg
                    className={styles.swatch}
                    viewBox="0 0 8 8"
                    aria-hidden="true"
                  >
                    <rect width="8" height="8" rx="1.5" fill={s.color} />
                  </svg>
                  <span className={styles.tooltipLabel}>{s.label}</span>
                  <span className={styles.tooltipValue}>
                    {format(s.values[active])}
                  </span>
                </div>
              ) : null,
            )}
          </div>
        )}
      </div>
      <div className={styles.legend}>
        {series.map((s) => {
          const last = s.values.length
            ? s.values[s.values.length - 1]
            : undefined;
          return (
            <span key={s.label} className={styles.legendItem}>
              <svg
                className={styles.swatch}
                viewBox="0 0 8 8"
                aria-hidden="true"
              >
                <rect width="8" height="8" rx="1.5" fill={s.color} />
              </svg>
              <span className={styles.legendLabel}>{s.label}</span>
              {last !== undefined && (
                <span className={styles.legendValue}>{format(last)}</span>
              )}
            </span>
          );
        })}
        {hasData && (
          <span className={styles.peak}>{`${peakLabel} ${format(maxV)}`}</span>
        )}
      </div>
    </div>
  );
}

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { DaemonSessionStatsModelMetrics } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatDuration } from '../messages/StatsMessage';
import { isLegacySpeed, tokensPerSecond } from './tokenUsageTotals';
import styles from './TokenUsageTrend.module.css';

// 【補足】このファイルの役割: トークン使用量パネル（./TokenUsagePanel.tsx）内のグラフ部品。
// - TokenUsageTrend: モデルごとの「出力速度（tok/s）」または「最初のトークンまでの時間（TTFT）」の推移を
//   SVG の折れ線（移動中央値）と点で描き、下部の帯に失敗リクエストを × で示す。ポインタ位置に最も近い点の
//   ツールチップを表示する。
// - SpeedSpread: モデルカード内の出力速度の分布（全サンプルの点 + p10〜p90 の範囲 + 中央値）。
// グラフライブラリは使わず、座標計算を自前で行って SVG を直接描画している。

// 【補足】./tokenUsageTotals.ts の関数をこのモジュールからも再エクスポートする。現時点でこのモジュール経由で
// import している箇所は見当たらない（以前の公開 API との互換維持のためと【推測】）。
export { isLegacySpeed, tokensPerSecond };

// 【補足】デーモンの統計型から、配列要素の型を取り出す型エイリアス。
// `NonNullable<X>[number]` は「undefined を除いた配列型 X の要素型」を意味する。

type TimingSample = NonNullable<
  DaemonSessionStatsModelMetrics['timingSamples']
>[number];
type FailureSample = NonNullable<
  DaemonSessionStatsModelMetrics['failures']
>['recent'][number];

export interface TrendSeries {
  key: string;
  label: string;
  /** Color slot shared with the model card. （モデルカードと共通の色枠） */
  color: string;
  samples: TimingSample[];
  /** Samples from a daemon without full-request speed; see `isLegacySpeed`. （リクエスト全体の速度を持たない旧デーモンからのサンプルか。`isLegacySpeed` を参照） */
  legacySpeed?: boolean;
  failures: FailureSample[];
}

export type TrendMetric = 'speed' | 'ttft';

// 【補足】描画定数: グラフ高さ（px）、失敗表示帯の高さ、上下左右の余白、ポインタの当たり判定半径、
// 折れ線を平滑化する移動中央値の窓幅（前後 2 点 + 自身 = 5 点）。
const CHART_HEIGHT = 168;
const FAILURE_STRIP = 18;
const PAD = { left: 48, right: 8, top: 16, bottom: 22 } as const;
const HIT_RADIUS = 28;
const MEDIAN_WINDOW = 5;

/** Shortest generation window that measures a legacy output rate. （旧形式の出力速度を測れる最短の生成時間。これ未満は速度を算出しない） */
const LEGACY_MIN_RATE_WINDOW_MS = 100;

/**
 * The time a sample's speed divides by: from sending the request to its last
 * visible output, or the generation window alone from an older daemon.
 *
 * 日本語
 * サンプルの速度を求めるときに割る時間。リクエスト送信から最後の可視出力までの時間、
 * 旧デーモンからのサンプルなら生成時間（generation window）のみ。
 */
function sampleDurationMs(sample: TimingSample, legacy: boolean): number {
  return legacy ? sample.generationMs : sample.ttftMs + sample.generationMs;
}

/**
 * Output tokens per second over the time from sending the request to its last
 * visible output, TTFT included. From an older daemon, over the generation
 * window when it is long enough to measure a rate.
 *
 * 日本語
 * リクエスト送信から最後の可視出力までの時間（TTFT を含む）あたりの出力トークン数（毎秒）。
 * 旧デーモンからのサンプルでは、速度を測れるだけ十分長い場合に限り生成時間あたりで求める。
 */
export function sampleSpeed(
  sample: TimingSample,
  legacy = false,
): number | undefined {
  if (legacy && sample.generationMs < LEGACY_MIN_RATE_WINDOW_MS) {
    return undefined;
  }
  return tokensPerSecond(sample.outputTokens, sampleDurationMs(sample, legacy));
}

// 【補足】選択中の指標の値を返す。'speed' は tok/s（算出不可なら undefined）、'ttft' は秒。
function metricValue(
  sample: TimingSample,
  metric: TrendMetric,
  legacy: boolean | undefined,
): number | undefined {
  return metric === 'speed'
    ? sampleSpeed(sample, legacy)
    : sample.ttftMs / 1000;
}

/** Linear-interpolated quantile of an unsorted list; undefined when empty. （未ソートの配列の分位数を線形補間で求める。空なら undefined） */
// 【補足】例: [1, 2, 3, 4] の中央値（q=0.5）は index=1.5 なので 2 と 3 の間を補間して 2.5。
export function quantile(values: number[], q: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * q;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (index - low);
}

/** Smallest 1/2/5 × 10^n step whose 4 ticks cover `max`. （4 目盛りで `max` を覆える最小の 1/2/5 × 10^n の刻み幅） */
// 【補足】戻り値は刻み幅 × 4（Y 軸の上限）。例: max=37 → raw=9.25, power=1 → 刻み 10 → 上限 40。
// 【注意: 実装との差異】コメントは 1/2/5 だが、実装の候補は [1, 2, 2.5, 5, 10] で 2.5 も含む。
function niceMax(max: number): number {
  if (!(max > 0)) return 1;
  const raw = max / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find((m) => m * power >= raw)! * power;
  return step * 4;
}

// 【補足】横軸の時刻ラベル（24 時間表記の時:分）。formatAxisValue は縦軸ラベル（速度は整数、TTFT は秒）。
function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatAxisValue(value: number, metric: TrendMetric): string {
  if (metric === 'speed') return String(Math.round(value));
  return `${Number.isInteger(value) ? value : value.toFixed(1)}s`;
}

// 【補足】描画済みの 1 点。sample（通常の計測点）か failure（失敗）のどちらかを持つ。x, y は SVG 座標。
interface PlotPoint {
  series: TrendSeries;
  x: number;
  y: number;
  sample?: TimingSample;
  failure?: FailureSample;
}

// 【補足】要素の幅を測るカスタムフック。ResizeObserver（要素サイズ変化の監視 API）で幅の変化に追従し、
// SVG をコンテナ幅に合わせる。`as const` でタプル型 [ref, width] として返す。
function useWidth(fallback: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

// 【補足】推移グラフ本体。状態: metric（表示指標）、hidden（凡例で非表示にした系列のキー集合）、
// active（ツールチップ表示中の点）。
export function TokenUsageTrend({ series }: { series: TrendSeries[] }) {
  const { t } = useI18n();
  const [metric, setMetric] = useState<TrendMetric>('speed');
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [active, setActive] = useState<PlotPoint | null>(null);
  const [wrapRef, width] = useWidth(320);

  const visible = series.filter((s) => !hidden.has(s.key));
  const hasFailures = series.some((s) => s.failures.length > 0);
  const height = CHART_HEIGHT + (hasFailures ? FAILURE_STRIP : 0);
  const plotBottom = CHART_HEIGHT - PAD.bottom;

  // 【補足】座標変換の計算。横軸は全系列（非表示含む）のサンプル・失敗の時刻範囲。時刻が 1 点だけなら
  // 前後 30 秒ずつ広げる。縦軸は表示中の系列の値の最大を niceMax で切りの良い値に丸める。
  // x(), y() は値 → SVG 座標の変換関数（SVG の y は下向きなので 1 - value/yMax で反転）。
  const geometry = useMemo(() => {
    const times = series.flatMap((s) => [
      ...s.samples.map((p) => p.at),
      ...s.failures.map((f) => f.at),
    ]);
    let tMin = Math.min(...times);
    let tMax = Math.max(...times);
    if (!(tMax > tMin)) {
      tMin -= 30_000;
      tMax += 30_000;
    }
    const values = visible.flatMap((s) =>
      s.samples
        .map((p) => metricValue(p, metric, s.legacySpeed))
        .filter((v): v is number => v !== undefined),
    );
    const yMax = niceMax(Math.max(0, ...values));
    const x = (at: number) =>
      PAD.left + ((at - tMin) / (tMax - tMin)) * (width - PAD.left - PAD.right);
    const y = (value: number) =>
      PAD.top + (1 - value / yMax) * (plotBottom - PAD.top);
    return { tMin, tMax, yMax, x, y };
  }, [series, visible, metric, width, plotBottom]);

  // 【補足】描画データの生成。系列ごとに値のあるサンプルを時刻順に並べ、各点の前後 2 点を含む
  // 移動中央値で折れ線の SVG パス（"M x,y L x,y ..."）を作る（外れ値で線が暴れないようにするため）。
  // 点そのものは実測値の位置に置き、失敗はグラフ下の帯の高さに置く。
  const plotted = useMemo(() => {
    const points: PlotPoint[] = [];
    const lines: Array<{ series: TrendSeries; d: string }> = [];
    for (const s of visible) {
      const valued = s.samples
        .map((sample) => ({
          sample,
          value: metricValue(sample, metric, s.legacySpeed),
        }))
        .filter(
          (p): p is { sample: TimingSample; value: number } =>
            p.value !== undefined,
        )
        .sort((a, b) => a.sample.at - b.sample.at);
      const half = Math.floor(MEDIAN_WINDOW / 2);
      const path = valued.map((p, index) => {
        const window = valued
          .slice(Math.max(0, index - half), index + half + 1)
          .map((w) => w.value);
        const median = quantile(window, 0.5)!;
        const command = index === 0 ? 'M' : 'L';
        return `${command}${geometry.x(p.sample.at).toFixed(1)},${geometry.y(median).toFixed(1)}`;
      });
      if (path.length > 1) lines.push({ series: s, d: path.join('') });
      for (const p of valued) {
        points.push({
          series: s,
          sample: p.sample,
          x: geometry.x(p.sample.at),
          y: geometry.y(p.value),
        });
      }
      for (const failure of s.failures) {
        points.push({
          series: s,
          failure,
          x: geometry.x(failure.at),
          y: CHART_HEIGHT + FAILURE_STRIP / 2 - 4,
        });
      }
    }
    return { points, lines };
  }, [visible, metric, geometry]);

  // 【補足】ポインタ位置から最も近い点（当たり判定半径内）を探してアクティブにする。
  // 縦方向の距離は 0.6 倍に縮めて評価し、横方向（時刻）の近さを優先する。
  const onPointerMove = useCallback(
    (event: ReactPointerEvent<SVGSVGElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      let best: PlotPoint | null = null;
      let bestDistance = HIT_RADIUS;
      for (const point of plotted.points) {
        const distance = Math.hypot(point.x - px, (point.y - py) * 0.6);
        if (distance < bestDistance) {
          best = point;
          bestDistance = distance;
        }
      }
      setActive(best);
    },
    [plotted.points],
  );

  // 【補足】指標や表示系列が変わったら、古い座標の点を指すツールチップを消す。
  useEffect(() => setActive(null), [metric, hidden]);

  const toggleSeries = (key: string) =>
    setHidden((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      // Hiding every series would leave an empty chart; show all instead.
      // 日本語: すべての系列を隠すとグラフが空になるので、その場合は代わりに全系列を表示する。
      return next.size === series.length ? new Set() : next;
    });

  // 【補足】縦軸 5 目盛り、横軸 3 目盛り（開始・中央・終了）。summary は SVG の aria-label 用に、
  // 各モデルの中央値を文章化したもの（スクリーンリーダー向け）。
  const ticks = [0, 1, 2, 3, 4].map((i) => (geometry.yMax * i) / 4);
  const timeTicks = [0, 1, 2].map(
    (i) => geometry.tMin + ((geometry.tMax - geometry.tMin) * i) / 2,
  );
  const metricLabel =
    metric === 'speed'
      ? t('tokenUsage.outputSpeed')
      : t('tokenUsage.firstToken');
  const summary = t('tokenUsage.trendSummary', {
    metric: metricLabel,
    models: visible
      .map((s) => {
        const median = quantile(
          s.samples
            .map((p) => metricValue(p, metric, s.legacySpeed))
            .filter((v): v is number => v !== undefined),
          0.5,
        );
        return median === undefined
          ? s.label
          : `${s.label} ${formatAxisValue(median, metric)}`;
      })
      .join(', '),
  });

  return (
    <div className={styles.trend} data-testid="token-usage-trend">
      <div className={styles.header}>
        <h3 className={styles.title}>{t('tokenUsage.trendTitle')}</h3>
        <div className={styles.metricToggle} role="group">
          {(['speed', 'ttft'] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={metric === value}
              onClick={() => setMetric(value)}
            >
              {value === 'speed'
                ? t('tokenUsage.outputSpeed')
                : t('tokenUsage.firstToken')}
            </button>
          ))}
        </div>
      </div>
      <div className={styles.chart} ref={wrapRef}>
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={summary}
          onPointerMove={onPointerMove}
          onPointerDown={onPointerMove}
          onPointerLeave={(event) => {
            // A touch ends with pointerleave; keep the tapped point until the
            // next tap lands elsewhere.
            // 日本語: タッチ操作は pointerleave で終わるので、次のタップが別の場所に来るまでタップした点を表示したままにする。
            if (event.pointerType !== 'touch') setActive(null);
          }}
        >
          <text className={styles.axisUnit} x={PAD.left} y={8}>
            {metric === 'speed' ? 'tok/s' : t('tokenUsage.trendSeconds')}
          </text>
          {ticks.map((value) => (
            <g key={value}>
              <line
                className={styles.grid}
                x1={PAD.left}
                x2={width - PAD.right}
                y1={geometry.y(value)}
                y2={geometry.y(value)}
              />
              <text
                className={styles.axisLabel}
                x={PAD.left - 6}
                y={geometry.y(value) + 3}
                textAnchor="end"
              >
                {formatAxisValue(value, metric)}
              </text>
            </g>
          ))}
          {timeTicks.map((at, index) => (
            <text
              key={index}
              className={styles.axisLabel}
              x={geometry.x(at)}
              y={plotBottom + 14}
              textAnchor={
                index === 0 ? 'start' : index === 2 ? 'end' : 'middle'
              }
            >
              {formatClock(at)}
            </text>
          ))}
          {plotted.lines.map(({ series: s, d }) => (
            <path
              key={s.key}
              className={styles.line}
              data-share-color={s.color}
              d={d}
            />
          ))}
          {plotted.points.map((point, index) =>
            point.sample ? (
              <circle
                key={index}
                className={styles.dot}
                data-share-color={point.series.color}
                cx={point.x}
                cy={point.y}
                r={2.5}
              />
            ) : null,
          )}
          {hasFailures && (
            <text
              className={styles.axisLabel}
              x={PAD.left - 6}
              y={CHART_HEIGHT + FAILURE_STRIP / 2}
              textAnchor="end"
            >
              {t('tokenUsage.trendFailed')}
            </text>
          )}
          {plotted.points.map((point, index) =>
            point.failure ? (
              <path
                key={`f${index}`}
                className={styles.failure}
                d={`M${point.x - 3.5},${point.y - 3.5}l7,7m0,-7l-7,7`}
              />
            ) : null,
          )}
          {active && (
            <g aria-hidden="true">
              {active.sample && (
                <line
                  className={styles.crosshair}
                  x1={active.x}
                  x2={active.x}
                  y1={PAD.top}
                  y2={plotBottom}
                />
              )}
              <circle
                className={styles.highlight}
                data-share-color={active.series.color}
                data-failure={active.failure ? true : undefined}
                cx={active.x}
                cy={active.y}
                r={5.5}
              />
            </g>
          )}
        </svg>
        {active && <TrendTooltip point={active} chartWidth={width} />}
      </div>
      {series.length > 1 && (
        <ul className={styles.legend}>
          {series.map((s) => (
            <li key={s.key} data-share-color={s.color}>
              <button
                type="button"
                aria-pressed={!hidden.has(s.key)}
                onClick={() => toggleSeries(s.key)}
              >
                <span className={styles.swatch} aria-hidden="true" />
                <span className={styles.legendName} title={s.key}>
                  {s.label}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className={styles.note}>{t('tokenUsage.trendNote')}</p>
    </div>
  );
}

// 【補足】アクティブな点のツールチップ。描画後に自身のサイズを測り、点の上に中央寄せしつつ
// グラフの左右端からはみ出さない位置に置く。失敗点なら失敗種別、計測点なら速度・TTFT・出力トークン数を表示する。
function TrendTooltip({
  point,
  chartWidth,
}: {
  point: PlotPoint;
  chartWidth: number;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (element) {
      setSize({ width: element.offsetWidth, height: element.offsetHeight });
    }
  }, [point]);
  const { sample, failure, series } = point;
  const at = sample?.at ?? failure!.at;
  const source = sample?.source ?? failure?.source;
  const legacy = series.legacySpeed ?? false;
  const speed = sample ? sampleSpeed(sample, legacy) : undefined;
  const left = Math.min(
    Math.max(0, point.x - size.width / 2),
    Math.max(0, chartWidth - size.width),
  );
  const top = Math.max(0, point.y - size.height - 10);
  return (
    <div
      ref={ref}
      className={styles.tooltip}
      role="tooltip"
      style={{ left, top }}
      data-share-color={series.color}
    >
      <div className={styles.tooltipHead}>
        <span className={styles.swatch} aria-hidden="true" />
        <strong>{series.label}</strong>
        <span>
          {formatClock(at)}
          {source ? ` · ${source}` : ''}
        </span>
      </div>
      {failure ? (
        <div>{t('tokenUsage.trendFailure', { kind: failure.kind })}</div>
      ) : (
        <>
          <div>
            {speed !== undefined
              ? t('tokenUsage.trendSpeed', {
                  rate: speed.toFixed(1),
                  ttft: formatDuration(sample!.ttftMs),
                })
              : t('tokenUsage.trendTtftOnly', {
                  ttft: formatDuration(sample!.ttftMs),
                })}
          </div>
          <div>
            {t('tokenUsage.trendOutput', {
              count: sample!.outputTokens.toLocaleString('en-US'),
              duration: formatDuration(sampleDurationMs(sample!, legacy)),
            })}
          </div>
        </>
      )}
    </div>
  );
}

/** Per-model output-speed spread: every sample as a dot on a shared scale. （モデルごとの出力速度の分布。全サンプルを共通の目盛り上の点として描く） */
// 【補足】サンプルが 2 件未満または目盛り上限が 0 なら表示しない。p10〜p90 の範囲を帯で、中央値（p50）を
// 縦線で示す。scaleMax は TokenUsagePanel が全モデル共通で計算した最大速度。
export function SpeedSpread({
  samples,
  legacy,
  scaleMax,
}: {
  samples: TimingSample[];
  legacy: boolean;
  scaleMax: number;
}) {
  const { t } = useI18n();
  const speeds = samples
    .map((sample) => sampleSpeed(sample, legacy))
    .filter((v): v is number => v !== undefined);
  if (speeds.length < 2 || !(scaleMax > 0)) return null;
  const p10 = quantile(speeds, 0.1)!;
  const p50 = quantile(speeds, 0.5)!;
  const p90 = quantile(speeds, 0.9)!;
  const pct = (value: number) => `${Math.min(100, (value / scaleMax) * 100)}%`;
  const text = t('tokenUsage.speedSpread', {
    p50: p50.toFixed(0),
    p10: p10.toFixed(0),
    p90: p90.toFixed(0),
  });
  return (
    <div className={styles.spread} data-testid="token-usage-speed-spread">
      <div className={styles.spreadTrack} aria-hidden="true">
        <div
          className={styles.spreadRange}
          style={{ left: pct(p10), width: `calc(${pct(p90)} - ${pct(p10)})` }}
        />
        {speeds.map((speed, index) => (
          <span
            key={index}
            className={styles.spreadDot}
            style={{ left: pct(speed) }}
          />
        ))}
        <span className={styles.spreadMedian} style={{ left: pct(p50) }} />
      </div>
      <span className={styles.spreadText} title={text}>
        {text}
      </span>
    </div>
  );
}

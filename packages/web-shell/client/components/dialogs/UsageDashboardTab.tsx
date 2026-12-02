/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import {
  useUsageDashboard,
  type DaemonUsageRange,
  type DaemonUsageModelShare,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatMegaTokens } from '../../utils/formatTokenCount';
import { TokenHeatmap } from './TokenHeatmap';
import { SvgLineChart } from './SvgLineChart';
import styles from './UsageDashboardTab.module.css';

// 【補足】このファイルの役割: デーモン状態ダイアログ（DaemonStatusDialog.tsx）の「統計 / Usage」タブ。
// ローカルのトークン使用量を集計したダッシュボードを表示する。データは useUsageDashboard
// （実体は daemon/workspace/hooks/useDaemonUsageDashboard.ts）が SDK の DaemonClient.usageDashboard()
// 経由でデーモンの `GET /usage/dashboard`（packages/cli/src/serve/routes/usage-stats.ts →
// packages/core/src/services/usage-dashboard-service.ts で集計）から取得する。
// 表示内容: 期間切り替え（今日/7日/30日）、合計トークン、セッション数などの統計、入力/出力/キャッシュ内訳、
// 約 12 か月分のヒートマップ（TokenHeatmap.tsx）、モデル別シェア、スキル呼び出し回数、
// 日別トークン推移（SvgLineChart.tsx）と日別セッション数（MiniBars）。

// The heatmap window as one semantic constant: the sub-label uses the month
// count directly, and the day count (for the day-bucketed API) is derived from
// it, so the label and the requested window can never drift.
//
// 日本語
// ヒートマップの表示期間を 1 つの意味のある定数として持つ。副見出しは月数をそのまま使い、
// 日単位で集計する API に渡す日数はそこから導出するので、表示ラベルと実際に要求する期間が
// 食い違うことがない。
const HEATMAP_MONTHS = 12;
// 30.44 = average days per month, so 12 months ≈ 365 days.
// 30.44 は 1 か月の平均日数なので、12 か月 ≈ 365 日になる。
const HEATMAP_DAYS = Math.round(HEATMAP_MONTHS * 30.44);

// The summary-period toggle (mockup: Today / 7D / 30D). `week`/`month` map to
// core's trailing 7/30-day windows.
// 集計期間の切り替えボタン（モックアップ: 今日 / 7D / 30D）。`week`/`month` は core 側の
// 「直近 7 日 / 30 日」の期間に対応する。
// 【補足】`Record<DaemonUsageRange, string>` は「キーが期間の各値、値が i18n キー」の対応表型。
// ユニオン型の全メンバーをキーに持つ必要があるので、期間が増えると書き漏れがコンパイルエラーになる
// （Java の EnumMap を網羅的に初期化するイメージ）。PERIOD は切り替えボタン、HERO は大見出しの文言。
const RANGES: readonly DaemonUsageRange[] = ['today', 'week', 'month'];
const PERIOD_LABEL_KEY: Record<DaemonUsageRange, string> = {
  today: 'daemon.usage.today',
  week: 'daemon.usage.period7d',
  month: 'daemon.usage.period30d',
};
const HERO_LABEL_KEY: Record<DaemonUsageRange, string> = {
  today: 'daemon.usage.today',
  week: 'daemon.usage.rangeWeek',
  month: 'daemon.usage.rangeMonth',
};
// Short window word prefixed to the model/skill/chart section titles (mockup:
// "7 DAYS MODEL SHARE"). Uppercased by CSS.
// モデル/スキル/グラフの各セクション見出しの前に付ける短い期間語（モックアップ: 「7 DAYS MODEL SHARE」）。
// 大文字化は CSS で行う。
const RANGE_WORD_KEY: Record<DaemonUsageRange, string> = {
  today: 'daemon.usage.rangeWordToday',
  week: 'daemon.usage.rangeWordWeek',
  month: 'daemon.usage.rangeWordMonth',
};
// Fixed categorical palette for the model rows (rank badge + bar + share%).
// モデル行（順位バッジ + 棒 + シェア%）に使う固定のカテゴリ配色。9 位以降は先頭から繰り返す。
const RANK_COLORS = [
  '#3b82f6',
  '#14b8a6',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#22c55e',
  '#06b6d4',
  '#ec4899',
];

// 【補足】日付キー `YYYY-MM-DD` をローカル時刻の 0 時として扱う変換関数群。
// `new Date('YYYY-MM-DD')` だけだと UTC 扱いになり日付がずれ得るため、`T00:00:00` を付けて
// ローカル時刻として解釈させている。shortDay / shortDayMs は「12月2日」のような短い表示用。
function dayMs(dateKey: string): number {
  return new Date(`${dateKey}T00:00:00`).getTime();
}

function shortDay(dateKey: string, locale: string): string {
  return new Date(`${dateKey}T00:00:00`).toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
  });
}

function shortDayMs(ms: number, locale: string): string {
  return new Date(ms).toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
  });
}

// 【補足】以下は画面の部品となる小さな関数コンポーネント。
// Stat: 数値 + ラベルの統計タイル（セッション数・リクエスト数など）。
function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className={styles.stat}>
      <div className={styles.statValue}>{value.toLocaleString()}</div>
      <div className={styles.statLabel}>{label}</div>
    </div>
  );
}

// 【補足】Metric: トークン内訳カード。accent で色付きの目印（入力/出力/キャッシュ）を切り替える。
function Metric({
  accent,
  value,
  label,
  hint,
}: {
  accent: 'input' | 'output' | 'cache';
  value: string;
  label: string;
  hint: string;
}) {
  return (
    <div className={styles.metric}>
      <div className={styles.metricHead}>
        <span className={`${styles.tick} ${styles[`tick_${accent}`]}`} />
        <span className={styles.metricLabel}>{label}</span>
      </div>
      <div className={styles.metricValue}>{value}</div>
      <div className={styles.metricHint}>{hint}</div>
    </div>
  );
}

// 【補足】ModelRow: モデル 1 件分の行（順位・モデル名・トークン数・キャッシュ率・シェア%・棒グラフ）。
// share / cacheReadRate は 0〜1 の比率で届くので、% に変換して 0〜100 に丸め込む（異常値対策）。
function ModelRow({
  rank,
  model,
  color,
}: {
  rank: number;
  model: DaemonUsageModelShare;
  color: string;
}) {
  const { t } = useI18n();
  const sharePct = Math.max(0, Math.min(100, model.share * 100));
  const cachePct = Math.max(0, Math.min(100, model.cacheReadRate * 100));
  // 【補足】下の JSX 内コメントの訳: 棒の幅 = トークンのシェア。左から重ねる薄緑のオーバーレイは、
  // このモデル自身のトークンのうちキャッシュ読み取り（cache read）された割合を示す。
  return (
    <div className={styles.modelRow}>
      <div className={styles.modelHead}>
        <span className={styles.modelRank} style={{ color }}>
          {String(rank).padStart(2, '0')}
        </span>
        <div className={styles.modelMeta}>
          <div className={styles.modelName}>{model.model}</div>
          <div className={styles.modelSub}>
            {t('daemon.usage.modelMeta', {
              tokens: formatMegaTokens(model.totalTokens),
              cache: Math.round(cachePct),
            })}
          </div>
        </div>
        <span className={styles.modelShare} style={{ color }}>
          {Math.round(sharePct)}%
        </span>
      </div>
      {/* Bar width = token share; the light-green overlay from the left marks
          the cache-read fraction of this model's own tokens. */}
      <div className={styles.modelTrack}>
        <div
          className={styles.modelFill}
          style={{ width: `${sharePct}%`, background: color }}
        >
          <div
            className={styles.modelFillCache}
            style={{ width: `${cachePct}%` }}
          />
        </div>
      </div>
    </div>
  );
}

// 【補足】MiniBars: 日別セッション数の簡易棒グラフ。最大値を 100% の高さとして各棒を相対表示する
// （Math.max(1, ...) で全 0 のときのゼロ除算を防ぐ）。2 点以上あるときは最初と最後の日付を下に出す。
function MiniBars({
  points,
  format,
  locale,
}: {
  points: Array<{ label: string; value: number }>;
  format: (n: number) => string;
  locale: string;
}) {
  const max = Math.max(1, ...points.map((p) => p.value));
  return (
    <div className={styles.bars}>
      <div className={styles.barsBody}>
        {points.map((p, i) => (
          <div
            key={`${p.label}-${i}`}
            className={styles.barCol}
            title={`${shortDay(p.label, locale)} · ${format(p.value)}`}
          >
            <div
              className={styles.bar}
              style={{ height: `${(p.value / max) * 100}%` }}
            />
          </div>
        ))}
      </div>
      {points.length > 1 && (
        <div className={styles.barsCaption}>
          <span>{shortDay(points[0]!.label, locale)}</span>
          <span>{shortDay(points[points.length - 1]!.label, locale)}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Daemon Status "统计 / Usage" tab: a Today/7D/30D period toggle over the
 * selected range's totals + breakdown, a ~12-month token heatmap, and — below
 * it — per-model token share, skill-call counts, and daily token/session
 * charts for the range. Mounts only when the tab is active, so the aggregate
 * loads on demand; the daemon caches it per range.
 *
 * 日本語
 * デーモン状態ダイアログの「统计 / Usage」タブ。今日 / 7D / 30D の期間切り替えと、選択期間の
 * 合計値と内訳、約 12 か月のトークンヒートマップ、そしてその下に期間内のモデル別トークンシェア、
 * スキル呼び出し回数、日別トークン/セッションのグラフを表示する。タブが有効なときだけマウントされる
 * ため集計は必要時にだけ読み込まれ、デーモン側は期間ごとにそれをキャッシュする。
 */
export function UsageDashboardTab() {
  const { t, language } = useI18n();
  const [range, setRange] = useState<DaemonUsageRange>('today');
  const { dashboard, loading, error, reload } = useUsageDashboard({
    range,
    heatmapDays: HEATMAP_DAYS,
    autoLoad: true,
  });

  // 【補足】range（期間）を変えると useUsageDashboard が新しい期間で再取得する。
  // periodToggle は読み込み中・エラー時の画面と通常画面の両方で使い回す JSX 要素
  // （JSX は値なので変数に入れて複数箇所に埋め込める）。aria-pressed で選択中の状態を伝える。
  const periodToggle = (
    <div
      className={styles.segmented}
      role="group"
      aria-label={t('daemon.usage.rangeGroup')}
    >
      {RANGES.map((r) => (
        <button
          key={r}
          type="button"
          className={`${styles.segment} ${
            r === range ? styles.segmentActive : ''
          }`}
          aria-pressed={r === range}
          onClick={() => setRange(r)}
        >
          {t(PERIOD_LABEL_KEY[r])}
        </button>
      ))}
    </div>
  );

  // 【補足】データがまだ一度も無いときは、読み込み中 / エラー / 空のいずれかを表示する。
  // 一度取得した後の再取得中は古い dashboard を表示し続け、aria-busy で読み込み中を伝える。
  if (!dashboard) {
    return (
      <div className={styles.usage}>
        <div className={styles.toolbar}>{periodToggle}</div>
        {loading ? (
          <div className={styles.state}>{t('daemon.usage.loading')}</div>
        ) : error ? (
          <div className={styles.state}>
            {t('daemon.usage.failed')}: {error.message}
          </div>
        ) : (
          <div className={styles.state}>{t('daemon.usage.empty')}</div>
        )}
      </div>
    );
  }

  // 【補足】分割代入（destructuring）で必要なフィールドを取り出す。
  // changes は追加行数 + 削除行数の合計（変更行数の統計タイル）。
  // ヒートマップは期間合計が 0 でも過去データがあれば表示する。
  // 見出しの期間語は、ローカルの range ではなくサーバーが返した dashboard.range を使う。
  // 下の JSX 内コメントの訳: 数値が実際に対象としている期間（サーバーが返した値）をラベルにするので、
  // 期間切り替えの取得中でも合計値とラベルが食い違わない。
  // 日別グラフ類は 2 日分以上あるときだけ表示する（1 点では推移にならないため）。
  const { summary, models, skills, daily, heatmap, heatmapDays } = dashboard;
  const changes = summary.linesAdded + summary.linesRemoved;
  const hasHeatmap = summary.totalTokens > 0 || Object.keys(heatmap).length > 0;
  const rangeWord = t(RANGE_WORD_KEY[dashboard.range]);

  return (
    <div className={styles.usage} aria-busy={loading}>
      <div className={styles.toolbar}>{periodToggle}</div>

      <header className={styles.hero}>
        <div className={styles.heroMain}>
          {/* Label the window the numbers actually cover (server echo), so it
              stays consistent with the totals during an in-flight switch. */}
          <div className={styles.heroLabel}>
            {t(HERO_LABEL_KEY[dashboard.range])}
          </div>
          <div className={styles.heroNumber}>
            {formatMegaTokens(summary.totalTokens)}
          </div>
          <div className={styles.heroSub}>
            {t('daemon.usage.tokensConsumed')}
          </div>
        </div>
        <button
          type="button"
          className={styles.refresh}
          onClick={() => void reload()}
          disabled={loading}
        >
          {t('daemon.refresh')}
        </button>
      </header>

      <div className={styles.stats}>
        <Stat label={t('daemon.usage.sessions')} value={summary.sessions} />
        <Stat label={t('daemon.usage.requests')} value={summary.requests} />
        <Stat label={t('daemon.usage.tools')} value={summary.toolCalls} />
        <Stat label={t('daemon.usage.changes')} value={changes} />
      </div>

      <section className={styles.section}>
        <h4 className={styles.sectionTitle}>
          {t('daemon.usage.breakdownTitle')}
        </h4>
        <div className={styles.breakdown}>
          <Metric
            accent="input"
            value={formatMegaTokens(summary.inputTokens)}
            label={t('daemon.usage.inputTokens')}
            hint={t('daemon.usage.inputHint')}
          />
          <Metric
            accent="output"
            value={formatMegaTokens(summary.outputTokens)}
            label={t('daemon.usage.outputTokens')}
            hint={t('daemon.usage.outputHint')}
          />
          <Metric
            accent="cache"
            value={`${Math.round(summary.cacheReadRate * 100)}%`}
            label={t('daemon.usage.cacheRead')}
            hint={t('daemon.usage.cacheHint')}
          />
        </div>
      </section>

      <section className={styles.section}>
        <h4 className={styles.sectionTitle}>
          {t('daemon.usage.heatmapTitle')}
        </h4>
        <div className={styles.sectionSub}>
          {t('daemon.usage.heatmapSub', { months: HEATMAP_MONTHS })}
        </div>
        {hasHeatmap ? (
          <TokenHeatmap heatmap={heatmap} days={heatmapDays} />
        ) : (
          <div className={styles.state}>{t('daemon.usage.empty')}</div>
        )}
      </section>

      {models.length > 0 && (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>
            {rangeWord} {t('daemon.usage.modelShareTitle')}
          </h4>
          <div className={styles.sectionSub}>
            {t('daemon.usage.modelShareSub')}
          </div>
          <div className={styles.modelList}>
            {models.map((m, i) => (
              <ModelRow
                key={m.model}
                rank={i + 1}
                model={m}
                color={RANK_COLORS[i % RANK_COLORS.length]!}
              />
            ))}
          </div>
        </section>
      )}

      {skills.length > 0 && (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>
            {rangeWord} {t('daemon.usage.skillTitle')}
          </h4>
          <div className={styles.sectionSub}>{t('daemon.usage.skillSub')}</div>
          <table className={styles.skillTable}>
            <thead>
              <tr>
                <th>{t('daemon.usage.skillName')}</th>
                <th className={styles.right}>{t('daemon.usage.skillCount')}</th>
              </tr>
            </thead>
            <tbody>
              {skills.map((s) => (
                <tr key={s.name}>
                  <td>{s.name}</td>
                  <td className={styles.right}>{s.count.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {daily.length > 1 && (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>
            {rangeWord} {t('daemon.usage.dailyTokensTitle')}
          </h4>
          <div className={styles.sectionSub}>
            {t('daemon.usage.dailyTokensSub')}
          </div>
          <SvgLineChart
            series={[
              {
                label: t('daemon.usage.tokensConsumed'),
                values: daily.map((d) => d.tokens),
                color: 'var(--agent-blue-400)',
              },
            ]}
            timestamps={daily.map((d) => dayMs(d.date))}
            format={formatMegaTokens}
            formatTime={(ms) => shortDayMs(ms, language)}
            ariaLabel={t('daemon.usage.dailyTokensTitle')}
            peakLabel={t('daemon.charts.peak')}
          />
        </section>
      )}

      {daily.length > 1 && (
        <section className={styles.section}>
          <h4 className={styles.sectionTitle}>
            {rangeWord} {t('daemon.usage.dailySessionsTitle')}
          </h4>
          <div className={styles.sectionSub}>
            {t('daemon.usage.dailySessionsSub')}
          </div>
          <MiniBars
            points={daily.map((d) => ({ label: d.date, value: d.sessions }))}
            format={(n) => n.toLocaleString()}
            locale={language}
          />
        </section>
      )}
    </div>
  );
}

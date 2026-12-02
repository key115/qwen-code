import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  CircleAlertIcon,
  CircleCheckIcon,
  ChevronRightIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import type {
  DaemonSessionActions,
  DaemonSessionStatsModelMetrics,
  DaemonSessionStatsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { isTransientSessionReadError } from '../../utils/sessionErrors';
import { formatDuration } from '../messages/StatsMessage';
import {
  localizeAgentTypeName,
  localizeToolDisplayName,
} from '../messages/toolFormatting';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import styles from './TokenUsagePanel.module.css';
import {
  SpeedSpread,
  TokenUsageTrend,
  sampleSpeed,
  type TrendSeries,
} from './TokenUsageTrend';
import {
  formatCompact,
  inputTokens,
  outputSpeed,
  outputTokens,
  summarizeSessionUsage,
  totalTokens,
} from './tokenUsageTotals';

// 【補足】このファイルの役割: 右パネルの「トークン使用量（token usage）」タブ。デーモンのセッション統計
// （sessionActions.getStats()）を 2 秒ごとにポーリングし、セッション全体の入出力トークン・成功率・
// 出力速度、モデル別カード（推移グラフ・速度分布・失敗種別・シェア）、エージェント別（メイン/サブエージェント）、
// ツール別の利用状況を表示する。集計ロジックは ./tokenUsageTotals.ts、グラフは ./TokenUsageTrend.tsx。
// 主な呼び出し元: ./ArtifactPanel.tsx（activeTab.kind === 'token_usage'）。
// タブを開く処理は packages/web-shell/client/App.tsx の openTokenUsagePanel()。

// 【補足】ポーリング間隔（ミリ秒）。`2_000` の `_` は数値の桁区切り（Java と同じ書き方）。
const POLL_INTERVAL_MS = 2_000;
/** Distinct series colors; later models share a neutral color. （系列ごとに区別できる色の数。それ以降のモデルは中立色を共有する） */
const MODEL_COLOR_COUNT = 6;

interface TokenUsagePanelProps {
  sessionActions?: DaemonSessionActions;
  sessionId?: string;
}

interface ModelEntry {
  key: string;
  label: string;
  metrics: DaemonSessionStatsModelMetrics;
  /** Color slot by first use, so a model keeps its color as ranks change. （初回利用順で色枠を割り当てるので、順位が変わってもモデルの色は変わらない） */
  color: string;
}

// 【補足】モデル別統計（Record<モデル名, 指標>）を、リクエストが 1 件以上あるものだけの配列にし、
// 色を初回利用順で割り当ててから総トークン数の降順に並べ替える。
function flattenModels(
  models: Record<string, DaemonSessionStatsModelMetrics>,
): ModelEntry[] {
  // The daemon serializes models in first-request order.
  // 日本語: デーモンはモデルを最初にリクエストした順に並べてシリアライズする（なので index が初回利用順になる）。
  return Object.entries(models)
    .filter(([, m]) => m.api.totalRequests > 0)
    .map(([key, metrics], index) => ({
      key,
      label: key,
      metrics,
      color: index < MODEL_COLOR_COUNT ? String(index) : 'other',
    }))
    .sort(
      (a, b) => totalTokens(b.metrics.tokens) - totalTokens(a.metrics.tokens),
    );
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

interface RequestOutcome {
  requests: number;
  failed: number;
}

// 【補足】成功率（%）。リクエスト 0 件なら 100% とみなす。formatRate は 100% 未満を最大 99.9% に丸め、
// わずかな失敗でも「100.0%」と表示されないようにする。outcomeLevel は 100%=ok、90% 以上=warning、未満=error。
function successRate({ requests, failed }: RequestOutcome): number {
  return requests > 0 ? ((requests - failed) / requests) * 100 : 100;
}

function formatRate(rate: number): string {
  return rate === 100 ? '100%' : `${Math.min(rate, 99.9).toFixed(1)}%`;
}

type OutcomeLevel = 'ok' | 'warning' | 'error';

function outcomeLevel(rate: number): OutcomeLevel {
  if (rate === 100) return 'ok';
  return rate >= 90 ? 'warning' : 'error';
}

const OUTCOME_ICONS = {
  ok: CircleCheckIcon,
  warning: TriangleAlertIcon,
  error: CircleAlertIcon,
} as const;

// 【補足】パネル本体。状態の取得とポーリングを担当し、表示は TokenUsageBody に任せる。
// refreshInFlightRef: 同時に 1 リクエストだけにする。pollingPausedRef: 致命的エラー時に自動ポーリングを止め、
// 「再試行」（manual=true）で再開する。mountedRef: アンマウント後の state 更新を防ぐ。
export function TokenUsagePanel({
  sessionActions,
  sessionId,
}: TokenUsagePanelProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<DaemonSessionStatsStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessionMismatch, setSessionMismatch] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<number>(0);
  const refreshInFlightRef = useRef(false);
  const pollingPausedRef = useRef(false);
  const mountedRef = useRef(true);

  const refresh = useCallback(
    (manual = false) => {
      if (
        !sessionActions ||
        refreshInFlightRef.current ||
        (!manual && pollingPausedRef.current)
      )
        return;
      if (manual) pollingPausedRef.current = false;
      refreshInFlightRef.current = true;
      // 【補足】別セッションの統計が返ってきた場合は「利用不可」表示にする。一時的な読み取りエラー
      // （切断・通信断）は黙って無視し次回のポーリングに任せる。それ以外のエラーはポーリングを止めて表示する。
      sessionActions
        .getStats()
        .then((snapshot) => {
          if (!mountedRef.current) return;
          if (sessionId && snapshot.sessionId !== sessionId) {
            setStatus(null);
            setSessionMismatch(true);
            setError(null);
            return;
          }
          setSessionMismatch(false);
          setStatus(snapshot);
          setLastUpdated(Date.now());
          setError(null);
        })
        .catch((loadError: unknown) => {
          if (!mountedRef.current) return;
          if (isTransientSessionReadError(loadError)) {
            setError(null);
            return;
          }
          pollingPausedRef.current = true;
          setError(
            loadError instanceof Error
              ? loadError.message
              : t('tokenUsage.loadError'),
          );
        })
        .finally(() => {
          refreshInFlightRef.current = false;
        });
    },
    [sessionActions, sessionId, t],
  );

  useEffect(() => {
    mountedRef.current = true;
    if (!sessionActions) {
      return () => {
        mountedRef.current = false;
      };
    }
    // 【補足】マウント時に即取得し、その後はタブ（ブラウザ）が表示中のときだけ 2 秒ごとに取得する。
    pollingPausedRef.current = false;
    setSessionMismatch(false);
    refresh();
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, POLL_INTERVAL_MS);
    return () => {
      mountedRef.current = false;
      window.clearInterval(interval);
    };
  }, [refresh, sessionActions]);

  const hasModels = status !== null && flattenModels(status.models).length > 0;

  return (
    <div className={styles.panel} data-testid="token-usage-panel">
      {error ? (
        <div className={styles.error} role="alert">
          <span>{error}</span>
          <button
            type="button"
            className={styles.retryButton}
            onClick={() => refresh(true)}
          >
            {t('tokenUsage.retry')}
          </button>
        </div>
      ) : !sessionActions || sessionMismatch ? (
        <div className={styles.empty}>{t('tokenUsage.unavailable')}</div>
      ) : status === null ? (
        <div className={styles.empty}>{t('common.loading')}</div>
      ) : !hasModels ? (
        <div className={styles.empty}>{t('tokenUsage.noData')}</div>
      ) : (
        <TokenUsageBody
          status={status!}
          lastUpdated={lastUpdated}
          onRefresh={() => refresh(true)}
        />
      )}
    </div>
  );
}

// 【補足】統計スナップショットから各セクションを描画する。主な計算:
// - trendSeries: モデルごとのタイミングサンプルと最近の失敗（推移グラフ用）。
// - speedScaleMax: 全モデル共通の速度目盛りの最大値。
// - mainTokens: 全体からサブエージェント分（status.sources）を差し引いた残りをメインエージェントの使用量とする。
//   各値は 0 未満にならないよう Math.max(0, ...) で丸め、キャッシュ ≦ 入力、思考（thoughts）≦ 出力に抑える。
function TokenUsageBody({
  status,
  lastUpdated,
  onRefresh,
}: {
  status: DaemonSessionStatsStatus;
  lastUpdated: number;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  const entries = flattenModels(status.models);
  const totals = summarizeSessionUsage(status);
  const legacySpeed = totals.legacySpeed;
  const grandTotal = totals.total;
  const trendSeries: TrendSeries[] = entries
    .map((entry) => ({
      key: entry.key,
      label: entry.label,
      color: entry.color,
      samples: entry.metrics.timingSamples ?? [],
      legacySpeed,
      failures: entry.metrics.failures?.recent ?? [],
    }))
    .filter((s) => s.samples.length > 0 || s.failures.length > 0);
  // One scale for every card's spread so their positions compare directly.
  // 日本語: すべてのカードの速度分布で同じ目盛りを使い、位置をそのまま比較できるようにする。
  const speedScaleMax = Math.max(
    0,
    ...trendSeries.flatMap((s) =>
      s.samples.map((sample) => sampleSpeed(sample, legacySpeed) ?? 0),
    ),
  );
  // Keep legacy daemon responses correctly ordered when total is omitted.
  // 日本語: 古いデーモンの応答で total が省略されていても正しい順序で並ぶようにする（totalTokens() で再計算して並べ替える）。
  const subagentEntries = [...(status.sources ?? [])].sort(
    (a, b) => totalTokens(b.tokens) - totalTokens(a.tokens),
  );
  const mainRemainder = subagentEntries.reduce(
    (remaining, { tokens }) => ({
      prompt: Math.max(0, remaining.prompt - inputTokens(tokens)),
      total: Math.max(0, remaining.total - totalTokens(tokens)),
      cached: Math.max(0, remaining.cached - tokens.cached),
      thoughts: Math.max(0, remaining.thoughts - tokens.thoughts),
    }),
    {
      prompt: totals.prompt,
      total: grandTotal,
      cached: totals.cached,
      thoughts: totals.thoughts,
    },
  );
  const mainInput = Math.min(mainRemainder.prompt, mainRemainder.total);
  const mainOutput = mainRemainder.total - mainInput;
  const mainTokens = {
    prompt: mainInput,
    // Normalized output keeps the legacy fallback from adding reasoning again.
    // 日本語: 正規化済みの出力値を使うことで、古い形式向けのフォールバック計算が推論（reasoning）トークンを二重に足さないようにする。
    candidates: mainOutput,
    total: mainRemainder.total,
    cached: Math.min(mainRemainder.cached, mainInput),
    thoughts: Math.min(mainRemainder.thoughts, mainOutput),
  };

  return (
    <TooltipProvider delayDuration={300} disableHoverableContent>
      <div className={styles.hero}>
        <div className={styles.heroHeader}>
          <div className={styles.heroValue}>
            {formatCompact(grandTotal)}
            <span className={styles.heroLabel}>{t('tokenUsage.total')}</span>
          </div>
          <span className={styles.heroMeta}>
            <button
              type="button"
              className={styles.refreshButton}
              aria-label={t('tokenUsage.refresh')}
              title={t('tokenUsage.refresh')}
              onClick={onRefresh}
            >
              <RefreshCwIcon size={14} aria-hidden="true" />
            </button>
            {lastUpdated > 0 && (
              <span className={styles.updatedAt}>
                {t('tokenUsage.updatedAt', {
                  time: new Date(lastUpdated).toLocaleTimeString(),
                })}
              </span>
            )}
          </span>
        </div>
        <TokenSummary
          input={totals.prompt}
          output={totals.output}
          cached={totals.cached}
          thoughts={totals.thoughts}
          outcome={{ requests: totals.requests, failed: totals.failed }}
          generation={totals.generation}
          legacySpeed={legacySpeed}
        />
      </div>

      {trendSeries.length > 0 && (
        <section className={`${styles.section} ${styles.modelSection}`}>
          <TokenUsageTrend series={trendSeries} />
        </section>
      )}

      <section className={`${styles.section} ${styles.modelSection}`}>
        <h3 className={styles.sectionTitle}>{t('tokenUsage.models')}</h3>
        {entries.length > 1 && (
          <ModelShares entries={entries} grandTotal={grandTotal} />
        )}
        <div className={styles.modelList}>
          {entries.map((entry) => (
            <ModelCard
              key={entry.key}
              entry={entry}
              grandTotal={grandTotal}
              legacySpeed={legacySpeed}
              speedScaleMax={speedScaleMax}
            />
          ))}
        </div>
      </section>

      {status.sources !== undefined && (
        <details className={`${styles.section} ${styles.detailSection}`}>
          <summary className={styles.collapsibleSummary}>
            <h3 className={styles.sectionTitle}>{t('tokenUsage.agents')}</h3>
            <ChevronRightIcon
              className={styles.collapseIcon}
              size={14}
              aria-hidden="true"
            />
          </summary>
          <div className={styles.subagentList}>
            <AgentCard
              name={t('tokenUsage.mainAgent')}
              tokens={mainTokens}
              grandTotal={grandTotal}
            />
            {subagentEntries.map((source) => (
              <AgentCard
                key={source.id}
                sourceId={source.id}
                name={source.name}
                type={source.type}
                tokens={source.tokens}
                grandTotal={grandTotal}
              />
            ))}
          </div>
        </details>
      )}

      {status.tools.byName !== undefined && (
        <details className={`${styles.section} ${styles.detailSection}`}>
          <summary className={styles.collapsibleSummary}>
            <h3 className={styles.sectionTitle}>{t('tokenUsage.tools')}</h3>
            <ChevronRightIcon
              className={styles.collapseIcon}
              size={14}
              aria-hidden="true"
            />
          </summary>
          <ToolList status={status} />
        </details>
      )}
    </TooltipProvider>
  );
}

// 【補足】モデルが複数あるとき、各モデルの総トークンに占める割合を積み上げ横棒と凡例で表示する。
function ModelShares({
  entries,
  grandTotal,
}: {
  entries: ModelEntry[];
  grandTotal: number;
}) {
  const { t } = useI18n();
  const shares = entries.map((entry) => ({
    entry,
    share:
      grandTotal > 0
        ? (totalTokens(entry.metrics.tokens) / grandTotal) * 100
        : 0,
  }));
  return (
    <div className={styles.modelShares} data-testid="token-usage-model-shares">
      <div
        className={styles.shareStack}
        role="img"
        aria-label={t('tokenUsage.modelSharesLabel')}
      >
        {shares.map(({ entry, share }) =>
          share > 0 ? (
            <div
              key={entry.key}
              className={styles.shareSegment}
              data-share-color={entry.color}
              style={{ flexGrow: share }}
            />
          ) : null,
        )}
      </div>
      <ul className={styles.shareLegend}>
        {shares.map(({ entry, share }) => (
          <li key={entry.key} data-share-color={entry.color}>
            <span className={styles.shareSwatch} aria-hidden="true" />
            <span className={styles.shareLegendName} title={entry.key}>
              {entry.label}
            </span>
            <span className={styles.shareLegendValue}>{share.toFixed(1)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Success rate, or `detail` in its place, behind a status icon. （状態アイコンの後ろに成功率、または代わりに `detail` を表示する） */
function SuccessRateValue({
  outcome,
  detail,
}: {
  outcome: RequestOutcome;
  detail?: string;
}) {
  const { t } = useI18n();
  const rate = successRate(outcome);
  const level = outcomeLevel(rate);
  const Icon = OUTCOME_ICONS[level];
  return (
    <span
      className={styles.outcome}
      data-level={level}
      title={
        detail ??
        t('tokenUsage.successDetail', {
          failed: formatCount(outcome.failed),
          requests: formatCount(outcome.requests),
        })
      }
    >
      <Icon size={12} aria-hidden="true" />
      {detail ?? formatRate(rate)}
    </span>
  );
}

// 【補足】モデル 1 つ分のカード。最初のトークンまでの時間（TTFT: Time To First Token）、出力速度、
// 生成時間、リクエスト数、成功率、平均レイテンシ、速度分布、失敗種別、トークン内訳、シェアを表示する。
// stats 配列は条件付きの要素を `...(条件 ? [要素] : [])` のスプレッドで組み立てている。
function ModelCard({
  entry,
  grandTotal,
  legacySpeed,
  speedScaleMax,
}: {
  entry: ModelEntry;
  grandTotal: number;
  legacySpeed: boolean;
  speedScaleMax: number;
}) {
  const { t } = useI18n();
  const m = entry.metrics;
  const total = totalTokens(m.tokens);
  const share = grandTotal > 0 ? (total / grandTotal) * 100 : 0;
  const avgLatency =
    m.api.totalRequests > 0 ? m.api.totalLatencyMs / m.api.totalRequests : 0;
  const { generation } = m;
  const speed = outputSpeed(generation, legacySpeed);
  // Averaged over the same requests as TTFT so the two add up to their
  // latency; Avg latency also counts failed, internal and non-streamed
  // requests. An older daemon only sums the windows of its output speed.
  // 日本語
  // TTFT と同じリクエスト群で平均するので、両者を足すとそのレイテンシになる。平均レイテンシのほうは
  // 失敗・内部・非ストリーミングのリクエストも含む。古いデーモンは出力速度の計測区間の合計しか持たない
  // （そのため totalTimedGenerationDurationMs が無ければ totalGenerationDurationMs で代用する）。
  const generationTotal =
    generation?.totalTimedGenerationDurationMs ??
    generation?.totalGenerationDurationMs;
  const showGeneration =
    speed !== undefined ||
    (generationTotal !== undefined && generationTotal > 0);
  const timing =
    generation && generation.timedRequests > 0
      ? {
          ttft: generation.totalTtftMs / generation.timedRequests,
          generation:
            showGeneration && generationTotal !== undefined
              ? generationTotal / generation.timedRequests
              : undefined,
          speed,
        }
      : undefined;
  const stats: Array<{ label: string; value: string; node?: ReactNode }> = [
    ...(timing
      ? [
          {
            label: t('tokenUsage.firstToken'),
            value: formatDuration(timing.ttft),
          },
          ...(timing.speed !== undefined
            ? [
                {
                  label: t('tokenUsage.outputSpeed'),
                  value: t('tokenUsage.tokensPerSecond', {
                    rate: timing.speed.toFixed(1),
                  }),
                },
              ]
            : []),
          ...(timing.generation !== undefined
            ? [
                {
                  label: t('tokenUsage.generation'),
                  value: formatDuration(timing.generation),
                },
              ]
            : []),
        ]
      : []),
    {
      label: t('tokenUsage.requests'),
      value: formatCount(m.api.totalRequests),
    },
    {
      label: t('tokenUsage.successRate'),
      value: formatRate(
        successRate({
          requests: m.api.totalRequests,
          failed: m.api.totalErrors,
        }),
      ),
      node: (
        <SuccessRateValue
          outcome={{ requests: m.api.totalRequests, failed: m.api.totalErrors }}
        />
      ),
    },
    { label: t('tokenUsage.avgLatency'), value: formatDuration(avgLatency) },
  ];
  return (
    <div className={styles.modelCard} data-color={entry.color}>
      <div className={styles.modelHeader}>
        <div className={styles.modelName} title={entry.key}>
          {entry.label}
        </div>
      </div>
      <dl className={styles.modelStats}>
        {stats.map(({ label, value, node }) => (
          <div key={label}>
            <dt title={label}>{label}</dt>
            <dd title={value}>{node ?? value}</dd>
          </div>
        ))}
      </dl>
      {m.timingSamples && (
        <SpeedSpread
          samples={m.timingSamples}
          legacy={legacySpeed}
          scaleMax={speedScaleMax}
        />
      )}
      {m.failures && Object.keys(m.failures.byKind).length > 0 && (
        <FailureKinds byKind={m.failures.byKind} />
      )}
      <TokenDetails tokens={m.tokens} />
      <ShareBar share={share} />
    </div>
  );
}

// 【補足】失敗の種類別件数を「種類 ×件数 · ...」の 1 行で表示する（件数の降順、同数なら名前順）。
function FailureKinds({ byKind }: { byKind: Record<string, number> }) {
  const { t } = useI18n();
  const text = t('tokenUsage.failuresByKind', {
    kinds: Object.entries(byKind)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([kind, count]) => `${kind} ×${formatCount(count)}`)
      .join(' · '),
  });
  return (
    <div className={styles.failureKinds} title={text}>
      {text}
    </div>
  );
}

// 【補足】総トークンに占める割合のバー。クリック（タップ）でもツールチップを開けるよう、開閉状態を自前で管理する。
function ShareBar({ share }: { share: number }) {
  const { t } = useI18n();
  const [shareOpen, setShareOpen] = useState(false);
  const label = t('tokenUsage.shareTooltip', { percent: share.toFixed(1) });
  return (
    <div className={styles.shareRow}>
      <Tooltip open={shareOpen} onOpenChange={setShareOpen}>
        <TooltipTrigger asChild>
          <div
            className={styles.shareTrack}
            role="img"
            aria-label={label}
            tabIndex={0}
            onClick={(event) => {
              event.preventDefault();
              setShareOpen(true);
            }}
          >
            <div className={styles.shareFill} style={{ width: `${share}%` }} />
          </div>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          sideOffset={6}
          style={{ pointerEvents: 'none' }}
        >
          {label}
        </TooltipContent>
      </Tooltip>
      <span className={styles.modelShare}>{share.toFixed(1)}%</span>
    </div>
  );
}

// 【補足】画面上部のセッション全体サマリー（入力とキャッシュ率、出力と思考トークン、成功率、出力速度と TTFT）。
// `NonNullable<T>` は T から null/undefined を除いた型。
function TokenSummary({
  input,
  output,
  cached,
  thoughts,
  outcome,
  generation,
  legacySpeed,
}: {
  input: number;
  output: number;
  cached: number;
  thoughts: number;
  outcome: RequestOutcome;
  generation: NonNullable<DaemonSessionStatsModelMetrics['generation']>;
  legacySpeed: boolean;
}) {
  const { t } = useI18n();
  const speed = outputSpeed(generation, legacySpeed);
  return (
    <dl className={styles.overview}>
      <div className={styles.summaryMetric}>
        <dt className={styles.inputLabel}>{t('tokenUsage.input')}</dt>
        <dd>
          <strong className={styles.summaryValue}>
            {formatCompact(input)}
          </strong>
          <span className={styles.summaryCaption}>
            {t('tokenUsage.cachedDetail', {
              count: formatCompact(cached),
              percent: input > 0 ? ((cached / input) * 100).toFixed(1) : '0.0',
            })}
          </span>
        </dd>
      </div>
      <div className={styles.summaryMetric}>
        <dt className={styles.outputLabel}>{t('tokenUsage.output')}</dt>
        <dd>
          <strong className={styles.summaryValue}>
            {formatCompact(output)}
          </strong>
          <span className={styles.summaryCaption}>
            {t('tokenUsage.thoughtsDetail', { count: formatCompact(thoughts) })}
          </span>
        </dd>
      </div>
      <div className={styles.summaryMetric}>
        <dt
          className={styles.summaryLabel}
          title={t('tokenUsage.successRateHint')}
        >
          {t('tokenUsage.successRate')}
        </dt>
        <dd>
          <strong className={styles.summaryValue}>
            {formatRate(successRate(outcome))}
          </strong>
          <span className={styles.summaryCaption}>
            <SuccessRateValue
              outcome={outcome}
              detail={t('tokenUsage.successDetail', {
                failed: formatCount(outcome.failed),
                requests: formatCount(outcome.requests),
              })}
            />
          </span>
        </dd>
      </div>
      {speed !== undefined && (
        <div className={styles.summaryMetric}>
          <dt className={styles.summaryLabel}>{t('tokenUsage.outputSpeed')}</dt>
          <dd>
            <strong className={styles.summaryValue}>
              {speed.toFixed(1)}
              <span className={styles.summaryUnit}> tok/s</span>
            </strong>
            <span className={styles.summaryCaption}>
              {t('tokenUsage.firstTokenDetail', {
                duration: formatDuration(
                  generation.totalTtftMs / generation.timedRequests,
                ),
              })}
            </span>
          </dd>
        </div>
      )}
    </dl>
  );
}

// 【補足】カード内のトークン内訳（入力・出力）。ツールチップでキャッシュ・思考トークンを含む詳細を見せる。
function TokenDetails({
  tokens,
}: {
  tokens: DaemonSessionStatsModelMetrics['tokens'];
}) {
  const { t } = useI18n();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const input = inputTokens(tokens);
  const output = outputTokens(tokens);
  const { cached, thoughts } = tokens;
  const cacheRate = input > 0 ? ((cached / input) * 100).toFixed(1) : '0.0';
  const metrics = [
    { label: t('tokenUsage.input'), value: formatCompact(input) },
    {
      label: t('tokenUsage.cached'),
      value: t('tokenUsage.valueWithRate', {
        count: formatCompact(cached),
        percent: cacheRate,
      }),
    },
    { label: t('tokenUsage.output'), value: formatCompact(output) },
    { label: t('tokenUsage.thoughts'), value: formatCompact(thoughts) },
  ];

  return (
    <Tooltip open={detailsOpen} onOpenChange={setDetailsOpen}>
      <TooltipTrigger asChild>
        <dl
          className={styles.tokenDetails}
          tabIndex={0}
          onClick={(event) => {
            event.preventDefault();
            setDetailsOpen(true);
          }}
        >
          <div>
            <dt>{t('tokenUsage.input')}</dt>
            <dd>
              {t('tokenUsage.inputWithCacheRate', {
                count: formatCompact(input),
                percent: cacheRate,
              })}
            </dd>
          </div>
          <div>
            <dt>{t('tokenUsage.output')}</dt>
            <dd>{formatCompact(output)}</dd>
          </div>
        </dl>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        <dl className={styles.tokenDetailsTooltip}>
          {metrics.map(({ label, value }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </TooltipContent>
    </Tooltip>
  );
}

// 【補足】エージェント 1 つ分のカード（sourceId が無いものはメインエージェント）。
// 種類名が表示名と同じ場合は重複表示しない。
function AgentCard({
  sourceId,
  name,
  type,
  tokens,
  grandTotal,
}: {
  sourceId?: string;
  name: string;
  type?: string;
  tokens: DaemonSessionStatsModelMetrics['tokens'];
  grandTotal: number;
}) {
  const { t } = useI18n();
  const typeName = type ? localizeAgentTypeName(type, t) : '';
  const total = totalTokens(tokens);
  const share = grandTotal > 0 ? (total / grandTotal) * 100 : 0;
  return (
    <div
      className={styles.subagentCard}
      data-source-id={sourceId}
      data-main-agent={sourceId === undefined ? true : undefined}
      title={sourceId}
    >
      <div className={styles.subagentHeader}>
        <span className={styles.subagentName} title={name}>
          {name}
        </span>
        {typeName && typeName.toLowerCase() !== name.toLowerCase() && (
          <span className={styles.subagentType} title={typeName}>
            {typeName}
          </span>
        )}
      </div>
      <TokenDetails tokens={tokens} />
      <ShareBar share={share} />
    </div>
  );
}

// 【補足】ツール別の呼び出し回数・成功率・平均所要時間を、呼び出し回数の多い順に表示する。
// 表示名はローカライズ名で、内部名（wire name）と違う場合は括弧で併記する。
function ToolList({ status }: { status: DaemonSessionStatsStatus }) {
  const { t } = useI18n();
  const { tools } = status;
  const entries = Object.entries(tools.byName ?? {})
    .filter(([, s]) => s.count > 0)
    .sort((a, b) => b[1].count - a[1].count);
  if (entries.length === 0) {
    return <div className={styles.empty}>{t('tokenUsage.noTools')}</div>;
  }
  return (
    <div className={styles.toolList}>
      {entries.map(([name, s]) => {
        const rate = (s.success / s.count) * 100;
        const avg = s.durationMs / s.count;
        const displayName = localizeToolDisplayName(name, t);
        return (
          <div key={name} className={styles.toolCard}>
            <div className={styles.toolHeader}>
              <span className={styles.toolName} title={name}>
                {displayName}
                {displayName !== name && (
                  <span className={styles.toolWireName}>({name})</span>
                )}
              </span>
              <span className={styles.toolMeta}>
                {t('tokenUsage.toolRow', {
                  count: formatCount(s.count),
                  rate: rate.toFixed(0),
                  duration: formatDuration(avg),
                })}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

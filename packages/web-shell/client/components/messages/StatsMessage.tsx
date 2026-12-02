// 【補足】このファイルの役割: `/stats`・`/stats model`・`/stats tools` コマンドの結果として、
// チャット内に表示される「セッション統計パネル」。セッションの経過時間・プロンプト数・ツール呼び出しの
// 成功率・API 時間・モデルごとのトークン使用量（キャッシュ命中率を含む）・ツールごとの統計と
// 権限確認での承認/拒否の集計を表示する。
// - App.tsx の `/stats` 処理がデーモンの sessionActions.getStats() で統計（DaemonSessionStatsStatus）を取得し、
//   createStatsMessageData() で構造化データとして読み取り専用の status メッセージに載せる。
// - 描画時は ./SystemMessage.tsx が parseStatsMessage() で判定・復元し、StatsMessage を描く。
// - formatDuration() は components/managed/ManagedDiagnosticsPanel.tsx からも再利用される。
import type {
  DaemonSessionStatsStatus,
  DaemonSessionStatsModelMetrics,
  DaemonSessionStatsToolByName,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { localizeToolDisplayName } from './toolFormatting';
import styles from './StatsMessage.module.css';

// 【補足】統計メッセージであることを示す識別子。構造化データの type 値と、文字列形式の接頭辞の両方に使う。
const SENTINEL = 'web-shell:session-stats:v1:';

// 【補足】表示の種類。'overview' = `/stats`、'model' = `/stats model`、'tools' = `/stats tools`。
// TypeScript の文字列リテラルのユニオン型で、Java の enum に近い役割を持つ。

export type StatsView = 'overview' | 'model' | 'tools';

interface ParsedStats {
  view: StatsView;
  status: DaemonSessionStatsStatus;
}

// 【補足】メッセージに添付する構造化データ（data フィールド）を作る。現在の App.tsx はこちらを使う。
// 戻り値の型は推論に任せており、parseStatsMessage() 側では ReturnType<typeof …> でその型を参照している。
export function createStatsMessageData(
  status: DaemonSessionStatsStatus,
  view: StatsView = 'overview',
) {
  return { type: SENTINEL, view, status };
}

// 【補足】旧来の文字列形式（接頭辞 + JSON）にシリアライズする。view は `_view` というキーで統計と同じ
// オブジェクトに混ぜ込む。【推測】古い形式で保存されたトランスクリプトとの互換用に残されている。
export function serializeStatsMessage(
  status: DaemonSessionStatsStatus,
  view: StatsView = 'overview',
): string {
  return `${SENTINEL}${JSON.stringify({ _view: view, ...status })}`;
}

// 【補足】メッセージが統計メッセージかを判定し、表示に必要な { view, status } を復元する。
// 1. まず構造化データ（data）を見る。type が SENTINEL で durationMs が数値なら採用する。
// 2. 無ければ本文文字列が SENTINEL で始まるかを見て、後ろの JSON を解析する（旧形式）。
//    `_view` を取り出して削除し、残りを統計オブジェクトとして扱う。
// 3. どちらにも当てはまらない・JSON が壊れている場合は null（＝統計メッセージではない）。
// durationMs の型チェックは、最低限の形を確かめる簡易的な検証（不正なデータで描画が落ちないように）。
export function parseStatsMessage(
  content: string,
  data?: unknown,
): ParsedStats | null {
  const structured = data as
    | ReturnType<typeof createStatsMessageData>
    | undefined;
  if (
    structured?.type === SENTINEL &&
    typeof structured.status?.durationMs === 'number'
  ) {
    return { view: structured.view, status: structured.status };
  }
  if (!content.startsWith(SENTINEL)) return null;
  try {
    const parsed = JSON.parse(content.slice(SENTINEL.length));
    if (!parsed || typeof parsed.durationMs !== 'number') return null;
    const view: StatsView = parsed._view ?? 'overview';
    delete parsed._view;
    return { view, status: parsed as DaemonSessionStatsStatus };
  } catch {
    return null;
  }
}

// 【補足】ミリ秒を人が読みやすい表記にする。例: 0 → '0s'、250 → '250ms'、12345 → '12.3s'、
// 3725000 → '1h 2m 5s'。60 秒未満は小数 1 桁、それ以上は時・分・秒に分解して 0 の単位は省略する。
export function formatDuration(ms: number): string {
  if (ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0) parts.push(`${seconds}s`);
  return parts.join(' ') || '0s';
}

// ── Shared layout components ──────────────────────────────────────
// ── 共通レイアウト部品 ──

// 【補足】「ラベル  値」の 1 行。KvSubRow は先頭に » を付けて一段下げた子項目用。

function KvRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className={styles.kvRow}>
      <span className={styles.kvLabel}>{label}</span>
      <span className={styles.kvValue}>{children}</span>
    </div>
  );
}

function KvSubRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className={styles.kvSubRow}>
      <span className={styles.secondary}>
        {'»'} {label}
      </span>
      <span className={styles.kvValue}>{children}</span>
    </div>
  );
}

// ── Pivoted table components (for /stats model) ───────────────────
// ── 行列を入れ替えた表の部品（/stats model 用） ──
// 【補足】「ピボット表」とは、行に指標（リクエスト数・エラー数…）、列にモデルを並べた表のこと。

interface ModelEntry {
  key: string;
  label: string;
  metrics: DaemonSessionStatsModelMetrics;
}

// 【補足】モデル別統計（Record<キー, 指標>）を表示用の配列に変換する。リクエスト 0 件のモデルは除外。
// キーは `モデル名::ソース` の形のことがあり、ソースがあれば「モデル名 (ソース)」というラベルにする。
// 【推測】ソースはサブエージェント等、リクエストの発行元を区別するためのもの。
function flattenModels(
  models: Record<string, DaemonSessionStatsModelMetrics>,
): ModelEntry[] {
  return Object.entries(models)
    .filter(([, m]) => m.api.totalRequests > 0)
    .map(([key, metrics]) => {
      const parts = key.split('::');
      const modelName = parts[0]!;
      const source = parts[1];
      const label = source ? `${modelName} (${source})` : modelName;
      return { key, label, metrics };
    });
}

// 【補足】以下 3 つは指標の計算（0 除算を避けて 0 を返す）。エラー率(%)・平均レイテンシ(ms)・
// キャッシュ命中率(% = キャッシュされた入力トークン / 入力トークン)。
function calculateErrorRate(m: DaemonSessionStatsModelMetrics): number {
  return m.api.totalRequests === 0
    ? 0
    : (m.api.totalErrors / m.api.totalRequests) * 100;
}

function calculateAvgLatency(m: DaemonSessionStatsModelMetrics): number {
  return m.api.totalRequests === 0
    ? 0
    : m.api.totalLatencyMs / m.api.totalRequests;
}

function calculateCacheHitRate(m: DaemonSessionStatsModelMetrics): number {
  return m.tokens.prompt === 0 ? 0 : (m.tokens.cached / m.tokens.prompt) * 100;
}

// 【補足】ピボット表の 1 行。variant='section' は見出し行（値なし）、'sub' は ↳ を付けた内訳行。
function PivotRow({
  metric,
  values,
  variant = 'normal',
}: {
  metric: string;
  values: React.ReactNode[];
  variant?: 'normal' | 'section' | 'sub';
}) {
  const cellClass =
    variant === 'section'
      ? styles.metricCellSection
      : variant === 'sub'
        ? styles.metricCellSub
        : styles.metricCell;
  return (
    <tr className={styles.pivotRow}>
      <td className={cellClass}>
        {variant === 'sub' ? `↳ ${metric}` : metric}
      </td>
      {values.map((v, i) => (
        <td key={i} className={styles.modelCell}>
          {v}
        </td>
      ))}
    </tr>
  );
}

// ── /stats (overview) ─────────────────────────────────────────────
// ── /stats（概要の表示） ──

// 【補足】概要ビュー。エージェントの稼働時間を「API 応答待ち時間の合計 + ツール実行時間の合計」とみなし、
// それぞれの割合を出す。成功率は 90% 以上で緑、70% 以上で黄、それ未満で赤。
// キャッシュ効率は、全モデルの入力トークンのうちプロンプトキャッシュで賄われた割合。
function StatsOverview({ status }: { status: DaemonSessionStatsStatus }) {
  const { t } = useI18n();
  const { models, tools, files } = status;

  const totalApiTime = Object.values(models).reduce(
    (acc, m) => acc + m.api.totalLatencyMs,
    0,
  );
  const totalToolTime = tools.totalDurationMs;
  const agentActiveTime = totalApiTime + totalToolTime;
  const apiPercent =
    agentActiveTime > 0 ? (totalApiTime / agentActiveTime) * 100 : 0;
  const toolPercent =
    agentActiveTime > 0 ? (totalToolTime / agentActiveTime) * 100 : 0;
  const successRate =
    tools.totalCalls > 0 ? (tools.totalSuccess / tools.totalCalls) * 100 : 0;

  const entries = flattenModels(models);
  const totalCached = entries.reduce(
    (acc, e) => acc + e.metrics.tokens.cached,
    0,
  );
  const totalPromptTokens = entries.reduce(
    (acc, e) => acc + e.metrics.tokens.prompt,
    0,
  );
  const cacheEfficiency =
    totalPromptTokens > 0 ? (totalCached / totalPromptTokens) * 100 : 0;

  // 【補足】下の JSX 内の既存コメントの訳: 「Simple model usage table」= 簡易的なモデル使用量の表、
  // 「Header」= 見出し行、「Rows」= 各モデルの行。
  return (
    <div className={styles.panel}>
      <div className={styles.title}>{t('stats.title')}</div>

      <div className={styles.sectionTitle}>{t('stats.overview')}</div>
      <KvRow label={t('stats.duration')}>
        {formatDuration(status.durationMs)}
      </KvRow>
      <KvRow label={t('stats.prompts')}>{status.promptCount}</KvRow>
      <KvRow label={t('stats.toolCalls')}>
        <span>
          {tools.totalCalls} <span className={styles.secondary}>(</span>
          <span className={styles.success}>
            {'✓'}
            {tools.totalSuccess}
          </span>{' '}
          <span className={styles.error}>
            {'✗'}
            {tools.totalFail}
          </span>
          <span className={styles.secondary}>)</span>
        </span>
      </KvRow>
      <KvRow label={t('stats.successRate')}>
        <span
          className={
            successRate >= 90
              ? styles.success
              : successRate >= 70
                ? styles.warning
                : styles.error
          }
        >
          {successRate.toFixed(1)}%
        </span>
      </KvRow>
      {(files.totalLinesAdded > 0 || files.totalLinesRemoved > 0) && (
        <KvRow label={t('stats.codeChanges')}>
          <span>
            <span className={styles.success}>+{files.totalLinesAdded}</span>{' '}
            <span className={styles.error}>-{files.totalLinesRemoved}</span>
          </span>
        </KvRow>
      )}

      <div className={styles.spacer} />
      <div className={styles.sectionTitle}>{t('stats.performance')}</div>
      <KvSubRow label={t('stats.apiTime')}>
        {formatDuration(totalApiTime)}{' '}
        <span className={styles.secondary}>({apiPercent.toFixed(1)}%)</span>
      </KvSubRow>
      <KvSubRow label={t('stats.toolTime')}>
        {formatDuration(totalToolTime)}{' '}
        <span className={styles.secondary}>({toolPercent.toFixed(1)}%)</span>
      </KvSubRow>

      {/* Simple model usage table */}
      {entries.length > 0 && (
        <>
          <div className={styles.spacer} />
          <div className={styles.sectionTitle}>{t('stats.modelUsage')}</div>
          <div className={styles.spacer} />

          {/* Header */}
          <div className={`${styles.tableRow} ${styles.modelUsageRow}`}>
            <span className={styles.tableNameCol}>{t('stats.modelUsage')}</span>
            <span className={styles.tableValueCol}>{t('stats.reqs')}</span>
            <span className={styles.tableValueCol}>
              {t('stats.inputTokens')}
            </span>
            <span className={styles.tableValueCol}>
              {t('stats.outputTokens')}
            </span>
          </div>
          <div className={styles.divider} />

          {/* Rows */}
          {entries.map((e) => (
            <div
              key={e.key}
              className={`${styles.tableRow} ${styles.modelUsageRow}`}
            >
              <span className={styles.tableNameCol}>{e.label}</span>
              <span className={styles.tableValueCol}>
                {e.metrics.api.totalRequests}
              </span>
              <span className={`${styles.tableValueCol} ${styles.warning}`}>
                {e.metrics.tokens.prompt.toLocaleString()}
              </span>
              <span className={`${styles.tableValueCol} ${styles.warning}`}>
                {e.metrics.tokens.candidates.toLocaleString()}
              </span>
            </div>
          ))}

          {cacheEfficiency > 0 && (
            <>
              <div className={styles.spacer} />
              <div>
                <span className={styles.success}>
                  {t('stats.savingsHighlight')}
                </span>{' '}
                {totalCached.toLocaleString()} ({cacheEfficiency.toFixed(1)}%){' '}
                {t('stats.cacheDesc')}
              </div>
              <div className={styles.secondary}>
                {'»'} {t('stats.modelTip')}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

// ── /stats model (pivoted model table) ────────────────────────────
// ── /stats model（モデル別のピボット表） ──

function ModelStatsCard({ status }: { status: DaemonSessionStatsStatus }) {
  const { t } = useI18n();
  const entries = flattenModels(status.models);

  if (entries.length === 0) {
    return (
      <div className={styles.panel}>
        <div className={styles.title}>{t('stats.modelStats')}</div>
        <div>{t('stats.noApiCalls')}</div>
      </div>
    );
  }

  const hasCached = entries.some((e) => e.metrics.tokens.cached > 0);
  const hasThoughts = entries.some((e) => e.metrics.tokens.thoughts > 0);

  // 【補足】hasCached/hasThoughts: どのモデルにも値が無ければ「キャッシュ」「思考（thoughts）」行を省略する。
  // vals: 指標を取り出す関数を受け取り、全モデル分（列の順）の値の配列を作る小さなヘルパー。
  const vals = (fn: (m: DaemonSessionStatsModelMetrics) => React.ReactNode) =>
    entries.map((e) => fn(e.metrics));

  // 【補足】下の JSX 内の既存コメントの訳: 「API section」= API の区分、「Tokens section」= トークンの区分。
  return (
    <div className={styles.panel}>
      <div className={styles.title}>{t('stats.modelStats')}</div>
      <div className={styles.spacer} />

      <table className={styles.pivotTable}>
        <thead>
          <tr className={styles.pivotHeader}>
            <th scope="col" className={styles.metricCellSection}>
              {t('stats.metric')}
            </th>
            {entries.map((e) => (
              <th scope="col" key={e.key} className={styles.modelCellHeader}>
                {e.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {/* API section */}
          <PivotRow metric={t('stats.api')} values={[]} variant="section" />
          <PivotRow
            metric={t('stats.requests')}
            values={vals((m) => m.api.totalRequests.toLocaleString())}
          />
          <PivotRow
            metric={t('stats.errors')}
            values={vals((m) => {
              const rate = calculateErrorRate(m);
              return (
                <span
                  className={m.api.totalErrors > 0 ? styles.error : undefined}
                >
                  {m.api.totalErrors.toLocaleString()} ({rate.toFixed(1)}%)
                </span>
              );
            })}
          />
          <PivotRow
            metric={t('stats.avgLatency')}
            values={vals((m) => formatDuration(calculateAvgLatency(m)))}
          />

          {/* Tokens section */}
          <PivotRow metric={t('stats.tokens')} values={[]} variant="section" />
          <PivotRow
            metric={t('stats.total')}
            values={vals((m) => (
              <span className={styles.warning}>
                {m.tokens.total.toLocaleString()}
              </span>
            ))}
          />
          <PivotRow
            metric={t('stats.inputTokens')}
            values={vals((m) => m.tokens.prompt.toLocaleString())}
            variant="sub"
          />
          {hasCached && (
            <PivotRow
              metric={t('stats.cached')}
              values={vals((m) => (
                <span className={styles.success}>
                  {m.tokens.cached.toLocaleString()} (
                  {calculateCacheHitRate(m).toFixed(1)}%)
                </span>
              ))}
              variant="sub"
            />
          )}
          <PivotRow
            metric={t('stats.outputTokens')}
            values={vals((m) => m.tokens.candidates.toLocaleString())}
            variant="sub"
          />
          {hasThoughts && (
            <PivotRow
              metric={t('stats.thoughts')}
              values={vals((m) => m.tokens.thoughts.toLocaleString())}
              variant="sub"
            />
          )}
        </tbody>
      </table>
    </div>
  );
}

// ── /stats tools (per-tool table) ─────────────────────────────────
// ── /stats tools（ツールごとの表） ──

interface ToolEntry {
  name: string;
  stats: DaemonSessionStatsToolByName;
}

// 【補足】ツール別統計を、呼び出し回数が 1 回以上のものだけ回数の多い順に並べた配列にする。
function flattenTools(
  byName: Record<string, DaemonSessionStatsToolByName>,
): ToolEntry[] {
  return Object.entries(byName)
    .filter(([, s]) => s.count > 0)
    .sort((a, b) => b[1].count - a[1].count)
    .map(([name, stats]) => ({ name, stats }));
}

function ToolStatsCard({ status }: { status: DaemonSessionStatsStatus }) {
  const { t } = useI18n();
  const entries = flattenTools(status.tools.byName);

  if (entries.length === 0) {
    return (
      <div className={styles.panel}>
        <div className={styles.title}>{t('stats.toolStats')}</div>
        <div>{t('stats.noToolCalls')}</div>
      </div>
    );
  }

  // 【補足】権限確認ダイアログでのユーザーの決定（承認/拒否/修正）を全ツール分合計する。
  // auto_accept（自動承認）は数えないので、「同意率」はユーザーが実際に判断したものの中での承認の割合になる。
  // 【推測】decisions が欠けたデータ（古いデーモン等）に備えて `?.` と `?? 0` で 0 扱いにしている。
  const totalDecisions = Object.values(status.tools.byName).reduce(
    (acc, tool) => {
      acc.accept += tool.decisions?.accept ?? 0;
      acc.reject += tool.decisions?.reject ?? 0;
      acc.modify += tool.decisions?.modify ?? 0;
      return acc;
    },
    { accept: 0, reject: 0, modify: 0 },
  );
  const totalReviewed =
    totalDecisions.accept + totalDecisions.reject + totalDecisions.modify;
  const agreementRate =
    totalReviewed > 0 ? (totalDecisions.accept / totalReviewed) * 100 : 0;

  // 【補足】下の JSX 内の既存コメントの訳: 「Header」= 見出し行、「Tool rows」= 各ツールの行、
  // 「User Decision Summary」= ユーザーの決定の集計。判断が 0 件なら同意率は '--' と表示する。
  return (
    <div className={styles.panel}>
      <div className={styles.title}>{t('stats.toolStats')}</div>
      <div className={styles.spacer} />

      {/* Header */}
      <div className={styles.tableRow}>
        <span className={styles.tableToolCol}>{t('stats.toolName')}</span>
        <span className={styles.tableNumCol}>{t('stats.calls')}</span>
        <span className={styles.tableNumCol}>{t('stats.successRate')}</span>
        <span className={styles.tableNumCol}>{t('stats.avgDuration')}</span>
      </div>
      <div className={styles.divider} />

      {/* Tool rows */}
      {entries.map((e) => {
        const rate =
          e.stats.count > 0 ? (e.stats.success / e.stats.count) * 100 : 0;
        const avgDur =
          e.stats.count > 0 ? e.stats.durationMs / e.stats.count : 0;
        return (
          <div key={e.name} className={styles.tableRow}>
            <span className={`${styles.tableToolCol} ${styles.metricCell}`}>
              {localizeToolDisplayName(e.name, t)}
            </span>
            <span className={styles.tableNumCol}>{e.stats.count}</span>
            <span
              className={`${styles.tableNumCol} ${
                rate >= 90
                  ? styles.success
                  : rate >= 70
                    ? styles.warning
                    : styles.error
              }`}
            >
              {rate.toFixed(1)}%
            </span>
            <span className={styles.tableNumCol}>{formatDuration(avgDur)}</span>
          </div>
        );
      })}

      <div className={styles.spacer} />

      {/* User Decision Summary */}
      <div className={styles.sectionTitle}>{t('stats.decisionSummary')}</div>
      <KvRow label={t('stats.totalReviewed')}>{totalReviewed}</KvRow>
      <KvSubRow label={t('stats.accepted')}>
        <span className={styles.success}>{totalDecisions.accept}</span>
      </KvSubRow>
      <KvSubRow label={t('stats.rejected')}>
        <span className={styles.error}>{totalDecisions.reject}</span>
      </KvSubRow>
      <KvSubRow label={t('stats.modified')}>
        <span className={styles.warning}>{totalDecisions.modify}</span>
      </KvSubRow>
      <div className={styles.divider} />
      <KvRow label={t('stats.agreementRate')}>
        <span
          className={
            totalReviewed > 0
              ? agreementRate >= 90
                ? styles.success
                : agreementRate >= 70
                  ? styles.warning
                  : styles.error
              : undefined
          }
        >
          {totalReviewed > 0 ? `${agreementRate.toFixed(1)}%` : '--'}
        </span>
      </KvRow>
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────
// ── メインのコンポーネント ──
// 【補足】view に応じて 3 種類のカードを出し分ける。SystemMessage.tsx から呼ばれる。

export function StatsMessage({
  view,
  status,
}: {
  view: StatsView;
  status: DaemonSessionStatsStatus;
}) {
  switch (view) {
    case 'model':
      return <ModelStatsCard status={status} />;
    case 'tools':
      return <ToolStatsCard status={status} />;
    default:
      return <StatsOverview status={status} />;
  }
}

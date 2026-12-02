// 【補足】このファイルの役割: マネージドエージェント（managed agent）セッションの診断パネルのうち、
// 「アクティビティ」タブ（ツール呼び出し・ファイル操作・スキル利用）の統計と明細を表示する。
// ManagedDiagnosticsPanel.tsx から kind（tools/files/skills）を指定して描画される。
// データは provider.getActivityStatistics()（集計）と provider.listActivity()（明細のページ）から取得し、
// 5 秒ごと（タブが表示中のときだけ）に再取得する。表示文言は managed-diagnostics-messages の t() で引く。
// 型は ./generated/managed-agent-api（OpenAPI から自動生成された型定義）を参照している。
import { useEffect, useMemo, useState } from 'react';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import type { components } from './generated/managed-agent-api';
import type { ManagedDiagnosticsProvider } from './managed-agent-provider';
import { useManagedDiagnosticsText } from './managed-diagnostics-messages';

// 【補足】components['schemas'][...] は OpenAPI 生成型からスキーマ型を取り出すインデックスアクセス型。
type Kind = 'tools' | 'files' | 'skills';
type Stats = components['schemas']['ManagedDiagnosticActivityStats'];
type Page = components['schemas']['ManagedDiagnosticActivityPage'];
type Metrics = components['schemas']['ManagedActivityMetrics'];

// 【補足】平均実行時間を「小数点以下 1 桁の ms」で文字列化する。合計とサンプル数は API 上
// 64 ビット整数を文字列で表している（JSON の number では精度が落ちるため）ので、BigInt で計算する。
// `0n` や `10n` は BigInt リテラル。BigInt の割り算は整数除算なので、10 倍してから割って小数 1 桁を得る。
function durationMean(total: string, samples: string): string {
  const count = BigInt(samples);
  if (count === 0n) return '—';
  const tenths = (BigInt(total) * 10n) / count;
  return `${tenths / 10n}.${tenths % 10n} ms`;
}

// 【補足】計測値（実行時間、モデルが提案した差分行数と実際に適用された差分行数）の合計表示。
// サンプル数が '0'（計測なし）の項目は「未計測」と表示する。
function MeasurementTotals({
  value,
  requested,
}: {
  value?: Metrics['measurements'];
  requested: number;
}) {
  const t = useManagedDiagnosticsText();
  return (
    <div className="col-span-full space-y-2 border-t pt-2">
      <p className="text-muted-foreground">{t('measurementMeaning')}</p>
      <p>
        {t('measurementCoverage')} ·{' '}
        {value
          ? `${t(value.availability === 'partial' ? 'partialState' : value.availability)} (${value.recorded}/${requested})`
          : t('not_recorded')}
      </p>
      <p>
        {t('executionDuration')} ·{' '}
        {value && value.executionDurationSamples !== '0'
          ? `${value.executionDurationMs} ms / ${value.executionDurationSamples} ${t('samples')}`
          : t('unmeasured')}
      </p>
      {value && value.executionDurationSamples !== '0' && (
        <p>
          {t('meanDuration')} ·{' '}
          {durationMean(
            value.executionDurationMs,
            value.executionDurationSamples,
          )}
        </p>
      )}
      {value && value.fileSamples !== '0' && (
        <>
          <p>
            {t('modelLines')} ·{' '}
            {value.modelDiffSamples !== '0'
              ? `+${value.modelLinesAdded} / −${value.modelLinesRemoved} (${value.modelDiffSamples} ${t('samples')})`
              : t('unmeasured')}
          </p>
          <p>
            {t('appliedLines')} ·{' '}
            {value.appliedDiffSamples !== '0'
              ? `+${value.appliedLinesAdded} / −${value.appliedLinesRemoved} (${value.appliedDiffSamples} ${t('samples')})`
              : t('unmeasured')}
          </p>
        </>
      )}
    </div>
  );
}

// 【補足】件数の内訳表示。要求数（requested）、許可判定（admission: allowed/denied/invalid/unknown）、
// 実行結果（execution: not_started/running/success/error/cancelled/unknown）を並べる。
// `as const` で配列を読み取り専用のリテラル型にし、value.admission[key] の key を型安全にしている。
function Counts({
  value,
  showMeasurements = false,
}: {
  value: Metrics;
  showMeasurements?: boolean;
}) {
  const t = useManagedDiagnosticsText();
  return (
    <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
      <div>
        <dt className="text-muted-foreground">{t('requested')}</dt>
        <dd>{value.requested.toLocaleString()}</dd>
      </div>
      {(['allowed', 'denied', 'invalid', 'unknown'] as const).map((key) => (
        <div key={key}>
          <dt className="text-muted-foreground">
            {t('admission')} · {t(key)}
          </dt>
          <dd>{value.admission[key].toLocaleString()}</dd>
        </div>
      ))}
      {(
        [
          'not_started',
          'running',
          'success',
          'error',
          'cancelled',
          'unknown',
        ] as const
      ).map((key) => (
        <div key={key}>
          <dt className="text-muted-foreground">
            {t('execution')} · {t(key)}
          </dt>
          <dd>{value.execution[key].toLocaleString()}</dd>
        </div>
      ))}
      {showMeasurements && (
        <MeasurementTotals
          value={value.measurements}
          requested={value.requested}
        />
      )}
    </dl>
  );
}

// 【補足】アクティビティ表示本体。主な状態:
// - owner: provider/sessionId/clientId/kind の組。これが変わったら古いページング・取得結果を捨てるための目印
//   （state に owner を一緒に保存し、参照が一致するときだけ採用する）。
// - paging.cursors: ページングカーソルの履歴スタック。末尾が現在ページ、「前へ」で末尾を取り除く。
// - frame: 取得結果（統計 stats・明細 page・エラー・読み込み中）。
// - refresh: 「更新」ボタンで増やし、effect を再実行させるためのカウンタ。
export function ManagedActivityView({
  provider,
  sessionId,
  clientId,
  kind,
  running,
}: {
  provider: ManagedDiagnosticsProvider;
  sessionId: string;
  clientId: string;
  kind: Kind;
  running: boolean;
}) {
  const t = useManagedDiagnosticsText();
  const owner = useMemo(
    () => ({ provider, sessionId, clientId, kind }),
    [provider, sessionId, clientId, kind],
  );
  const [paging, setPaging] = useState<{
    owner: object;
    cursors: Array<string | undefined>;
  }>();
  const cursors = paging?.owner === owner ? paging.cursors : [undefined];
  const cursor = cursors.at(-1);
  const [refresh, setRefresh] = useState(0);
  const [frame, setFrame] = useState<{
    owner: object;
    stats?: Stats;
    page?: Page;
    error?: boolean;
    loading?: boolean;
  }>();
  const current = frame?.owner === owner ? frame : undefined;
  // 【補足】取得処理。AbortController で、依存値が変わったりアンマウントされたら進行中の通信を中断する。
  // inFlight で同時実行を防ぎ（前回の取得が終わる前にタイマーが来ても重ねない）、
  // 応答の schemaVersion・sessionId・kind が要求と一致しなければ不整合としてエラー扱いにする。
  // ポーリングは 5 秒間隔だが、タブが非表示（document.visibilityState !== 'visible'）の間はスキップし、
  // 再び表示されたとき（visibilitychange）に即座に取得する。
  useEffect(() => {
    const abort = new AbortController();
    let inFlight = false;
    const read = async () => {
      if (inFlight || abort.signal.aborted) return;
      inFlight = true;
      setFrame((old) => ({
        ...(old?.owner === owner ? old : {}),
        owner,
        loading: true,
        error: false,
      }));
      try {
        if (!provider.getActivityStatistics || !provider.listActivity)
          throw new Error('Activity diagnostics unavailable');
        const options = { clientId, signal: abort.signal };
        const [stats, page] = await Promise.all([
          provider.getActivityStatistics(sessionId, options),
          provider.listActivity(sessionId, {
            ...options,
            kind,
            cursor,
            limit: 50,
          }),
        ]);
        if (
          stats.schemaVersion !== 1 ||
          page.schemaVersion !== 1 ||
          stats.sessionId !== sessionId ||
          page.sessionId !== sessionId ||
          page.kind !== kind
        )
          throw new Error('Activity identity mismatch');
        if (!abort.signal.aborted) setFrame({ owner, stats, page });
      } catch {
        if (!abort.signal.aborted) setFrame({ owner, error: true });
      } finally {
        inFlight = false;
      }
    };
    void read();
    const visibleRead = () => {
      if (document.visibilityState === 'visible') void read();
    };
    const timer = window.setInterval(visibleRead, 5_000);
    document.addEventListener('visibilitychange', visibleRead);
    return () => {
      abort.abort();
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibleRead);
    };
  }, [owner, provider, sessionId, clientId, kind, cursor, running, refresh]);
  const metrics = current?.stats?.statistics?.[kind];
  const statistics = current?.stats?.statistics;
  // 【補足】統計と明細の「カバレッジ不足理由」を Set で重複除去して結合し、下の reasonText() で文言に変換する。
  const reasons = [
    ...new Set([
      ...(current?.stats?.coverageReasons ?? []),
      ...(current?.page?.coverageReasons ?? []),
    ]),
  ];
  const reasonText = (reason: string) => {
    switch (reason) {
      case 'history_before_collection':
      case 'collection_start_missing':
      case 'request_outside_coverage':
        return t('sourceMissing');
      case 'file_path_unavailable':
        return t('pathMissing');
      case 'rebuilding':
        return t('rebuilding');
      case 'observations_omitted':
      case 'page_budget_exhausted':
        return t('detailPartial');
      case 'receipt_binding_missing':
      case 'conflicting_evidence':
        return t('outcomeUnknown');
      default:
        return t('partial');
    }
  };
  // 【補足】描画: 説明文 → 更新ボタン → 状態表示 → 集計（kind 別）→ バケット別内訳 → 明細一覧 → ページ送り。
  return (
    <section className="space-y-4" aria-busy={current?.loading ?? !current}>
      <p className="text-sm text-muted-foreground">{t('ownOnly')}</p>
      {kind === 'files' && (
        <p className="text-sm text-muted-foreground">{t('noImplicitFiles')}</p>
      )}
      {kind === 'skills' && (
        <p className="text-sm text-muted-foreground">{t('skillMeaning')}</p>
      )}
      <Button
        size="sm"
        variant="outline"
        onClick={() => setRefresh((n) => n + 1)}
      >
        {t('refresh')}
      </Button>
      {!current && <p role="status">{t('loading')}</p>}
      {current?.error && <p role="alert">{t('failed')}</p>}
      {current?.stats?.startedAt != null && (
        <p className="text-sm">
          {t('collectionStart')} ·{' '}
          {new Date(current.stats.startedAt).toLocaleString()}
        </p>
      )}
      {(current?.stats?.availability === 'partial' ||
        current?.page?.availability === 'partial') && (
        <p role="status" className="text-sm text-muted-foreground">
          {t('partial')}
        </p>
      )}
      {current?.stats?.availability === 'not_recorded' && (
        <p>{t('not_recorded')}</p>
      )}
      {reasons
        .filter((reason) => reason !== 'not_recorded')
        .map((reason) => (
          <p key={reason} className="text-sm text-muted-foreground">
            {reasonText(reason)}
          </p>
        ))}
      {metrics && kind !== 'skills' && (
        <Counts value={metrics} showMeasurements />
      )}
      {kind !== 'skills' && statistics?.measurementStartSequence && (
        <p className="text-sm text-muted-foreground">
          {t('measurementStart')} · {statistics.measurementStartSequence}
        </p>
      )}
      {kind === 'files' && statistics && (
        <div className="space-y-2">
          {(['read', 'write', 'edit'] as const).map((operation) => (
            <details key={operation} className="rounded-md border p-3">
              <summary>
                {t(operation)} ·{' '}
                {statistics.fileOperations[operation].requested}
              </summary>
              <Counts
                value={statistics.fileOperations[operation]}
                showMeasurements
              />
            </details>
          ))}
        </div>
      )}
      {kind === 'skills' && statistics && (
        <div className="space-y-4">
          <div>
            <h3 className="mb-2 font-medium">{t('skillLoads')}</h3>
            <Counts value={statistics.skillLoads} />
          </div>
          <div>
            <h3 className="mb-2 font-medium">{t('extension_command')}</h3>
            <Counts value={statistics.extensionCommands} />
          </div>
        </div>
      )}
      {statistics && (kind === 'tools' || kind === 'skills') && (
        <div className="space-y-2">
          {(kind === 'tools'
            ? statistics.toolBuckets
            : statistics.skillBuckets
          ).map((bucket) => (
            <details key={bucket.key} className="rounded-md border p-3">
              <summary className="cursor-pointer break-all">
                {bucket.name} · {bucket.metrics.requested}
                {bucket.resource && (
                  <>
                    {' '}
                    · {t(bucket.resource.resourceKind)} ·{' '}
                    {bucket.resource.pin.slice(0, 12)}
                  </>
                )}
              </summary>
              <div className="pt-3">
                <Counts value={bucket.metrics} />
              </div>
            </details>
          ))}
          {(kind === 'tools' ? statistics.otherTools : statistics.otherSkills)
            .requested > 0 && (
            <details className="rounded-md border p-3">
              <summary>
                {t(kind === 'tools' ? 'otherTools' : 'otherSkills')}
              </summary>
              <Counts
                value={
                  kind === 'tools'
                    ? statistics.otherTools
                    : statistics.otherSkills
                }
              />
            </details>
          )}
        </div>
      )}
      {current?.page?.items.map((item) => (
        <details
          key={item.invocationId}
          className="rounded-md border p-3 text-sm"
        >
          <summary className="cursor-pointer space-x-2 break-all">
            <span>
              {kind === 'files'
                ? (item.file?.path ?? t('pathMissing'))
                : kind === 'skills'
                  ? item.skill?.name
                  : item.toolName}
            </span>
            <Badge variant="secondary">{t(item.execution)}</Badge>
            {item.file && <span>{t(item.file.operation)}</span>}
            <span className="text-muted-foreground">
              {new Date(item.requestedAt).toLocaleString()}
            </span>
          </summary>
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 break-all">
            <dt>{t('admission')}</dt>
            <dd>{t(item.admission)}</dd>
            <dt>{t('execution')}</dt>
            <dd>{t(item.execution)}</dd>
            <dt>{t('delivery')}</dt>
            <dd>
              {t(item.delivery === 'partial' ? 'partialState' : item.delivery)}
            </dd>
            <dt>{t('capture')}</dt>
            <dd>
              {t(item.capture === 'partial' ? 'partialState' : item.capture)}
            </dd>
            {kind !== 'skills' && (
              <>
                <dt>{t('measurementCoverage')}</dt>
                <dd>
                  {item.measurements
                    ? t(
                        item.measurements.availability === 'partial'
                          ? 'partialState'
                          : item.measurements.availability,
                      )
                    : t('not_recorded')}
                </dd>
                <dt>{t('executionDuration')}</dt>
                <dd>
                  {item.measurements?.executionDurationMs != null
                    ? `${item.measurements.executionDurationMs} ms`
                    : t('unmeasured')}
                </dd>
                {item.measurements?.file &&
                  item.measurements.file.operation !== 'read' && (
                    <>
                      <dt>{t('fileChanges')}</dt>
                      <dd>{t(item.measurements.file.status)}</dd>
                      <dt>{t('modelLines')}</dt>
                      <dd>
                        {item.measurements.file.modelLinesAdded != null
                          ? `+${item.measurements.file.modelLinesAdded} / −${item.measurements.file.modelLinesRemoved}`
                          : t('unmeasured')}
                      </dd>
                      <dt>{t('appliedLines')}</dt>
                      <dd>
                        {item.measurements.file.appliedLinesAdded != null
                          ? `+${item.measurements.file.appliedLinesAdded} / −${item.measurements.file.appliedLinesRemoved}`
                          : t('unmeasured')}
                      </dd>
                    </>
                  )}
              </>
            )}
            {item.skill && (
              <>
                <dt>{t(item.skill.resourceKind)}</dt>
                <dd>
                  {item.skill.pin} · {t(item.skill.origin)} ·{' '}
                  {t(
                    item.skill.delivery === 'partial'
                      ? 'partialState'
                      : item.skill.delivery,
                  )}
                </dd>
              </>
            )}
            <dt>{t('sourceMessage')}</dt>
            <dd>{item.assistantMessageId}</dd>
            <dt>{t('invocation')}</dt>
            <dd>{item.invocationId}</dd>
            {item.taskId && (
              <>
                <dt>{t('task')}</dt>
                <dd>{item.taskId}</dd>
                {item.taskState && (
                  <>
                    <dt>{t('taskState')}</dt>
                    <dd>
                      {item.taskState} {item.taskRuntimeState}
                    </dd>
                  </>
                )}
              </>
            )}
          </dl>
        </details>
      ))}
      {current?.page &&
        current.page.availability !== 'not_recorded' &&
        current.page.items.length === 0 && <p>{t('empty')}</p>}
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={cursors.length <= 1 || current?.loading}
          onClick={() => setPaging({ owner, cursors: cursors.slice(0, -1) })}
        >
          {t('previous')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!current?.page?.hasMore || current.loading}
          onClick={() => {
            const next = current?.page?.nextCursor;
            if (next) setPaging({ owner, cursors: [...cursors, next] });
          }}
        >
          {t('next')}
        </Button>
      </div>
    </section>
  );
}

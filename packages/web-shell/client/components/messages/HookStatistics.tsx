// 【補足】このファイルの役割: アシスタントの 1 ターン（1 回のプロンプト処理）中に実行された
// フック（hooks: ツール実行前後などに走るユーザー定義スクリプト）の実行統計を、メッセージ行の
// 小さなアイコン（デスクトップ幅はアンカーアイコン＋ツールチップ、モバイル幅は「…」メニュー）として表示し、
// クリックで実行一覧ダイアログを開くコンポーネント群。
// 主な呼び出し元: ./AssistantMessage.tsx と ../MessageItem.tsx（hookTurn があるときに <HookStatistics turn=...>）。
// データ源: ./hook-statistics-context.ts の HookStatisticsContext（../../daemon/session/DaemonSessionProvider.tsx が
// Provider で供給。readPage() はデーモンの getSessionTurnHooksPage API を呼ぶ）と、
// ../../trajectory/trajectory-live-context.ts のライブスナップショット（ストリーミング中のフックイベント）。
// トランスクリプト用ビルドでは ./HookStatistics.transcript-stub.tsx（何も描画しない版）に差し替えられる。
import {
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AnchorIcon, ChevronRightIcon, MoreHorizontalIcon } from 'lucide-react';
import { summarizeHookExecutions } from '@qwen-code/qwen-code-core/telemetry/hook-lifecycle-contract.js';
import type {
  HookExecutionEntry,
  HookLifecycleSummary,
  HookTurnPage,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useTrajectoryLiveSnapshot } from '../../trajectory/trajectory-live-context';
import { DialogShell } from '../dialogs/DialogShell';
import { Button } from '../ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../ui/collapsible';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  HookStatisticsContext,
  type HookStatisticsSource,
  type HookStatisticsTurn,
} from './hook-statistics-context';

// 【補足】所要時間の表示整形。1 秒未満は "123 ms"、以上は "1.23 s"。
const duration = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;

// 【補足】公開エントリポイント。Context が無い（フック統計を供給しない画面）か、
// 現在の接続セッションと別セッションのターンなら何も描画しない（null）。
// 条件を満たす場合だけ、フック（Hooks）呼び出しを含む ResolvedHookStatistics に処理を委ねる
// （React のフックは条件分岐の中で呼べないため、早期 return の後に別コンポーネントへ分けている【推測】）。
export const HookStatistics = memo(function HookStatistics({
  turn,
}: {
  turn: HookStatisticsTurn;
}) {
  const source = useContext(HookStatisticsContext);
  if (!source || source.sessionId !== turn.sessionId) return null;
  return <ResolvedHookStatistics source={source} turn={turn} />;
});

// 【補足】表示対象ターンの「フック用 promptId」を解決し、そのターンのライブなフック実行エントリを集める。
// 手順:
//   1. ターンナビゲーションストアの索引ページから、recordId（履歴上のターン ID）または promptId で
//      ターンを探し、見つかれば historyPromptId を使う（再読み込み後の履歴ターン向け）。
//   2. 見つからなければ、ライブスナップショットの hookPromptIds（ストリーミング中の promptId →
//      フック側 promptId の対応表）から引く。
//   3. ライブの hooks.entries から同一セッション・同一 promptId のエントリだけを抽出する。
// promptId が決まらなければ何も描画しない。
function ResolvedHookStatistics({
  source,
  turn,
}: {
  source: HookStatisticsSource;
  turn: HookStatisticsTurn;
}) {
  // 【補足】useSyncExternalStore は React 外部のストア（ここではターンナビゲーションストア）を購読し、
  // 変化時に再描画させる React 18+ の標準フック。引数は subscribe・クライアント用 getSnapshot・
  // サーバー描画用 getSnapshot。
  const navigation = useSyncExternalStore(
    source.navigation.subscribe,
    source.navigation.getSnapshot,
    source.navigation.getSnapshot,
  );
  const live = useTrajectoryLiveSnapshot();
  const indexed =
    navigation.sessionId === turn.sessionId
      ? [...navigation.indexPages.values()]
          .flatMap((page) => page.turns)
          .find((entry) =>
            turn.recordId
              ? entry.turnId === turn.recordId
              : turn.promptId && entry.promptId === turn.promptId,
          )
      : undefined;
  const promptId =
    indexed?.historyPromptId ??
    (live.sessionId === turn.sessionId && turn.promptId
      ? live.hookPromptIds.get(turn.promptId)
      : undefined);
  const entries = useMemo(
    () =>
      [...live.hooks.entries.values()].filter(
        (entry) =>
          entry.event.sessionId === turn.sessionId &&
          entry.event.promptId === promptId,
      ),
    [live.hooks, turn.sessionId, promptId],
  );
  if (!promptId) return null;
  // 【補足】key にセッション ID と promptId を含めることで、対象ターンが変わったら
  // HookStatisticsEntry を作り直し、内部 state（取得済みページ等）を確実にリセットする。
  return (
    <HookStatisticsEntry
      key={`${turn.sessionId}:${promptId}`}
      source={source}
      promptId={promptId}
      entries={entries}
      liveStatus={live.status}
    />
  );
}

// 【補足】集計値（実行数・ブロック数・失敗数＝error+timeout・合計所要時間）を定義リスト（dl）で表示する。
// partial=true のときは「一部のデータのみ」という注記を出す（記録が欠けている場合）。
function HookSummary({
  summary,
  partial,
}: {
  summary: HookLifecycleSummary;
  partial: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="grid gap-1 text-xs">
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-4">
        <div className="flex items-baseline justify-between gap-1">
          <dt className="text-muted-foreground">{t('hooks.executions')}</dt>
          <dd className="font-medium">{summary.totalExecutions}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-1">
          <dt className="text-muted-foreground">{t('hooks.blocked')}</dt>
          <dd className="font-medium">{summary.counts.blocked}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-1">
          <dt className="text-muted-foreground">{t('hooks.unsuccessful')}</dt>
          <dd className="font-medium">
            {summary.counts.error + summary.counts.timeout}
          </dd>
        </div>
        <div className="flex items-baseline justify-between gap-1">
          <dt className="text-muted-foreground">{t('hooks.duration')}</dt>
          <dd className="font-medium">{duration(summary.durationMs)}</dd>
        </div>
      </dl>
      {partial && <p className="text-muted-foreground">{t('hooks.partial')}</p>}
    </div>
  );
}

// 【補足】アイコン・ツールチップ・ダイアログ起動を担う本体。サーバー側の集計（readPage で 1 件だけ取得した
// ページの summary）とライブ集計（summarizeHookExecutions(entries)）を突き合わせ、より信頼できる方を表示する。
function HookStatisticsEntry({
  source,
  promptId,
  entries,
  liveStatus,
}: {
  source: HookStatisticsSource;
  promptId: string;
  entries: HookExecutionEntry[];
  liveStatus: string;
}) {
  const { t } = useI18n();
  const [page, setPage] = useState<HookTurnPage>();
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [hover, setHover] = useState(false);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const moreTrigger = useRef<HTMLButtonElement>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  // 【補足】revision は最新の entries/liveStatus を常に保持する ref。interval のコールバックは
  // 作成時の値をクロージャで捕まえてしまうため、ref 経由で最新値を読む（React でよく使う回避策）。
  const revision = useRef({ entries, liveStatus });
  revision.current = { entries, liveStatus };
  // 【補足】サーバーの集計ページを 250ms 間隔でポーリングする副作用。
  //   - pending: リクエスト実行中は重ねて送らない（多重リクエスト防止）。
  //   - requested: 前回リクエスト時の entries/liveStatus。内容（要素の参照）が変わっていなければ再取得しない。
  //   - current: アンマウントや依存値変更後に古い応答で state を更新しないためのフラグ。
  // limit: 1 なので実行一覧ではなく summary と totalExecutions を主に得る目的。
  // refresh はダイアログを閉じたときに増やされ、この effect を再起動して最新化する。
  // クリーンアップ関数（return () => ...）で interval を止める。Java の Timer.cancel() に相当。
  useEffect(() => {
    let current = true;
    let pending = false;
    let requested: typeof revision.current | undefined;
    const update = () => {
      const latest = revision.current;
      if (
        pending ||
        (requested &&
          requested.liveStatus === latest.liveStatus &&
          requested.entries.length === latest.entries.length &&
          requested.entries.every(
            (entry, index) => entry === latest.entries[index],
          ))
      )
        return;
      pending = true;
      requested = latest;
      void source
        .readPage(promptId, { limit: 1 })
        .then((value) => {
          if (current) {
            setPage(value);
            setFailed(false);
          }
        })
        .catch(() => {
          if (current) setFailed(true);
        })
        .finally(() => {
          pending = false;
        });
    };
    update();
    const timer = setInterval(update, 250);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [source, promptId, refresh]);
  const liveSummary = useMemo(
    () => summarizeHookExecutions(entries),
    [entries],
  );
  // 【補足】表示に使う集計の選択:
  // ライブ接続中で、状態不明（unknown）のエントリが無く、ライブのエントリ数がサーバー集計の総数以上なら
  // ライブ集計（最も新しい）を使う。そうでなければサーバー集計を優先し、それも無ければライブ集計。
  const summary =
    liveStatus === 'live' &&
    !liveSummary.counts.unknown &&
    entries.length >= (page?.totalExecutions ?? 0)
      ? liveSummary
      : (page?.summary ?? liveSummary);
  // 【補足】フック実行が 0 件で、ダイアログも開いておらず、取得失敗も無ければアイコン自体を出さない。
  if (!summary.totalExecutions && !open && !failed) return null;
  // 【補足】mobile=true ならモバイル用「…」メニューから開いたことを記録し、閉じたときに
  // そのトリガーへフォーカスを戻す（キーボード/スクリーンリーダー利用者向けのフォーカス管理）。
  const showDialog = (mobile: boolean) => {
    setMobileOpen(mobile);
    setHover(false);
    setOpen(true);
  };
  // 【補足】閉じる時は refresh を増やして集計を再取得し、次の描画フレーム（requestAnimationFrame）で
  // 元のトリガーボタンにフォーカスを戻す（ダイアログの DOM が消えた後に実行するため）。
  const close = () => {
    setOpen(false);
    setRefresh((value) => value + 1);
    requestAnimationFrame(() =>
      (mobileOpen ? moreTrigger : trigger).current?.focus(),
    );
  };
  // 【補足】描画構造（Tailwind の sm: ブレークポイントで出し分け）:
  //   - sm 以上: アンカーアイコンのボタン＋ホバーでツールチップ（集計の要約 or 取得失敗表示）。
  //     ツールチップはダイアログ表示中は閉じる（open={hover && !open}）。
  //   - sm 未満: 「…」ドロップダウンメニューの項目からダイアログを開く。メニューが閉じるときの
  //     自動フォーカス復帰は、ダイアログを開いている場合は抑止する（onCloseAutoFocus で preventDefault）。
  //   - open のときだけ HookStatisticsDialog をマウントする。
  return (
    <>
      <span className="hidden sm:inline-flex">
        <TooltipProvider delayDuration={300} disableHoverableContent={false}>
          <Tooltip open={hover && !open} onOpenChange={setHover}>
            <TooltipTrigger asChild>
              <button
                ref={trigger}
                type="button"
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                aria-label={t('hooks.title')}
                onClick={() => showDialog(false)}
              >
                <AnchorIcon className="size-4" aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" className="block max-w-xs p-2">
              <p className="font-medium">{t('hooks.title')}</p>
              {summary.totalExecutions > 0 ? (
                <p className="mt-1 text-muted-foreground">
                  {t('hooks.compactSummary', {
                    executions: summary.totalExecutions,
                    blocked: summary.counts.blocked,
                    unsuccessful: summary.counts.error + summary.counts.timeout,
                    duration: duration(summary.durationMs),
                  })}
                </p>
              ) : (
                failed && (
                  <p role="alert" className="mt-1">
                    {t('hooks.loadFailed')}
                  </p>
                )
              )}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </span>
      <span className="inline-flex sm:hidden">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              ref={moreTrigger}
              type="button"
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
              aria-label={t('hooks.more')}
            >
              <MoreHorizontalIcon className="size-4" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            onCloseAutoFocus={(event) => {
              if (open) event.preventDefault();
            }}
          >
            <DropdownMenuItem onSelect={() => showDialog(true)}>
              <AnchorIcon className="size-4" />
              {t('hooks.title')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
      {open && (
        <HookStatisticsDialog
          source={source}
          promptId={promptId}
          onClose={close}
        />
      )}
    </>
  );
}

// 【補足】このターンのフック実行一覧をページング（50 件ずつ）で表示するダイアログ。
// 1 ページ目は effect で取得し、「さらに読み込む」で page.snapshot（取得開始時点のスナップショット ID）と
// nextStart を渡して続きを取得する。snapshot を固定することで、取得途中に新しい実行が増えても
// ページ境界がずれない設計と推測される。
function HookStatisticsDialog({
  source,
  promptId,
  onClose,
}: {
  source: HookStatisticsSource;
  promptId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [page, setPage] = useState<HookTurnPage>();
  const [rows, setRows] = useState<HookExecutionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  // 【補足】generation は「世代番号」。effect の再実行やアンマウントのたびに進め、
  // 非同期応答が返ったときに世代が一致する場合だけ state を更新する（古い応答による上書きの防止）。
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current;
    setLoading(true);
    setFailed(false);
    setPage(undefined);
    setRows([]);
    void source
      .readPage(promptId, { limit: 50 })
      .then((value) => {
        if (generation.current !== current) return;
        setPage(value);
        setRows(value.executions);
      })
      .catch(() => {
        if (generation.current === current) setFailed(true);
      })
      .finally(() => {
        if (generation.current === current) setLoading(false);
      });
    return () => {
      generation.current = current + 1;
    };
  }, [source, promptId]);
  // 【補足】次ページを読み込み、既存行の末尾に連結する。読み込み中や次ページが無い場合は何もしない。
  // 失敗時は failed を立て、ボタン文言が「再試行」に変わる。
  const loadMore = async () => {
    if (!page || page.nextStart === undefined || loading) return;
    const current = generation.current;
    setLoading(true);
    setFailed(false);
    try {
      const next = await source.readPage(promptId, {
        snapshot: page.snapshot,
        start: page.nextStart,
        limit: 50,
      });
      if (generation.current !== current) return;
      setPage(next);
      setRows((previous) => [...previous, ...next.executions]);
    } catch {
      if (generation.current === current) setFailed(true);
    } finally {
      if (generation.current === current) setLoading(false);
    }
  };
  // 【補足】aria-busy で読み込み中であることを支援技術に伝える。role="status"/"alert" は
  // スクリーンリーダーへの読み込み中/エラー通知。実行が 0 件ならカバレッジ種別
  // （recorded/unrecorded/partial/unsupported）に応じた説明文を表示する。
  return (
    <DialogShell
      title={t('hooks.title')}
      subtitle={t('hooks.thisTurn')}
      size="md"
      onClose={onClose}
      aria-busy={loading}
    >
      <div className="flex min-h-0 flex-col gap-2">
        {page?.summary && (
          <HookSummary
            summary={page.summary}
            partial={page.coverage === 'partial'}
          />
        )}
        {loading && (
          <p role="status" className="text-xs text-muted-foreground">
            {t('hooks.loading')}
          </p>
        )}
        {failed && (
          <p role="alert" className="text-sm text-destructive">
            {t('hooks.loadFailed')}
          </p>
        )}
        {page && !page.totalExecutions && (
          <p>{t(`hooks.coverage.${page.coverage}`)}</p>
        )}
        <div className="max-h-[70vh] min-h-0 overflow-y-auto">
          {rows.map((entry) => (
            <HookExecutionRow key={entry.event.executionId} entry={entry} />
          ))}
          {page?.nextStart !== undefined && (
            <Button
              className="mt-2"
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={() => void loadMore()}
            >
              {t(failed ? 'hooks.retry' : 'hooks.loadMore')}
            </Button>
          )}
        </div>
      </div>
    </DialogShell>
  );
}

// 【補足】フック実行 1 件分の行。折りたたみ（Collapsible）見出しに名前・イベント名・定義元・状態・所要時間、
// 展開部にフック種別・開始/終了時刻・終了コード等を表示する。
// event.phase は 'started' | 'dispatched' | 'ended' 等の判別可能なユニオン型（discriminated union）で、
// phase === 'ended' と判定したブロック内でだけ endedAt / durationMs に型安全にアクセスできる
// （TypeScript の型の絞り込み。Java の instanceof＋キャストを条件判定だけで済ませるイメージ）。
// 'dispatched' はフックをバックグラウンドに送り出し、最終結果を収集しない実行（i18n の hooks.dispatchHelp の文言より）。
function HookExecutionRow({ entry }: { entry: HookExecutionEntry }) {
  const { t, language } = useI18n();
  const { event } = entry;
  return (
    <Collapsible className="border-b">
      <CollapsibleTrigger className="group grid w-full grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-1.5 rounded px-1 py-1.5 text-left text-xs hover:bg-accent">
        <ChevronRightIcon
          className="size-4 group-data-[state=open]:rotate-90"
          aria-hidden="true"
        />
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 break-words">
          <span className="font-medium">{event.name}</span>
          <span className="text-muted-foreground">
            {event.eventName} · {t(`hooks.source.${event.source}`)}
          </span>
        </span>
        <span className="flex max-w-40 flex-wrap items-baseline justify-end gap-x-2 text-right">
          <span>{t(`hooks.status.${entry.status}`)}</span>
          <span className="text-muted-foreground">
            {event.phase === 'ended' ? duration(event.durationMs) : '—'}
          </span>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="grid gap-x-4 gap-y-1 break-words px-6 pb-2 text-xs text-muted-foreground sm:grid-cols-2">
        <p>
          {t('hooks.type')}: {event.hookType}
        </p>
        <p>
          {t('hooks.started')}:{' '}
          {new Date(event.startedAt).toLocaleString(language)}
        </p>
        {event.phase === 'ended' && (
          <>
            <p>
              {t('hooks.ended')}:{' '}
              {new Date(event.endedAt).toLocaleString(language)}
            </p>
            {event.exitCode !== undefined && (
              <p>
                {t('hooks.exitCode')}: {event.exitCode}
              </p>
            )}
          </>
        )}
        {event.phase === 'dispatched' && (
          <p className="sm:col-span-2">
            {t('hooks.dispatchDuration')}: {duration(event.dispatchDurationMs)}.{' '}
            {t('hooks.dispatchHelp')}
          </p>
        )}
        {entry.status === 'unknown' && (
          <p className="sm:col-span-2">{t('hooks.unknownHelp')}</p>
        )}
        {entry.conflicted && (
          <p className="sm:col-span-2">{t('hooks.partial')}</p>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

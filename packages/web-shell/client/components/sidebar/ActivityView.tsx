// 【補足】このファイルの役割: サイドバーの「アクティビティ」ビュー。ユーザーの対応が必要なセッション
// （入力待ち・承認待ち・エラー・未読など）を「優先」セクションに、ピン留めを「ピン留め」セクションに、
// それ以外の最近のセッションを日付ごとに並べ、既読化・一括アーカイブ・元に戻す（undo）を提供する。
// - WebShellSidebar.tsx が ActivityView / useActivityOperations / readActivityPreferences /
//   ACTIVITY_PREFERENCES_EVENT を利用する。
// - どのセッションをどのセクションに入れるか、並び順の「スナップショット」は activity-model.ts が担当する。
//   スナップショットはビューを開いた時点の優先順位を固定し、閲覧中に行が勝手に並び替わらないようにする仕組み。
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { EllipsisVerticalIcon, RotateCcwIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { DialogShell } from '../dialogs/DialogShell';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  activityRecency,
  clearReadActivitySnapshot,
  DEFAULT_ACTIVITY_PREFERENCES,
  isActivityUnread,
  openActivitySnapshot,
  selectActivitySections,
  updateActivitySnapshot,
  type ActivityEntry,
  type ActivityPreferences,
} from './activity-model';
import { SidebarSectionHeader } from './SidebarSectionHeader';
import { hasLiveWork } from '../../session-catalog/session-live-work';
import sidebarStyles from './WebShellSidebar.module.css';

// 【補足】表示オプション（優先/ピン留め/スケジュール済みセクションの表示有無）を保存する localStorage のキーと、
// 変更を同一ウィンドウ内の他コンポーネント（WebShellSidebar.tsx）へ知らせるためのカスタムイベント名。
// localStorage の標準 'storage' イベントは「他のタブ」での変更しか通知しないため、自前のイベントが必要になる。
const PREFERENCES_KEY = 'qwen-code-activity-options-v1';
export const ACTIVITY_PREFERENCES_EVENT =
  'qwen-code-activity-preferences-changed';

// 【補足】localStorage から表示オプションを読み込む。JSON.parse の結果は unknown 型として受け、
// `'priority' in value` や typeof による型ガード（型の絞り込み）で形を検証してから使う。
// 形が合わない・読み込めない場合は既定値のコピーを返す（スプレッドでコピーし、既定値オブジェクトの改変を防ぐ）。
export function readActivityPreferences(): ActivityPreferences {
  try {
    const value: unknown = JSON.parse(
      localStorage.getItem(PREFERENCES_KEY) ?? 'null',
    );
    if (
      value &&
      typeof value === 'object' &&
      'priority' in value &&
      typeof value.priority === 'boolean' &&
      'pinned' in value &&
      typeof value.pinned === 'boolean' &&
      'scheduled' in value &&
      typeof value.scheduled === 'boolean'
    )
      return {
        priority: value.priority,
        pinned: value.pinned,
        scheduled: value.scheduled,
      };
  } catch {
    /* Storage is optional in embedded hosts. */
    // 埋め込み先のホストではストレージが使えない場合がある（使えなくても動作を続ける）。
  }
  return { ...DEFAULT_ACTIVITY_PREFERENCES };
}

// 【補足】一括操作の状態。undo: 直前のアーカイブを元に戻すための対象と、その時点の優先順キー。
// pending: 操作実行中フラグ（二重実行防止）。result: 結果メッセージ（「N 件成功 / M 件失敗」など）。
interface ActivityOperationState {
  undo?: { entries: ActivityEntry[]; priorityKeys: string[] };
  pending: boolean;
  result?: string;
}

// 【補足】一括操作の状態を保持するカスタムフック。WebShellSidebar.tsx がホスト/ワークスペースの組み合わせを
// scope として呼び出し、ActivityView に operations として渡す（ビューを閉じても状態が残るよう親側で保持する）。
// 仕組み:
// - scope が変わると initial（新しい所有者オブジェクト）が作り直される。保存済み状態の owner が
//   現在の initial と異なれば、古い scope の状態は無視して初期状態を返す。
// - update() は、非同期処理の完了時点で scope が既に変わっていたら（currentOwner が別物なら）更新を捨てる。
//   これにより、別ホスト/ワークスペースに切り替えた後に古い操作結果が表示されるのを防ぐ。
// - change が同じ state を返したときは previous をそのまま返し、不要な再描画を避ける。
export function useActivityOperations(scope: string) {
  const initial = useMemo(() => {
    const state: ActivityOperationState = { pending: false };
    return { scope, state };
  }, [scope]);
  const [stored, setStored] = useState({
    owner: initial,
    state: initial.state,
  });
  const currentOwner = useRef(initial);
  currentOwner.current = initial;
  const update = useCallback(
    (change: (state: ActivityOperationState) => ActivityOperationState) => {
      if (currentOwner.current !== initial) return;
      setStored((previous) => {
        if (currentOwner.current !== initial) return previous;
        const current =
          previous.owner === initial ? previous.state : initial.state;
        const next = change(current);
        if (previous.owner === initial && next === current) return previous;
        return {
          owner: initial,
          state: next,
        };
      });
    },
    [initial],
  );
  return {
    state: stored.owner === initial ? stored.state : initial.state,
    update,
  };
}

// 【補足】ActivityView の props。データ取得・アーカイブ等の実処理はすべて親（WebShellSidebar.tsx）から
// コールバックで受け取り、このコンポーネントは表示と操作の組み立てに専念する。
// - renderSession: 各セッション行の描画（preview は最新メッセージの抜粋）。
// - onArchive / onUndo: 成功したエントリと失敗件数を返す（部分成功があり得るため）。
// - loadPreview: 行ごとのプレビュー文字列を非同期に取得する。
// - ReturnType<typeof useActivityOperations>: フックの戻り値の型をそのまま再利用する TypeScript の型演算。
export interface ActivityViewProps {
  operations: ReturnType<typeof useActivityOperations>;
  entries: ActivityEntry[];
  loading: boolean;
  unavailable: boolean;
  hasMore: boolean;
  onLoadMore: () => void | Promise<void>;
  onRetry: () => void;
  renderSession: (entry: ActivityEntry, preview?: string) => ReactNode;
  onMarkRead: (entries: ActivityEntry[]) => Promise<void>;
  onArchive: (
    entries: ActivityEntry[],
  ) => Promise<{ succeeded: ActivityEntry[]; failed: number }>;
  onUndo: (
    entries: ActivityEntry[],
  ) => Promise<{ succeeded: ActivityEntry[]; failed: number }>;
  loadPreview: (entry: ActivityEntry) => Promise<string | undefined>;
  canArchive: boolean;
  pinnedExpanded: boolean;
  onPinnedExpandedChange: (expanded: boolean) => void;
}

// 【補足】アクティビティの 1 行。セッション行を描画しつつ、プレビューを非同期に読み込む。
// - entry.key・アクティビティ時刻（stamp）・retry が変わると再取得する。entry 本体は ref 経由で参照し、
//   オブジェクトの参照が変わっただけでは再取得しない。
// - cancelled フラグで、行の切り替え/アンマウント後に届いた古い結果を捨てる。
// - プレビューは最大 600 文字。[...text] でコードポイント単位に分割してから切るため、
//   絵文字などのサロゲートペアを途中で切らない。
// - 取得失敗時は「再試行」ボタンを出す。
function ActivityRow({
  entry,
  renderSession,
  loadPreview,
}: {
  entry: ActivityEntry;
  renderSession: ActivityViewProps['renderSession'];
  loadPreview: ActivityViewProps['loadPreview'];
}) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const entryRef = useRef(entry);
  entryRef.current = entry;
  const stamp = activityRecency(entry);
  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    setPreview(undefined);
    void loadPreview(entryRef.current)
      .then((text) => {
        if (!cancelled)
          setPreview(text ? [...text].slice(0, 600).join('') : undefined);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [entry.key, stamp, loadPreview, retry]);
  return (
    <div className="contents" data-activity-key={entry.key}>
      {renderSession(entry, preview)}
      {failed && (
        <button
          type="button"
          className={sidebarStyles.retry}
          onClick={() => setRetry((value) => value + 1)}
        >
          {t('activity.previewFailed')} · {t('activity.previewRetry')}
        </button>
      )}
    </div>
  );
}

// 【補足】アクティビティビュー本体。主な状態:
// - preferences: 表示オプション。snapshot: 優先順の固定スナップショット（activity-model.ts）。
// - budget: 表示する最大行数（「さらに表示」で 10 件ずつ増える）。
// - suppressed: アーカイブ成功直後に、親の一覧更新を待たず即座に非表示にするキーの集合（楽観的更新）。
// - restored: undo で復元したが、まだ親の一覧（entries）に現れていないエントリを一時的に補うリスト。
// - confirmation: アーカイブ確認ダイアログの対象（null なら非表示）。
export function ActivityView({
  operations,
  entries,
  loading,
  unavailable,
  hasMore,
  onLoadMore,
  onRetry,
  renderSession,
  onMarkRead,
  onArchive,
  onUndo,
  loadPreview,
  canArchive,
  pinnedExpanded,
  onPinnedExpandedChange,
}: ActivityViewProps) {
  const { t, language } = useI18n();
  const [preferences, setPreferences] = useState(readActivityPreferences);
  const [snapshot, setSnapshot] = useState(() =>
    openActivitySnapshot(entries, preferences),
  );
  const [budget, setBudget] = useState(10);
  const [priorityExpanded, setPriorityExpanded] = useState(true);
  const { state, update } = operations;
  const { undo, pending, result } = state;
  const [suppressed, setSuppressed] = useState<Set<string>>(() => new Set());
  const [restored, setRestored] = useState<ActivityEntry[]>([]);
  const effectiveEntries = useMemo(() => {
    const observed = new Set(entries.map((entry) => entry.key));
    return [
      ...entries,
      ...restored.filter((entry) => !observed.has(entry.key)),
    ];
  }, [entries, restored]);
  const [confirmation, setConfirmation] = useState<ActivityEntry[] | null>(
    null,
  );
  // 【補足】アンマウント後に非同期処理の完了で setState しないためのマウント状態フラグ。
  // （update() は親側の状態なのでアンマウント後も更新してよいが、ローカル状態は更新しない）
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // 【補足】一覧や設定が変わったら、既存の優先順を保ちつつ新しいエントリを末尾に追加する形でスナップショットを更新する。
  useEffect(() => {
    setSnapshot((previous) =>
      updateActivitySnapshot(previous, effectiveEntries, preferences),
    );
  }, [effectiveEntries, preferences]);
  // 【補足】親の一覧に現れた復元済みエントリは restored から外す（二重表示防止）。変化が無ければ同じ配列を返す。
  useEffect(() => {
    setRestored((previous) => {
      const observed = new Set(entries.map((entry) => entry.key));
      const next = previous.filter((entry) => !observed.has(entry.key));
      return next.length === previous.length ? previous : next;
    });
  }, [entries]);
  // 【補足】表示オプションが変わるたびに localStorage へ保存し、カスタムイベントで WebShellSidebar.tsx に通知する。
  useEffect(() => {
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {
      /* Storage is optional in embedded hosts. */
      // 埋め込み先のホストではストレージが使えない場合がある。
    }
    window.dispatchEvent(new Event(ACTIVITY_PREFERENCES_EVENT));
  }, [preferences]);
  const sections = useMemo(
    () =>
      selectActivitySections(
        snapshot,
        effectiveEntries.filter((entry) => !suppressed.has(entry.key)),
        preferences,
      ),
    [effectiveEntries, preferences, snapshot, suppressed],
  );
  // 【補足】表示グループの組み立て:
  // 1. 優先（設定が有効なら）→ ピン留め（設定が有効なら）→ 日付ごとの最近のセッション（今日/昨日/曜日付き日付）。
  //    「今日」の判定はスナップショットを開いた時刻（activatedAt）基準。
  // 2. 何も無ければ空の「今日」グループを 1 つ置く（見出しとオプションメニューを必ず表示するため）。
  // 3. 展開中のグループに上から順に budget 行を配分する（remaining を減らしながら slice）。
  // 4. 表示しきれない行があるか、親にまだ未読込のページがあれば「さらに表示」を出す（more）。
  let remaining = budget;
  const allGroups = [
    ...(preferences.priority
      ? [
          {
            id: 'priority',
            label: t('activity.priority'),
            entries: sections.priority,
            expanded: priorityExpanded,
            onToggle: () => setPriorityExpanded((expanded) => !expanded),
          },
        ]
      : []),
    ...(preferences.pinned
      ? [
          {
            id: 'pinned',
            label: t('activity.pinned'),
            entries: sections.pinned,
            expanded: pinnedExpanded,
            onToggle: () => onPinnedExpandedChange(!pinnedExpanded),
          },
        ]
      : []),
    ...sections.recent.map((group) => {
      const today = new Date(snapshot.activatedAt);
      today.setHours(0, 0, 0, 0);
      const yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      const label =
        group.dayStart === today.getTime()
          ? t('activity.today')
          : group.dayStart === yesterday.getTime()
            ? t('activity.yesterday')
            : new Date(group.dayStart).toLocaleDateString(language, {
                weekday: 'long',
                month: 'short',
                day: 'numeric',
              });
      return {
        id: String(group.dayStart),
        label,
        entries: group.entries,
        expanded: true,
        onToggle: undefined,
      };
    }),
  ];
  if (allGroups.length === 0)
    allGroups.push({
      id: 'recent',
      label: t('activity.today'),
      entries: [],
      expanded: true,
      onToggle: undefined,
    });
  const groups = allGroups.map((group) => {
    const visible = group.expanded ? group.entries.slice(0, remaining) : [];
    remaining -= visible.length;
    return { ...group, entries: visible };
  });
  const more =
    hasMore ||
    allGroups.reduce(
      (sum, group) => sum + (group.expanded ? group.entries.length : 0),
      0,
    ) > budget;
  const unread = sections.priority.filter(isActivityUnread);
  // 【補足】一括操作の共通ラッパー。実行中なら何もしない（二重実行防止）、開始時に pending を立て、
  // 例外時は失敗メッセージを設定し、finally で必ず pending を下ろす。
  const execute = async (action: () => Promise<void>) => {
    if (pending) return;
    update((previous) => ({ ...previous, pending: true, result: undefined }));
    try {
      await action();
    } catch {
      update((previous) => ({
        ...previous,
        result: t('activity.actionFailed'),
      }));
    } finally {
      update((previous) => ({ ...previous, pending: false }));
    }
  };
  // 【補足】確認ダイアログで承認された「優先」セクションのセッションを一括アーカイブする。
  // 成功分は undo 用に、実行前の優先順キーと一緒に記録し、画面上は suppressed で即座に隠す。
  const archive = () => {
    const targets = confirmation;
    if (!targets) return;
    const priorityKeys = snapshot.priorityKeys;
    setConfirmation(null);
    void execute(async () => {
      const response = await onArchive(targets);
      update((previous) => ({
        ...previous,
        undo: response.succeeded.length
          ? { entries: response.succeeded, priorityKeys }
          : previous.undo,
        result: t('activity.result', {
          succeeded: response.succeeded.length,
          failed: response.failed,
        }),
      }));
      if (!mounted.current) return;
      setSuppressed(
        (previous) =>
          new Set([
            ...previous,
            ...response.succeeded.map((entry) => entry.key),
          ]),
      );
      setRestored((previous) =>
        previous.filter(
          (entry) => !response.succeeded.some((item) => item.key === entry.key),
        ),
      );
    });
  };
  // 【補足】先頭グループの見出し直下に出す通知群（取得失敗とリトライ、読み込み中、操作結果、元に戻すボタン）。
  // 元に戻す（undo）の流れ:
  // 1. onUndo で復元を依頼し、成功したキーの集合を作る。失敗分だけを undo に残す（再試行できるように）。
  // 2. 成功分は isArchived: false にして restored に入れ、親の一覧に反映されるまで表示を補う。
  // 3. suppressed から外し、アーカイブ前の優先順キーを先頭に戻したうえで重複を Set で除去する。
  const notices = (
    <>
      {unavailable && (
        <div className={sidebarStyles.notice} role="alert">
          {t('activity.unavailable')}{' '}
          <button type="button" className="underline" onClick={onRetry}>
            {t('activity.retry')}
          </button>
        </div>
      )}
      {loading && (
        <p className={sidebarStyles.notice} role="status">
          {t('activity.loading')}
        </p>
      )}
      {result && (
        <p className={sidebarStyles.notice} role="status">
          {result}
        </p>
      )}
      {undo && (
        <Button
          variant="ghost"
          size="sm"
          disabled={pending}
          onClick={() =>
            void execute(async () => {
              const response = await onUndo(undo.entries);
              const succeeded = new Set(
                response.succeeded.map((entry) => entry.key),
              );
              const failed = undo.entries.filter(
                (entry) => !succeeded.has(entry.key),
              );
              update((previous) => ({
                ...previous,
                undo: failed.length ? { ...undo, entries: failed } : undefined,
                result: t('activity.result', {
                  succeeded: response.succeeded.length,
                  failed: response.failed,
                }),
              }));
              if (!mounted.current) return;
              setRestored((previous) => [
                ...previous.filter((entry) => !succeeded.has(entry.key)),
                ...response.succeeded.map((entry) => ({
                  ...entry,
                  session: { ...entry.session, isArchived: false },
                })),
              ]);
              setSuppressed(
                (previous) =>
                  new Set([...previous].filter((key) => !succeeded.has(key))),
              );
              setSnapshot((previous) => ({
                ...previous,
                priorityKeys: [
                  ...new Set([
                    ...undo.priorityKeys.filter(
                      (key) =>
                        succeeded.has(key) ||
                        previous.priorityKeys.includes(key),
                    ),
                    ...previous.priorityKeys,
                  ]),
                ],
              }));
            })
          }
        >
          {t('activity.undo')}
        </Button>
      )}
    </>
  );
  // 【補足】先頭グループの見出し右側に置く「…」ボタン（ドロップダウンのトリガー）。
  // DropdownMenu 全体をセクションの外側で包んでいるため、トリガーとメニュー本体を離れた位置に置ける。
  const optionsMenu = (
    <DropdownMenuTrigger asChild>
      <button
        type="button"
        className={sidebarStyles.workspaceHeaderAction}
        aria-label={t('activity.options')}
        title={t('activity.options')}
      >
        <EllipsisVerticalIcon size={16} strokeWidth={1.2} />
      </button>
    </DropdownMenuTrigger>
  );
  // 【補足】描画構成:
  // - 各グループは「行がある / 優先 / ピン留め / 先頭」のいずれかなら見出し付きで表示する。
  // - 「さらに表示」: budget を 10 増やし、親に未取得ページがあれば onLoadMore で追加取得する。
  //   onLoadMore は同期・非同期どちらでもよいよう Promise.resolve() で包んでから catch する。
  // - アーカイブ確認ダイアログ: 実行中の処理があるセッション（hasLiveWork）を含む場合は「停止してアーカイブ」と警告する。
  // - オプションメニュー: 表示オプションのリセット（既定値と異なる場合のみ表示。リセット後は最初のチェック項目へ
  //   フォーカスを移す）、各セクションの表示切り替え、優先セクションの一括既読、既読のクリア、一括アーカイブ。
  return (
    <DropdownMenu>
      <section
        className="contents"
        data-web-shell-activity
        aria-label={t('activity.title')}
      >
        {groups.map((group, index) =>
          group.entries.length > 0 ||
          group.id === 'priority' ||
          group.id === 'pinned' ||
          index === 0 ? (
            <section
              key={group.id}
              className="contents"
              aria-label={group.label}
              data-activity-section={
                group.id === 'priority' || group.id === 'pinned'
                  ? group.id
                  : 'recent'
              }
            >
              <SidebarSectionHeader
                label={group.label}
                expanded={group.onToggle ? group.expanded : undefined}
                onToggle={group.onToggle}
                action={index === 0 ? optionsMenu : undefined}
              />
              {index === 0 && notices}
              {group.expanded && (
                <div className={sidebarStyles.pinnedSessionList}>
                  {group.entries.map((entry) => (
                    <ActivityRow
                      key={entry.key}
                      entry={entry}
                      renderSession={renderSession}
                      loadPreview={loadPreview}
                    />
                  ))}
                  {group.id === 'priority' &&
                    group.entries.length === 0 &&
                    !loading &&
                    !unavailable && (
                      <p className={sidebarStyles.notice}>
                        {t('activity.empty')}
                      </p>
                    )}
                </div>
              )}
            </section>
          ) : null,
        )}
        {!preferences.priority &&
          allGroups.every((group) => group.entries.length === 0) &&
          !loading &&
          !unavailable && (
            <p className={sidebarStyles.notice}>{t('activity.recentEmpty')}</p>
          )}
        {more && (
          <button
            type="button"
            className={sidebarStyles.showAllSessions}
            disabled={loading}
            onClick={() => {
              setBudget((value) => value + 10);
              if (hasMore)
                void Promise.resolve(onLoadMore()).catch(() =>
                  update((previous) => ({
                    ...previous,
                    result: t('activity.actionFailed'),
                  })),
                );
            }}
          >
            {t('activity.more')}
          </button>
        )}
        {confirmation && (
          <DialogShell
            title={t('activity.archiveTitle')}
            size="sm"
            onClose={() => setConfirmation(null)}
          >
            <p>
              {t('activity.archiveDescription', { count: confirmation.length })}
            </p>
            {confirmation.some((entry) => hasLiveWork(entry.session)) && (
              <p>{t('activity.archiveRunning')}</p>
            )}
            <div className={sidebarStyles.confirmActions}>
              <Button variant="outline" onClick={() => setConfirmation(null)}>
                {t('activity.cancel')}
              </Button>
              <Button onClick={archive}>
                {t(
                  confirmation.some((entry) => hasLiveWork(entry.session))
                    ? 'activity.confirmStopArchive'
                    : 'activity.confirmArchive',
                )}
              </Button>
            </div>
          </DialogShell>
        )}
        <DropdownMenuContent align="end" className="w-auto min-w-40">
          <div className="flex items-center justify-between">
            <DropdownMenuLabel>{t('activity.display')}</DropdownMenuLabel>
            {Object.keys(DEFAULT_ACTIVITY_PREFERENCES).some(
              (key) =>
                preferences[key as keyof ActivityPreferences] !==
                DEFAULT_ACTIVITY_PREFERENCES[key as keyof ActivityPreferences],
            ) && (
              <DropdownMenuItem
                className="ml-auto size-7 justify-center p-0"
                aria-label={t('activity.reset')}
                title={t('activity.reset')}
                onSelect={(event) => {
                  event.preventDefault();
                  setPreferences({ ...DEFAULT_ACTIVITY_PREFERENCES });
                  setSnapshot(
                    openActivitySnapshot(
                      effectiveEntries,
                      DEFAULT_ACTIVITY_PREFERENCES,
                      snapshot.activatedAt,
                    ),
                  );
                  if (event.target instanceof HTMLElement)
                    event.target
                      .closest('[role="menu"]')
                      ?.querySelector<HTMLElement>('[role="menuitemcheckbox"]')
                      ?.focus();
                }}
              >
                <RotateCcwIcon size={16} />
              </DropdownMenuItem>
            )}
          </div>
          {(['priority', 'pinned', 'scheduled'] as const).map((key) => (
            <DropdownMenuCheckboxItem
              key={key}
              checked={preferences[key]}
              onCheckedChange={(checked) =>
                setPreferences((previous) => ({
                  ...previous,
                  [key]: checked === true,
                }))
              }
            >
              {t(
                key === 'priority'
                  ? 'activity.priorityOption'
                  : `activity.${key}`,
              )}
            </DropdownMenuCheckboxItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={pending || unread.length === 0}
            onSelect={() =>
              void execute(async () => {
                await onMarkRead(unread);
                update((previous) => ({
                  ...previous,
                  result: t('activity.readDone'),
                }));
              })
            }
          >
            {t('activity.markRead')}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={pending}
            onSelect={() =>
              setSnapshot(
                clearReadActivitySnapshot(
                  snapshot,
                  effectiveEntries,
                  preferences,
                ),
              )
            }
          >
            {t('activity.clearRead')}
          </DropdownMenuItem>
          {canArchive && (
            <DropdownMenuItem
              disabled={pending || sections.priority.length === 0}
              onSelect={() => setConfirmation([...sections.priority])}
            >
              {t('activity.archive')}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </section>
    </DropdownMenu>
  );
}

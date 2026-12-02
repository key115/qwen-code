// 【補足】このファイルの役割: サイドバーの「アクティビティ」表示で、セッションを日付グループ
// （今日 / 今週 / 過去 30 日 / それ以前）に分けて一覧表示するコンポーネントと、そのグルーピング関数。
// - WebShellSidebar.tsx が ActivityDateSessions を描画する。各セッション行の描画自体は renderSession で親に委譲。
// - 各グループの折りたたみ・「さらに表示」は SessionGroupSection.tsx が担当する。
// - ActivityEntry やアクティビティ時刻（activityRecency）は activity-model.ts で定義されている。
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '../../constants/sessions';
import { useI18n } from '../../i18n';
import { activityRecency, type ActivityEntry } from './activity-model';
import { SessionGroupSection } from './SessionGroupSection';
import type { SessionSort } from './SessionSortMenu';
import styles from './WebShellSidebar.module.css';

export type ActivityDateGroupId = 'today' | 'thisWeek' | 'last30Days' | 'older';

// 【補足】グループの表示順。readonly 配列は Java の不変リストに近く、push 等の変更操作がコンパイルエラーになる。
const GROUP_IDS: readonly ActivityDateGroupId[] = [
  'today',
  'thisWeek',
  'last30Days',
  'older',
];

// 【補足】並べ替えキーとなる時刻（ミリ秒）を返す。'updatedAt' なら更新/作成時刻の新しい方、
// それ以外（最後のユーザー入力時刻順）では lastUserPromptAt。未設定・不正値は最小値にして末尾に回す。
function sortTime(entry: ActivityEntry, sortBy: SessionSort): number {
  if (sortBy === 'updatedAt') return activityRecency(entry);
  const value = Date.parse(entry.session.lastUserPromptAt ?? '');
  return Number.isFinite(value) ? value : Number.MIN_SAFE_INTEGER;
}

// 【補足】ローカルタイムゾーンでの「その日の 0 時 0 分」のエポックミリ秒を返す。
function localDayStart(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

// 【補足】ローカル日付（年月日）だけを比較用の数値に変換する。ローカルの年月日を UTC として数値化することで、
// 夏時間（DST）などで 1 日の長さが 24 時間でない日でも「日付の大小比較」が正しく行える。
function localDateKey(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

// 【補足】セッションを日付グループに振り分ける。
// 1. 今日・今週の開始日（月曜始まり: (getDay()+6)%7 で月曜からの経過日数を求める）・30 日前の開始日を求める。
// 2. sortBy に従って新しい順に並べる（同時刻ならキー文字列で安定化）。
// 3. 各エントリのアクティビティ日付（並び順の基準とは別に activityRecency）でグループを決める。
// 4. GROUP_IDS の順で、空でないグループだけを返す。
// now を引数にしているのはテスト容易性と、日付変更時の再計算（下の dayStart）のため。
export function groupActivityDateSessions(
  entries: readonly ActivityEntry[],
  sortBy: SessionSort,
  now = Date.now(),
): Array<{ id: ActivityDateGroupId; entries: ActivityEntry[] }> {
  const todayKey = localDateKey(new Date(now));
  const weekStart = new Date(localDayStart(now));
  weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
  weekStart.setHours(0, 0, 0, 0);
  const weekStartKey = localDateKey(weekStart);
  const last30Start = new Date(localDayStart(now));
  last30Start.setDate(last30Start.getDate() - 29);
  last30Start.setHours(0, 0, 0, 0);
  const last30StartKey = localDateKey(last30Start);
  const groups = new Map<ActivityDateGroupId, ActivityEntry[]>();
  const sorted = [...entries].sort(
    (a, b) =>
      sortTime(b, sortBy) - sortTime(a, sortBy) || a.key.localeCompare(b.key),
  );
  for (const entry of sorted) {
    const activityKey = localDateKey(new Date(activityRecency(entry)));
    const id =
      activityKey >= todayKey
        ? 'today'
        : activityKey >= weekStartKey
          ? 'thisWeek'
          : activityKey >= last30StartKey
            ? 'last30Days'
            : 'older';
    const group = groups.get(id) ?? [];
    group.push(entry);
    groups.set(id, group);
  }
  return GROUP_IDS.flatMap((id) => {
    const group = groups.get(id);
    return group ? [{ id, entries: group }] : [];
  });
}

interface ActivityDateSessionsProps {
  entries: readonly ActivityEntry[];
  sortBy: SessionSort;
  loading: boolean;
  unavailable: boolean;
  hasMore: boolean;
  onRetry: () => void;
  renderSession: (entry: ActivityEntry) => ReactNode;
  editingSessionIdentity?: string | null;
  sessionIdentity: (session: DaemonSessionSummary) => string;
}

export function ActivityDateSessions({
  entries,
  sortBy,
  loading,
  unavailable,
  hasMore,
  onRetry,
  renderSession,
  editingSessionIdentity = null,
  sessionIdentity,
}: ActivityDateSessionsProps) {
  const { t } = useI18n();
  // 【補足】collapsed: 折りたたまれているグループ ID の集合。
  // dayStart: 今日の 0 時。日付が変わったらグループ分け（「今日」等）をやり直すために状態として持つ。
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [dayStart, setDayStart] = useState(() => localDayStart(Date.now()));
  // 【補足】次の 0 時ちょうどに dayStart を更新するタイマーを張る。更新されると effect が再実行され、
  // 翌日分のタイマーが張り直される。cleanup で前のタイマーを解除してリークを防ぐ。
  useEffect(() => {
    const nextDay = new Date(dayStart);
    nextDay.setDate(nextDay.getDate() + 1);
    nextDay.setHours(0, 0, 0, 0);
    const timer = setTimeout(
      () => setDayStart(localDayStart(Date.now())),
      Math.max(0, nextDay.getTime() - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [dayStart]);
  const groups = useMemo(
    () => groupActivityDateSessions(entries, sortBy, dayStart),
    [dayStart, entries, sortBy],
  );

  // 【補足】描画: 読み込み失敗時はリトライボタン、読み込み中表示、空表示、各日付グループ、
  // 追加読み込み中（hasMore）表示の順に並べる。
  // editingIndex: 名前変更中のセッションがグループ内の何番目か。プレビュー件数
  // （SIDEBAR_SESSION_PREVIEW_LIMIT）より後ろにあるときは limitSessions=false で全件表示し、
  // 編集中の入力欄が「さらに表示」の向こうに隠れないようにする。
  // 折りたたみ切り替えでは Set をコピーして新しいインスタンスを作る（React は参照が変わらないと再描画しない）。
  return (
    <div className="flex flex-col">
      {unavailable && (
        <button className={styles.retry} type="button" onClick={onRetry}>
          {t('sidebar.loadFailed')}
        </button>
      )}
      {loading && (
        <div className="px-3 py-1 text-xs text-muted-foreground" role="status">
          {t('common.loading')}
        </div>
      )}
      {!loading && !unavailable && !hasMore && groups.length === 0 && (
        <div className="px-3 py-1 text-xs text-muted-foreground">
          {t('sidebar.noSessions')}
        </div>
      )}
      {groups.map((group) => {
        const label =
          group.id === 'today'
            ? t('activity.today')
            : group.id === 'thisWeek'
              ? t('sidebar.groupThisWeek')
              : group.id === 'last30Days'
                ? t('sidebar.groupLast30Days')
                : t('sidebar.groupOlder');
        const expanded = !collapsed.has(group.id);
        const editingIndex =
          editingSessionIdentity === null
            ? -1
            : group.entries.findIndex(
                (entry) =>
                  sessionIdentity(entry.session) === editingSessionIdentity,
              );
        return (
          <SessionGroupSection
            key={group.id}
            id={group.id}
            label={label}
            count={group.entries.length}
            expanded={expanded}
            itemCount={group.entries.length}
            renderChildren={(visibleCount) =>
              group.entries
                .slice(0, visibleCount)
                .map((entry) => (
                  <Fragment key={entry.key}>{renderSession(entry)}</Fragment>
                ))
            }
            limitSessions={editingIndex < SIDEBAR_SESSION_PREVIEW_LIMIT}
            onToggle={() =>
              setCollapsed((current) => {
                const next = new Set(current);
                if (next.has(group.id)) next.delete(group.id);
                else next.add(group.id);
                return next;
              })
            }
          />
        );
      })}
      {hasMore && !loading && !unavailable && (
        <div className="px-3 py-1 text-xs text-muted-foreground" role="status">
          {t('common.loading')}
        </div>
      )}
    </div>
  );
}

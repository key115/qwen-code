// 【補足】このファイルの役割: サイドバーの「アクティビティ」ビュー（ActivityView.tsx）の表示ロジックを
// React から切り離した純粋関数として提供する。
// - 各セッションの状態（入力待ち・承認待ち・エラー・未読・実行中・待機）の判定
// - 「優先（priority）」「ピン留め（pinned）」「最近（recent、日付ごと）」の 3 セクションへの振り分け
// - ビューを開いた時点の並び順を「スナップショット」として固定し、データ更新のたびに行が飛び回らないようにする
// 呼び出し元: ActivityView.tsx（openActivitySnapshot / updateActivitySnapshot / selectActivitySections 等）、
// use-activity-catalog.ts、WebShellSidebar.tsx。
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { hasLiveWork } from '../../session-catalog/session-live-work';
import { getScheduledTaskSessionGroup } from './scheduled-task-session-groups';
import { comparePinnedSectionSessions } from './pinned-session-order';

// 【補足】アクティビティの 1 項目。key は一意なキー（同じセッションの重複排除に使う）、unread は未読フラグ。
export interface ActivityEntry {
  key: string;
  session: DaemonSessionSummary;
  unread?: boolean;
}

// 【補足】表示上の状態。文字列リテラルのユニオン型で、Java の enum に近い役割を持つ（実行時は単なる文字列）。
export type ActivityState =
  | 'input'
  | 'approval'
  | 'error'
  | 'unread'
  | 'active'
  | 'idle';

// 【補足】表示オプション（どのセクションを表示するか）。priority = 優先セクション、pinned = ピン留めセクション、
// scheduled = スケジュールタスク由来のセッションも含めるか。ActivityView.tsx が localStorage に保存する。
export interface ActivityPreferences {
  priority: boolean;
  pinned: boolean;
  scheduled: boolean;
}

export const DEFAULT_ACTIVITY_PREFERENCES: ActivityPreferences = {
  priority: true,
  pinned: false,
  scheduled: false,
};

// 【補足】ビューを開いた時点で固定した表示順序。
// - activatedAt: 開いた時刻（「最近」セクションの 7 日間の基準日にも使う）
// - priorityKeys: 優先セクションに並べるキーの順序
// - recentTimes: キー → 開いた時点の最終更新時刻（後から更新されても並びを動かさないため）
export interface ActivitySnapshot {
  activatedAt: number;
  priorityKeys: string[];
  recentTimes: ReadonlyMap<string, number>;
}

// 【補足】新しさの基準時刻（updatedAt と createdAt の新しい方、ミリ秒）。不正値は `|| 0` で 0 にする。
// 引数の `{ session }` は分割代入で、ActivityEntry から session プロパティだけを取り出している。
export function activityRecency({ session }: ActivityEntry): number {
  return Math.max(
    Date.parse(session.updatedAt ?? '') || 0,
    Date.parse(session.createdAt ?? '') || 0,
  );
}

export function isActivityUnread(entry: ActivityEntry): boolean {
  return entry.unread === true;
}

// 【補足】状態の判定。上から順に優先度が高い: 質問への回答待ち → 権限承認待ち → ターンエラー → 未読 →
// 実行中（hasLiveWork）→ 待機。
export function activityState(entry: ActivityEntry): ActivityState {
  const { session } = entry;
  if (session.isWaitingForUserQuestion) return 'input';
  if (session.isWaitingForPermission) return 'approval';
  if (session.hasTurnError) return 'error';
  if (isActivityUnread(entry)) return 'unread';
  if (hasLiveWork(session)) return 'active';
  return 'idle';
}

// 【補足】ユーザーの対応が必要な状態（入力・承認・エラー・未読）かどうか。
export function activityNeedsAttention(entry: ActivityEntry): boolean {
  return ['input', 'approval', 'error', 'unread'].includes(
    activityState(entry),
  );
}

// 【補足】アクティビティビューに載せる対象かどうか。除外条件:
// - アーカイブ済み、Qwen Live（音声）セッション、realtime_voice: 由来のセッション
// - 子セッション（parentSessionId あり）。ただし includeChildren 指定時やピン留めされている場合は対象
// - スケジュールタスク由来（preferences.scheduled が false のとき）
export function isActivityEligible(
  entry: ActivityEntry,
  preferences: ActivityPreferences,
  includeChildren = false,
): boolean {
  const { session } = entry;
  return (
    !session.isArchived &&
    session.sourceType !== 'qwen-live' &&
    !session.sourceId?.startsWith('realtime_voice:') &&
    (includeChildren ||
      !session.parentSessionId ||
      session.isPinned === true) &&
    (preferences.scheduled ||
      (session.sourceType !== 'scheduled_task' &&
        !getScheduledTaskSessionGroup(session)))
  );
}

// 【補足】優先セクションの並び順用の順位（小さいほど上）。入力・承認・エラーは同順位で最上位。
const rank: Record<ActivityState, number> = {
  input: 0,
  approval: 0,
  error: 0,
  unread: 1,
  active: 2,
  idle: 3,
};

// 【補足】対象エントリを抽出し、key で重複排除する（Map は同じキーを後勝ちで上書きし、挿入順を保持する）。
function candidates(
  entries: ActivityEntry[],
  preferences: ActivityPreferences,
): ActivityEntry[] {
  return [
    ...new Map(
      entries
        .filter((entry) => isActivityEligible(entry, preferences))
        .map((entry) => [entry.key, entry]),
    ).values(),
  ];
}

// 【補足】ビューを開いたとき（または表示オプションのリセット時）に新しいスナップショットを作る。
// 待機（idle）以外のエントリを、順位 → 新しい順 → key の順で並べて priorityKeys にする。
// `a || b || c` は「前の比較結果が 0（同順位）のときだけ次の比較を使う」という比較関数の連結の定石。
export function openActivitySnapshot(
  entries: ActivityEntry[],
  preferences: ActivityPreferences,
  now = Date.now(),
): ActivitySnapshot {
  const eligible = candidates(entries, preferences);
  return {
    activatedAt: now,
    priorityKeys: eligible
      .filter((entry) => activityState(entry) !== 'idle')
      .sort(
        (a, b) =>
          rank[activityState(a)] - rank[activityState(b)] ||
          activityRecency(b) - activityRecency(a) ||
          a.key.localeCompare(b.key),
      )
      .map((entry) => entry.key),
    recentTimes: new Map(
      eligible.map((entry) => [entry.key, activityRecency(entry)]),
    ),
  };
}

// 【補足】エントリ一覧や設定が変わったときに既存スナップショットを更新する（ActivityView.tsx の useEffect から呼ばれる）。
// 手順:
// 1. 既存の priorityKeys のうち、まだ対象として存在するものは元の順序のまま残す。
// 2. 新たに優先対象になったキーを末尾に追加する（既存行の位置は動かさない）。
// 3. recentTimes は、既存のキーについては開いた時点の時刻を優先して保持する。
// 4. 結果が既存と完全に同じなら同じオブジェクトを返し、React の不要な再描画を防ぐ。
export function updateActivitySnapshot(
  snapshot: ActivitySnapshot,
  entries: ActivityEntry[],
  preferences: ActivityPreferences,
): ActivitySnapshot {
  const next = openActivitySnapshot(entries, preferences, snapshot.activatedAt);
  const available = new Set(
    candidates(entries, preferences).map((entry) => entry.key),
  );
  const retained = snapshot.priorityKeys.filter((key) => available.has(key));
  const keys = new Set(retained);
  const priorityKeys = [
    ...retained,
    ...next.priorityKeys.filter((key) => !keys.has(key)),
  ];
  const recentTimes = new Map(next.recentTimes);
  for (const [key, time] of snapshot.recentTimes)
    if (available.has(key)) recentTimes.set(key, time);
  if (
    priorityKeys.length === snapshot.priorityKeys.length &&
    priorityKeys.every((key, i) => key === snapshot.priorityKeys[i]) &&
    recentTimes.size === snapshot.recentTimes.size &&
    [...recentTimes].every(
      ([key, time]) => snapshot.recentTimes.get(key) === time,
    )
  )
    return snapshot;
  return { ...snapshot, priorityKeys, recentTimes };
}

// 【補足】「既読のチャットを消去」操作で呼ばれる。現在の状態で作り直し、待機（既読）になったキーを優先セクションから外す。
// 残るキーは元の順序を保ち、新たな優先対象は末尾に追加する。
export function clearReadActivitySnapshot(
  snapshot: ActivitySnapshot,
  entries: ActivityEntry[],
  preferences: ActivityPreferences,
): ActivitySnapshot {
  const fresh = openActivitySnapshot(
    entries,
    preferences,
    snapshot.activatedAt,
  );
  const eligible = new Set(fresh.priorityKeys);
  const retained = snapshot.priorityKeys.filter((key) => eligible.has(key));
  const retainedKeys = new Set(retained);
  return {
    ...fresh,
    priorityKeys: [
      ...retained,
      ...fresh.priorityKeys.filter((key) => !retainedKeys.has(key)),
    ],
  };
}

// 【補足】スナップショットと現在のエントリから、描画する 3 セクションを組み立てる。
// - pinned: ピン留めセッション（pinned 設定が有効な場合のみ）。ピン留め順に並べる。
// - priority: スナップショットの priorityKeys 順。ピン留めセクションに出したものは除く。
// - recent: 上記に出ていないもののうち、開いた日を含む直近 7 日間（当日 0 時から 6 日前まで）のもの。
//   優先セクションを非表示にしている場合は、優先対象も期間に関係なくここへ含める。
//   新しい順に並べ、同じ日（ローカル時刻の 0 時基準）ごとにグループ化する。
// 戻り値の型は推論に任せている（明示的な戻り値型注釈なし）。
export function selectActivitySections(
  snapshot: ActivitySnapshot,
  entries: ActivityEntry[],
  preferences: ActivityPreferences,
) {
  const eligible = candidates(entries, preferences);
  const byKey = new Map(eligible.map((entry) => [entry.key, entry]));
  const pinned = preferences.pinned
    ? eligible
        .filter((entry) => entry.session.isPinned)
        .sort((a, b) => comparePinnedSectionSessions(a.session, b.session))
    : [];
  const pinnedKeys = new Set(pinned.map((entry) => entry.key));
  const priority = preferences.priority
    ? snapshot.priorityKeys.flatMap((key) => {
        const entry = byKey.get(key);
        return entry && !pinnedKeys.has(key) ? [entry] : [];
      })
    : [];
  const shown = new Set([...priority, ...pinned].map((entry) => entry.key));
  const cutoff = new Date(snapshot.activatedAt);
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - 6);
  const time = (entry: ActivityEntry) =>
    snapshot.recentTimes.get(entry.key) ?? activityRecency(entry);
  const recent: Array<{ dayStart: number; entries: ActivityEntry[] }> = [];
  for (const entry of eligible
    .filter(
      (entry) =>
        !shown.has(entry.key) &&
        (time(entry) >= cutoff.getTime() ||
          (!preferences.priority && snapshot.priorityKeys.includes(entry.key))),
    )
    .sort((a, b) => time(b) - time(a) || a.key.localeCompare(b.key))) {
    const date = new Date(time(entry));
    date.setHours(0, 0, 0, 0);
    const dayStart = date.getTime();
    const group = recent.at(-1);
    if (group?.dayStart === dayStart) group.entries.push(entry);
    else recent.push({ dayStart, entries: [entry] });
  }
  return { priority, pinned, recent };
}

// 【補足】このファイルの役割: サイドバーの「最近のセッション」セクション。信頼済みの全ワークスペース
// （と必要ならワークスペースに属さないスタンドアロンセッション）から最近のセッションを集め、
// 新しい順に最大 20 件（LIMIT）を表示する。10 秒ごとに自動で再取得する（ポーリング）。
// - WebShellSidebar.tsx から描画される。各行の描画は renderSession で親に委譲。
// - セッション一覧はデーモン API（DaemonClient の listWorkspaceSessionsPage / listStandaloneSessionsPage）から
//   ページ単位（カーソル方式のページネーション）で取得する。
// - 展開/折りたたみ状態は workspaceExpansion.ts 経由で永続化される。
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronRightIcon, SquarePenIcon } from 'lucide-react';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import {
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import styles from './WebShellSidebar.module.css';

// 【補足】「最近のセッション」に表示する最大件数。
const LIMIT = 20;

// 【補足】1 行分のデータ。workspaceCwd が undefined ならスタンドアロン（ワークスペース外）のセッション。
export interface RecentSessionEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
}

// 【補足】最近のセッション候補を絞り込み・重複排除・並べ替えして上位 LIMIT 件を返す。
// 除外するもの: サブエージェント等の子セッション（parentSessionId あり）、アーカイブ済み、ピン留め（別セクションに表示）、
// ライブ音声系（'qwen-live' / 'realtime_voice:' 由来）、'default' / 'standalone' 以外の出所（チャネル連携等）。
// 重複排除のキーは [ワークスペース cwd, セッション ID] を JSON 文字列化したもの（Map のキーに配列は値比較で使えないため）。
// 並び順は sortBy に応じて「最後のユーザー入力時刻」または「更新/作成時刻の新しい方」の降順、同時刻ならキーで安定化。
// テストからも直接呼ばれるため export されている【推測】。
export function sortRecentSessions(
  entries: RecentSessionEntry[],
  sortBy?: 'updatedAt' | 'lastUserPromptAt',
) {
  const unique = new Map<string, RecentSessionEntry>();
  for (const entry of entries) {
    const { session } = entry;
    if (
      session.parentSessionId ||
      session.isArchived ||
      session.isPinned ||
      session.sourceType === 'qwen-live' ||
      session.sourceId?.startsWith('realtime_voice:') ||
      (session.sourceType &&
        !['default', 'standalone'].includes(session.sourceType))
    )
      continue;
    unique.set(JSON.stringify([entry.workspaceCwd, session.sessionId]), entry);
  }
  const activity = (session: DaemonSessionSummary) =>
    sortBy === 'lastUserPromptAt'
      ? Number.isFinite(Date.parse(session.lastUserPromptAt ?? ''))
        ? Date.parse(session.lastUserPromptAt!)
        : Number.MIN_SAFE_INTEGER
      : Math.max(
          Date.parse(session.updatedAt ?? '') || 0,
          Date.parse(session.createdAt ?? '') || 0,
        );
  return [...unique.values()]
    .sort(
      (a, b) =>
        activity(b.session) - activity(a.session) ||
        JSON.stringify([a.workspaceCwd, a.session.sessionId]).localeCompare(
          JSON.stringify([b.workspaceCwd, b.session.sessionId]),
        ),
    )
    .slice(0, LIMIT);
}

// 【補足】1 つの取得元（ワークスペース 1 件 or スタンドアロン）について、表示候補が LIMIT 件たまるか
// 次ページが無くなるまでページを読み進める。除外対象が多くても上位 20 件を確保するためのループ。
// load はカーソル（前ページの nextCursor）を受け取って次ページを返す関数。
async function readRecentPage(
  load: (cursor?: string) => Promise<DaemonSessionListPage>,
  workspaceCwd?: string,
  sortBy?: 'updatedAt' | 'lastUserPromptAt',
): Promise<RecentSessionEntry[]> {
  let cursor: string | undefined;
  const entries: RecentSessionEntry[] = [];
  do {
    const page = await load(cursor);
    entries.push(
      ...page.sessions.map((session) => ({ session, workspaceCwd })),
    );
    cursor = page.nextCursor;
  } while (cursor && sortRecentSessions(entries, sortBy).length < LIMIT);
  return sortRecentSessions(entries, sortBy);
}

// 【補足】主な props:
// - workspaces: 取得対象のワークスペース（信頼済みのものだけ使う）。includeStandalone: スタンドアロンも含めるか。
// - sourceMetadataEnabled / organizationEnabled: デーモンが出所フィルタ・整理済み（organized）ビューに対応しているか。
// - refreshKey / currentSessionId: 変化したら即時再取得するトリガー。refreshPaused: 一時的にポーリングを止める。
// - onVisibleRowsChange: 実際に表示中の行キー一覧（JSON 文字列）を親へ通知する。親はこれで
//   「最近のセッション」に見えている行を把握する（WebShellSidebar.tsx の visibleRecentRows）。
interface RecentSessionsProps {
  sortBy?: 'updatedAt' | 'lastUserPromptAt';
  client: DaemonClient;
  workspaces: DaemonWorkspaceCapability[];
  includeStandalone: boolean;
  sourceMetadataEnabled: boolean;
  organizationEnabled: boolean;
  currentSessionId?: string;
  refreshKey: number;
  refreshPaused?: boolean;
  onNewSession: () => void;
  newSessionDisabled: boolean;
  renderSession: (entry: RecentSessionEntry) => ReactNode;
  onVisibleRowsChange?: (keys: string) => void;
}

export function RecentSessions({
  sortBy,
  client,
  workspaces,
  includeStandalone,
  sourceMetadataEnabled,
  organizationEnabled,
  currentSessionId,
  refreshKey,
  refreshPaused = false,
  renderSession,
  onVisibleRowsChange,
  onNewSession,
  newSessionDisabled,
}: RecentSessionsProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(() =>
    readWorkspaceExpanded('recent-sessions'),
  );
  const [visibleCount, setVisibleCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const [entries, setEntries] = useState<RecentSessionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  // 【補足】信頼済みワークスペースの cwd 一覧を JSON 文字列にしたもの。配列のままだと毎回新しい参照になり
  // useEffect が無限に再実行されるため、文字列化して「内容が同じなら同じ値」として依存配列に使う。
  const workspaceKey = JSON.stringify(
    workspaces.filter((ws) => ws.trusted).map((ws) => ws.cwd),
  );

  // 【補足】取得条件（接続先・ワークスペース・フィルタ・並び順）が変わったら一覧をリセットして読み込み中にする。
  useEffect(() => {
    setEntries([]);
    setLoading(true);
    setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
  }, [
    client,
    workspaceKey,
    includeStandalone,
    sourceMetadataEnabled,
    organizationEnabled,
    sortBy,
  ]);

  useEffect(() => {
    if (!expanded) setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
  }, [expanded]);

  // 【補足】取得とポーリングの本体:
  // 1. 折りたたみ中・一時停止中は何もしない。
  // 2. 各ワークスペース（＋スタンドアロン）から並行に取得し、Promise.allSettled で一部失敗しても成功分は使う。
  //    organized ビュー対応時は view/group を、出所フィルタ対応時は sourceType: 'default' を付ける
  //    （`...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッドの定石）。
  // 3. 全結果をまとめて再度 sortRecentSessions で上位 20 件にし、1 つでも失敗があればリトライボタンを出す。
  // 4. 完了後 10 秒で次回の load を予約する（setInterval ではなく完了後に再予約するので、遅い応答が重ならない）。
  // cleanup で disposed を立てタイマーを解除し、古い取得結果で状態を上書きしないようにする。
  useEffect(() => {
    if (!expanded || refreshPaused) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      const cwds: string[] = JSON.parse(workspaceKey);
      const requests = cwds.map((cwd) =>
        readRecentPage(
          (cursor) =>
            client.listWorkspaceSessionsPage(cwd, {
              archiveState: 'active',
              ...(sortBy !== undefined ? { sortBy } : {}),
              ...(organizationEnabled
                ? { view: 'organized' as const, group: 'all' }
                : {}),
              pageSize: 50,
              cursor,
              ...(sourceMetadataEnabled ? { sourceType: 'default' } : {}),
            }),
          cwd,
          sortBy,
        ),
      );
      if (includeStandalone)
        requests.push(
          readRecentPage(
            (cursor) =>
              client.listStandaloneSessionsPage({
                archiveState: 'active',
                ...(sortBy !== undefined ? { sortBy } : {}),
                pageSize: 50,
                cursor,
              }),
            undefined,
            sortBy,
          ),
        );
      const results = await Promise.allSettled(requests);
      if (disposed) return;
      setEntries(
        sortRecentSessions(
          results.flatMap((result) =>
            result.status === 'fulfilled' ? result.value : [],
          ),
          sortBy,
        ),
      );
      setFailed(results.some((result) => result.status === 'rejected'));
      setLoading(false);
      timer = setTimeout(() => {
        void load();
      }, 10_000);
    };
    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [
    client,
    workspaceKey,
    includeStandalone,
    sourceMetadataEnabled,
    organizationEnabled,
    sortBy,
    expanded,
    refreshPaused,
    currentSessionId,
    refreshKey,
    retry,
  ]);

  // 【補足】取得後にワークスペース構成が変わった場合に備え、現在の対象に含まれる行だけに絞る。
  const workspaceCwds = new Set(JSON.parse(workspaceKey) as string[]);
  const scopedEntries = entries.filter((entry) =>
    entry.workspaceCwd === undefined
      ? includeStandalone
      : workspaceCwds.has(entry.workspaceCwd),
  );
  // Count renderable rows, not raw entries: renderSession returns null for
  // entries this list does not draw (e.g. an optimistically pinned session),
  // and the expand label must promise only rows the click actually reveals.
  //
  // 日本語
  // 生のエントリ数ではなく「描画される行」の数を数える。renderSession はこの一覧で描かないエントリ
  // （例: 楽観的にピン留めされたセッション）に null を返すため、「さらに表示」のラベルには
  // クリックで実際に現れる行数だけを示す必要がある。
  const renderableRows = expanded
    ? scopedEntries
        .map((entry) => ({
          key: JSON.stringify([entry.workspaceCwd, entry.session.sessionId]),
          node: renderSession(entry),
        }))
        .filter((row) => row.node !== null)
    : [];
  const rows = renderableRows.slice(0, visibleCount);
  const visibleKeys = JSON.stringify(rows.map((row) => row.key));
  // 【補足】表示中の行キーを親へ通知する。アンマウント時は空配列 '[]' を通知して親の記録を消す。
  useEffect(() => {
    onVisibleRowsChange?.(visibleKeys);
  }, [onVisibleRowsChange, visibleKeys]);
  useEffect(() => () => onVisibleRowsChange?.('[]'), [onVisibleRowsChange]);

  // 【補足】描画: 見出し（開閉ボタン・新規タスクボタン）と、展開中なら一覧（失敗時リトライ・読み込み中・空表示・行・さらに表示）。
  // 開閉状態は writeWorkspaceExpanded で保存する。新規タスク作成時は、作成した行が見えるよう自動で展開する。
  return (
    <section
      aria-label={t('sidebar.recentSessions')}
      data-testid="recent-sessions"
    >
      <div className={styles.projectsHeader}>
        <button
          className={styles.projectsHeaderToggle}
          type="button"
          aria-expanded={expanded}
          onClick={() =>
            setExpanded((value) => {
              writeWorkspaceExpanded('recent-sessions', !value);
              return !value;
            })
          }
        >
          <span>{t('sidebar.recentSessions')}</span>
          {expanded ? (
            <ChevronDownIcon size={14} />
          ) : (
            <ChevronRightIcon size={14} />
          )}
        </button>
        <div className={styles.projectsHeaderActions}>
          <button
            type="button"
            className={styles.workspaceHeaderAction}
            title={t('sidebar.newTask')}
            aria-label={t('sidebar.newTask')}
            disabled={newSessionDisabled}
            onClick={() => {
              setExpanded(true);
              writeWorkspaceExpanded('recent-sessions', true);
              onNewSession();
            }}
          >
            <SquarePenIcon size={16} strokeWidth={1.2} />
          </button>
        </div>
      </div>
      {expanded && (
        <div className={styles.pinnedSessionList}>
          {failed && (
            <button
              className={styles.retry}
              type="button"
              onClick={() => setRetry((value) => value + 1)}
            >
              {t('sidebar.loadFailed')}
            </button>
          )}
          {loading && (
            <div
              className="px-3 py-1 text-xs text-muted-foreground"
              role="status"
            >
              {t('common.loading')}
            </div>
          )}
          {!loading && !failed && entries.length === 0 && (
            <div className="px-3 py-1 text-xs text-muted-foreground">
              {t('sidebar.noSessions')}
            </div>
          )}
          {rows.map((row) => (
            <Fragment key={row.key}>{row.node}</Fragment>
          ))}
          {renderableRows.length > visibleCount && (
            <button
              type="button"
              className={styles.showAllSessions}
              onClick={() =>
                setVisibleCount((count) => count + SIDEBAR_SESSION_EXPAND_STEP)
              }
            >
              {t('sidebar.showMoreSessions', {
                count: Math.min(
                  SIDEBAR_SESSION_EXPAND_STEP,
                  renderableRows.length - visibleCount,
                ),
              })}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

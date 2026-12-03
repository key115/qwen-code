/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 主ワークスペース以外（daemon が公開する「信頼済みの非主ワークスペース」）
// それぞれのセッション一覧を並行取得（fan-out）し、1 つのリストに統合して返すフック。
// 併せて「まだ一覧が確定していないワークスペース」（notReadyCwds）を返し、
// 呼び出し側がセッション消滅を誤判定してペインを閉じない（prune しない）ようにする。
// - 呼び出し元: client/components/SplitView.tsx、client/components/SessionOverviewPanel.tsx
// - 取得とキャッシュ: client/session-catalog/session-catalog-store.ts / session-catalog-hooks.ts
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  SESSION_LIST_PAGE_SIZE,
  WEB_SHELL_SESSION_SOURCE_TYPE,
} from '../constants/sessions';
import { useSessionCatalogQueries } from '../session-catalog/session-catalog-hooks';
import {
  getSessionCatalogStore,
  type SessionCatalogQuery,
} from '../session-catalog/session-catalog-store';

export interface OtherWorkspaceSessionsResult {
  sessions: DaemonSessionSummary[];
  /**
   * True only while a non-primary workspace list is still in flight. A first
   * fetch that failed is settled, not loading — it is reported per-cwd by
   * `notReadyCwds` instead, so a persistently-failing workspace can't pin
   * this forever. Consumers that compare the merged list against live state
   * (for example, pruning panes) must wait for this to be false so a
   * still-loading workspace can't look like a vanished session.
   *
   * 日本語
   * 主ワークスペース以外の一覧取得が進行中の間だけ true。初回取得が失敗した場合は
   * 「読み込み中」ではなく「決着済み」とみなし、代わりに `notReadyCwds` でワークスペース単位に
   * 報告する。こうすることで失敗し続けるワークスペースがこのフラグを永久に true に固定しない。
   * 統合リストを実際の状態と突き合わせる利用側（例: ペインの削除）は、これが false になるまで
   * 待つ必要がある。そうしないと読み込み中のワークスペースが「消えたセッション」に見えてしまう。
   */
  loading: boolean;
  /**
   * The workspaces the fan-out is actually querying (the daemon's listed
   * non-primary trusted workspaces). Empty while the hook is disabled or the
   * daemon lists none. Consumers that prune panes must reason over this set
   * (plus their own primary page) and never over workspaces the daemon no
   * longer advertises: a pane whose workspace is not here is outside the
   * catalog's coverage, and its absence from the merged list proves nothing.
   *
   * 日本語
   * fan-out が実際に問い合わせているワークスペース（daemon が列挙した、主でない信頼済み
   * ワークスペース）。フックが無効のとき、または daemon が 1 つも列挙しないときは空。
   * ペインを削除する利用側は、この集合（と自分の主ページ）だけを根拠に判断し、
   * daemon がもう公開していないワークスペースについて判断してはならない:
   * ワークスペースがここに無いペインはカタログの対象外であり、統合リストに無いことは何も証明しない。
   */
  queriedCwds: string[];
  /**
   * The subset of `queriedCwds` where absence can't currently be proven: the
   * page never landed (an errored fetch, a deferred load in a hidden tab),
   * it settled with an error (even while the store still serves a retained
   * page), or it landed but is incomplete (truncated / nextCursor /
   * liveMergeFailed) or stale. A pane whose workspace is here must not be
   * pruned on catalog absence. The set is derived from the live snapshots, so
   * it self-clears: the store re-tries an errored fetch, and a deferred load
   * is scheduled the moment the store becomes active again.
   *
   * 日本語
   * `queriedCwds` のうち、現時点で「存在しないこと」を証明できないもの。具体的には、
   * ページが一度も届いていない（取得エラー、非表示タブでの読み込み延期）、エラーで決着した
   * （ストアが保持済みの古いページを返していても該当）、あるいは届いたが不完全
   * （truncated / nextCursor / liveMergeFailed）か古い（stale）場合。ワークスペースがここに
   * 含まれるペインは、カタログに無いことを理由に削除してはならない。この集合はライブの
   * スナップショットから導出するので自動的に解消される: ストアはエラーになった取得を再試行し、
   * 延期された読み込みはストアが再びアクティブになった瞬間に予約される。
   */
  notReadyCwds: string[];
  reload: () => Promise<void>;
}

const EMPTY: DaemonSessionSummary[] = [];

export function useOtherWorkspaceSessions(
  enabled = true,
  pollIntervalMs?: number,
): OtherWorkspaceSessionsResult {
  const workspace = useWorkspace();
  const client = workspace.client;
  // 【補足】対象 cwd 配列を JSON 文字列化してキーにする。配列は描画ごとに新しい参照になるが、
  // 文字列なら内容が同じ限り同値なので、useMemo の依存として安定する（Java の equals 比較の代用）。
  const targetsKey = JSON.stringify(
    enabled
      ? (workspace.capabilities?.workspaces ?? [])
          .filter((entry) => !entry.primary && entry.trusted)
          .map((entry) => entry.cwd)
      : [],
  );
  const queries = useMemo<SessionCatalogQuery[]>(
    () =>
      (JSON.parse(targetsKey) as string[]).map((workspaceCwd) => ({
        routeKind: 'legacy',
        workspaceCwd,
        options: {
          pageSize: SESSION_LIST_PAGE_SIZE,
          archiveState: 'active',
          sourceType: WEB_SHELL_SESSION_SOURCE_TYPE,
        },
      })),
    [targetsKey],
  );
  const snapshots = useSessionCatalogQueries(client, queries, {
    autoLoad: true,
    enabled,
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
  });
  const reportedErrors = useRef(new Map<string, Error>());
  // 【補足】ワークスペースごとのエラーを、同じ Error オブジェクトにつき 1 回だけ console.warn する。
  // 対象から外れた cwd の記録は掃除する。

  useEffect(() => {
    const activeCwds = new Set(queries.map((query) => query.workspaceCwd));
    for (const cwd of reportedErrors.current.keys()) {
      if (!activeCwds.has(cwd)) reportedErrors.current.delete(cwd);
    }
    snapshots.forEach((snapshot, index) => {
      const error = snapshot.error;
      const cwd = queries[index]?.workspaceCwd;
      if (!error || !cwd || reportedErrors.current.get(cwd) === error) return;
      reportedErrors.current.set(cwd, error);
      console.warn(
        `[useOtherWorkspaceSessions] failed to list sessions for ${cwd}:`,
        error,
      );
    });
  }, [queries, snapshots]);

  const sessions = useMemo(() => {
    if (snapshots.length === 0) return EMPTY;
    const merged = snapshots.flatMap(
      (snapshot) => snapshot.page?.sessions ?? [],
    );
    return merged.length === 0 ? EMPTY : merged;
  }, [snapshots]);
  // In-flight only. A workspace whose first fetch failed has settled (its
  // `loading` is false) but is unknown — that is reported per-cwd by
  // `notReadyCwds`, not pinned here.
  // 進行中のみを表す。初回取得が失敗したワークスペースは決着済み（`loading` は false）だが
  // 状態は不明であり、それはここで固定せず `notReadyCwds` でワークスペース単位に報告する。
  const loading = useMemo(
    () => snapshots.some((snapshot) => snapshot.loading),
    [snapshots],
  );
  const queriedCwds = useMemo(
    () => (enabled ? queries.map((query) => query.workspaceCwd) : []),
    [enabled, queries],
  );
  // Positive proof per cwd: a workspace can prove a session is gone only when
  // the daemon vouched it a page that landed fresh (no error, not
  // stale-retained after a failed refresh) and complete (not truncated, no
  // nextCursor, live merge intact). Everything else — never landed (whatever
  // the reason), errored-but-retained, incomplete — is "not ready".
  // ワークスペースごとの積極的な証明: あるワークスペースがセッション消滅を証明できるのは、
  // daemon が新鮮に（エラーなし、更新失敗後に保持された古いページでない）かつ完全に
  // （truncated でない、nextCursor なし、ライブマージ成功）届けたページがある場合だけ。
  // それ以外 — 理由を問わず未着、エラーだが保持中、不完全 — はすべて「準備未完了」とする。
  const notReadyCwds = useMemo(() => {
    if (!enabled) {
      // A disabled fan-out sees no other workspace at all: it proves nothing
      // about any of them, but it has no query that could be not-ready.
      // 無効化された fan-out は他のワークスペースを一切見ていない。どれについても何も
      // 証明しないが、準備未完了になり得るクエリも持たない。
      return [] as string[];
    }
    const notReady: string[] = [];
    snapshots.forEach((snapshot, index) => {
      const cwd = queries[index]?.workspaceCwd;
      if (!cwd) return;
      const page = snapshot.page;
      const ready =
        snapshot.error === undefined &&
        snapshot.stale !== true &&
        page !== undefined &&
        page.truncated !== true &&
        page.nextCursor === undefined &&
        page.liveMergeFailed !== true;
      if (!ready) notReady.push(cwd);
    });
    return notReady;
  }, [enabled, queries, snapshots]);
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  // 【補足】全ワークスペースを並行して再取得する。Promise.allSettled は一部が失敗しても
  // 全件の完了を待つ（Promise.all のように最初の失敗で中断しない）。
  const reload = useCallback(async () => {
    if (queries.length === 0) return;
    await Promise.allSettled(queries.map((query) => store.refresh(query)));
  }, [queries, store]);

  return { sessions, loading, queriedCwds, notReadyCwds, reload };
}

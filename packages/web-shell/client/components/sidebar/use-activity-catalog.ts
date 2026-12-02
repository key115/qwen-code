// 【補足】このファイルの役割: サイドバーの「アクティビティ」ビューに必要なデータ（複数ワークスペースの
// セッション一覧、アーカイブ/取り消し操作、会話プレビュー）をデーモンから取得・操作するカスタムフック。
// WebShellSidebar.tsx から useActivityCatalog / activityKey が使われ、結果は ActivityView.tsx に渡される。
// セッション一覧の取得・キャッシュ・ポーリングは session-catalog（session-catalog-store.ts /
// session-catalog-hooks.ts）に委ね、このフックはクエリの組み立てとページ送りを担当する。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonClient, DaemonEvent } from '@qwen-code/sdk/daemon';
import { useSessionCatalogQueries } from '../../session-catalog/session-catalog-hooks';
import {
  getSessionCatalogStore,
  type SessionCatalogQuery,
} from '../../session-catalog/session-catalog-store';
import type { ActivityEntry } from './activity-model';

// 【補足】空のクエリ配列の共有インスタンス（参照を安定させ、無効時に不要な再取得や再描画を起こさない）。
const EMPTY_QUERIES: SessionCatalogQuery[] = [];

// 【補足】アクティビティ項目の一意キー。同じ sessionId が別ワークスペースにあっても衝突しないよう、
// [cwd, sessionId] を JSON 文字列化して連結する（区切り文字の衝突も起きない）。
export function activityKey(workspaceCwd: string, sessionId: string): string {
  return JSON.stringify([workspaceCwd, sessionId]);
}

// 【補足】トランスクリプトのイベント列から、プレビューに表示する「最後のエージェント応答テキスト」を取り出す。
// 処理:
// 1. session_update イベントのうち agent_message_chunk（テキスト）を連結していく。
// 2. 途中でユーザー発言（user_message_chunk）やツール呼び出し（tool_call）が挟まったら、次の応答開始時に
//    それまでのテキストを捨てる（= 最後の連続した応答だけが残る）。
// 3. 前後の空白を除き、コードポイント単位（[...text] はサロゲートペアを壊さない）で最大 600 文字に切る。
// 該当テキストが無ければ undefined。
export function activityPreview(
  events: readonly DaemonEvent[],
): string | undefined {
  let text = '';
  let interrupted = false;
  for (const event of events) {
    if (
      event.type !== 'session_update' ||
      !event.data ||
      typeof event.data !== 'object'
    )
      continue;
    const update = (event.data as { update?: unknown }).update;
    if (!update || typeof update !== 'object') continue;
    const value = update as {
      sessionUpdate?: string;
      content?: { type?: string; text?: string };
    };
    if (
      value.sessionUpdate === 'user_message_chunk' ||
      value.sessionUpdate === 'tool_call'
    ) {
      interrupted = true;
    }
    if (
      value.sessionUpdate !== 'agent_message_chunk' ||
      value.content?.type !== 'text' ||
      typeof value.content.text !== 'string'
    )
      continue;
    if (interrupted) text = '';
    interrupted = false;
    text += value.content.text;
  }
  return [...text.trim()].slice(0, 600).join('') || undefined;
}

// 【補足】items を 8 件ずつ並行処理し、全件の結果（成功/失敗）を返す。一度に大量のリクエストを
// デーモンへ送らないための簡易的な同時実行数制限。Promise.allSettled は 1 件失敗しても残りを待つ
// （Promise.all と違い途中で reject しない）。`<T, R>` はジェネリクス（Java と同様の型パラメータ）。
export async function activityBatch<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = [];
  for (let offset = 0; offset < items.length; offset += 8) {
    results.push(
      ...(await Promise.allSettled(items.slice(offset, offset + 8).map(run))),
    );
  }
  return results;
}

// 【補足】フックの引数。
// - workspaceCwds: 対象ワークスペースの作業ディレクトリ一覧
// - enabled: アクティビティ機能自体が有効か（無効なら一切取得しない）
// - open: アクティビティビューが開いているか（開いているときだけ追加ページを辿る）
// - liveStateEnabled: ライブ状態の push 通知が使えるか（使えなければ 30 秒ごとにポーリング）
// - currentKey / onArchivedCurrent: 現在開いているセッションをアーカイブしたときの通知用
interface ActivityCatalogOptions {
  client: DaemonClient;
  workspaceCwds: readonly string[];
  enabled: boolean;
  open: boolean;
  liveStateEnabled: boolean;
  currentKey?: string;
  onArchivedCurrent: (entry: ActivityEntry) => void;
}

export function useActivityCatalog({
  client,
  workspaceCwds,
  enabled,
  open,
  liveStateEnabled,
  currentKey,
  onArchivedCurrent,
}: ActivityCatalogOptions) {
  // 【補足】scope はワークスペース一覧をソートして JSON 化した文字列。配列の参照が毎回変わっても、
  // 中身が同じなら同じ文字列になるので、useMemo の依存として安定する。
  // latest は最新の値を保持する ref で、非同期処理（mutateArchive）の完了時点の値を参照するために使う。
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const scope = JSON.stringify([...workspaceCwds].sort());
  const owner = useMemo(() => ({ client, scope }), [client, scope]);
  const latest = useRef({ owner, currentKey, onArchivedCurrent });
  latest.current = { owner, currentKey, onArchivedCurrent };
  const initialQueries = useMemo<SessionCatalogQuery[]>(
    () =>
      (JSON.parse(scope) as string[]).map((workspaceCwd) => ({
        routeKind: 'qualified',
        workspaceCwd,
        options: {
          archiveState: 'active',
          view: 'organized',
          group: 'all',
          pageSize: 100,
        },
      })),
    [scope],
  );
  // 【補足】各ワークスペースの 1 ページ目のクエリ（initialQueries）に加え、2 ページ目以降の追加クエリを pages に持つ。
  // client や scope が変わった場合は古い追加クエリを使わない（EMPTY_QUERIES に戻す）。
  const [pages, setPages] = useState<{
    client: DaemonClient;
    scope: string;
    queries: SessionCatalogQuery[];
  }>({ client, scope, queries: [] });
  const extraQueries =
    pages.client === client && pages.scope === scope
      ? pages.queries
      : EMPTY_QUERIES;
  const queries = useMemo(
    () => [...initialQueries, ...extraQueries],
    [initialQueries, extraQueries],
  );
  // 【補足】ポーリング対象は 1 ページ目のクエリだけに限定する（追加ページまで定期取得すると負荷が大きいため）。
  const pollQueries = useCallback(
    (_query: SessionCatalogQuery, index: number) =>
      index < initialQueries.length,
    [initialQueries.length],
  );
  const snapshots = useSessionCatalogQueries(
    client,
    enabled ? queries : EMPTY_QUERIES,
    {
      enabled,
      autoLoad: enabled,
      ...(!liveStateEnabled && enabled
        ? { pollIntervalMs: 30_000, pollQueries }
        : {}),
    },
  );
  // 【補足】ビューが開いている間、各ワークスペースの nextCursor を辿って到達可能な追加ページのクエリを列挙する。
  // エラーのページ、カーソル無し、既に訪れたカーソル（無限ループ防止）で打ち切る。
  // 結果が現在の追加クエリと異なるときだけ setPages し、無限に再描画しないようにする。
  // 追加クエリが増えると queries/snapshots が変わり、このエフェクトが再実行されて次のページへ進む。
  useEffect(() => {
    const reachable: SessionCatalogQuery[] = [];
    if (enabled && open) {
      for (const root of initialQueries) {
        let query = root;
        const visited = new Set<string>();
        for (;;) {
          const index = queries.findIndex(
            (candidate) =>
              candidate.workspaceCwd === query.workspaceCwd &&
              candidate.options.cursor === query.options.cursor,
          );
          const snapshot = snapshots[index];
          const cursor = snapshot?.page?.nextCursor;
          if (!cursor || snapshot.error || visited.has(cursor)) break;
          visited.add(cursor);
          query = { ...root, options: { ...root.options, cursor } };
          reachable.push(query);
        }
      }
    }
    if (JSON.stringify(reachable) !== JSON.stringify(extraQueries))
      setPages({ client, scope, queries: reachable });
  }, [
    client,
    enabled,
    extraQueries,
    initialQueries,
    open,
    queries,
    scope,
    snapshots,
  ]);

  // 【補足】全ページのセッションを ActivityEntry に変換する。別ワークスペースのセッションやアーカイブ済みは除外し、
  // 同じキーが複数ページに現れた場合は updatedAt が新しい方を採用する。
  const entries = useMemo(() => {
    const byKey = new Map<string, ActivityEntry>();
    if (!enabled) return [];
    snapshots.forEach((snapshot, index) => {
      const cwd = queries[index]?.workspaceCwd;
      if (!cwd) return;
      for (const session of snapshot.page?.sessions ?? []) {
        if (session.workspaceCwd !== cwd || session.isArchived) continue;
        const key = activityKey(cwd, session.sessionId);
        const previous = byKey.get(key);
        if (
          previous &&
          Date.parse(previous.session.updatedAt ?? '') >
            Date.parse(session.updatedAt ?? '')
        )
          continue;
        byKey.set(key, {
          key,
          session,
        });
      }
    });
    return [...byKey.values()];
  }, [enabled, queries, snapshots]);

  // 【補足】アーカイブ（undo=false）またはアーカイブ解除（undo=true）を 1 件ずつ API 呼び出しで実行する。
  // 成功したらカタログストアをローカルで更新（patchSession）し、ワークスペースのキャッシュを無効化して再取得させる。
  // 現在開いているセッションをアーカイブし、その間に別のセッションへ移動していなければ onArchivedCurrent で通知する
  // （owner の一致確認で、client/scope が変わった後の古い操作による通知を防ぐ）。
  // 戻り値: 成功したエントリの配列と失敗件数。
  const mutateArchive = useCallback(
    async (items: ActivityEntry[], undo: boolean) => {
      const attachedKey = latest.current.currentKey;
      const results = await activityBatch(items, async (entry) => {
        const api = client.workspaceByCwd(entry.session.workspaceCwd);
        const result = undo
          ? await api.unarchiveSessionsData([entry.session.sessionId])
          : await api.archiveSessionsData([entry.session.sessionId]);
        const succeeded =
          'archived' in result
            ? [...result.archived, ...result.alreadyArchived]
            : [...result.unarchived, ...result.alreadyActive];
        if (!succeeded.includes(entry.session.sessionId))
          throw new Error('Session archive operation failed.');
        store.patchSession(
          entry.session.workspaceCwd,
          entry.session.sessionId,
          { isArchived: !undo },
        );
        store.invalidateWorkspace(entry.session.workspaceCwd);
        if (
          !undo &&
          latest.current.owner === owner &&
          entry.key === attachedKey &&
          (latest.current.currentKey === attachedKey ||
            latest.current.currentKey === undefined)
        )
          latest.current.onArchivedCurrent(entry);
        return entry;
      });
      return {
        succeeded: results.flatMap((result) =>
          result.status === 'fulfilled' ? [result.value] : [],
        ),
        failed: results.filter((result) => result.status === 'rejected').length,
      };
    },
    [client, owner, store],
  );
  const archive = useCallback(
    (items: ActivityEntry[]) => mutateArchive(items, false),
    [mutateArchive],
  );
  const undo = useCallback(
    (items: ActivityEntry[]) => mutateArchive(items, true),
    [mutateArchive],
  );
  // 【補足】プレビュー取得の同時実行数を 8 に制限するための簡易セマフォ。
  // active = 実行中の数、waiting = 空き待ちの resolve 関数の列。終了時は待ち行列の先頭に枠を譲り、
  // 誰も待っていなければ active を減らす。
  const previewQueue = useMemo(
    () => ({ active: 0, waiting: [] as Array<() => void> }),
    [],
  );
  // 【補足】会話の末尾 5 イベントを後ろ向き（backward）に取得し、activityPreview でテキスト化する。
  // 部分的な結果やリプレイエラーの場合は例外を投げ、UI 側で「プレビューを利用できません」と表示させる。
  const loadPreview = useCallback(
    async (entry: ActivityEntry) => {
      if (previewQueue.active >= 8)
        await new Promise<void>((resolve) =>
          previewQueue.waiting.push(resolve),
        );
      else previewQueue.active++;
      try {
        const page = await client
          .workspaceByCwd(entry.session.workspaceCwd)
          .getSessionTranscriptPage(entry.session.sessionId, {
            direction: 'backward',
            limit: 5,
          });
        if (page.partial || page.replayError)
          throw new Error('Session preview is temporarily unavailable.');
        return activityPreview(page.events);
      } finally {
        const next = previewQueue.waiting.shift();
        if (next) next();
        else previewQueue.active--;
      }
    },
    [client, previewQueue],
  );
  // 【補足】再試行: 追加ページをリセットし、1 ページ目と、エラー/切り詰め/ライブマージ失敗のページを対話的に再取得する。
  // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を避ける）。
  const retry = useCallback(() => {
    setPages({ client, scope, queries: [] });
    queries.forEach((query, index) => {
      const snapshot = snapshots[index];
      if (
        index < initialQueries.length ||
        snapshot?.error ||
        snapshot?.page?.truncated ||
        snapshot?.page?.liveMergeFailed
      )
        void store.refresh(query, { interactive: true }).catch(() => undefined);
    });
  }, [client, initialQueries.length, queries, scope, snapshots, store]);
  // 【補足】派生状態: loading = 結果もエラーもまだ無いクエリがある、unavailable = 一部取得に失敗している、
  // hasMore = 次のカーソルがあるのにまだそのページのクエリを作っていない（追加読み込み可能）。
  const loading =
    enabled && snapshots.some((snapshot) => !snapshot.page && !snapshot.error);
  const unavailable = snapshots.some(
    (snapshot) =>
      Boolean(snapshot.error) ||
      snapshot.page?.truncated ||
      snapshot.page?.liveMergeFailed,
  );
  const hasMore = snapshots.some(
    (snapshot, index) =>
      snapshot.page?.nextCursor &&
      !queries.some(
        (query) =>
          query.workspaceCwd === queries[index]?.workspaceCwd &&
          query.options.cursor === snapshot.page?.nextCursor,
      ),
  );
  return {
    entries,
    loading,
    unavailable,
    hasMore,
    archive,
    undo,
    loadPreview,
    retry,
  };
}

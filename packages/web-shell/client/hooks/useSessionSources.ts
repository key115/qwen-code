// 【補足】このファイルの役割: セッションに登録された「ソース」（参考資料として添付したファイルやリンク。
// SDK の SessionSource、kind は 'file' | 'link'）の一覧取得・追加/更新（upsert）・削除を行うフック。
// client/App.tsx の useSessionSources() から呼ばれる。daemon が 'session_sources' 機能を広告している場合だけ動く。
// 競合対策として daemon が返す revision（単調増加する版数）を使い、古い版の結果で新しい状態を上書きしない。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  useActions,
  useConnection,
  useDaemonSessionOwnerGuard,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  SessionSourceInput,
  SessionSourcesResult,
} from '@qwen-code/sdk/daemon';

// 【補足】戻り値: supported（daemon が対応しているか）、sources / revision / hydrated / loading / error、
// refresh・upsert・remove の各操作、owner（この状態が属するセッション所有者スナップショット）。
export function useSessionSources() {
  const actions = useActions();
  const connection = useConnection();
  const guard = useDaemonSessionOwnerGuard();
  // 【補足】セッションが切り替わったら所有者スナップショットを取り直す。非同期処理の完了時に
  // owner.isCurrent() を確認し、切り替え前のセッションの結果を捨てるのに使う。
  const ownerRef = useRef(guard.capture());
  if (!ownerRef.current.isCurrent()) ownerRef.current = guard.capture();
  const owner = ownerRef.current;
  const signals = useWorkspaceEventSignals();
  const supported =
    connection.capabilities?.features.includes('session_sources') === true;
  // 【補足】取得してよい条件: 機能対応・接続済み・セッション ID あり・追いつき（catchingUp）中でない。
  const enabled =
    supported &&
    connection.status === 'connected' &&
    Boolean(connection.sessionId) &&
    !connection.catchingUp;
  // 【補足】state の型は SDK の SessionSourcesResult（revision と sources）に UI 用の項目を足した
  // 交差型（`A & {...}`、両方のプロパティを持つ型）。owner で「どのセッションの状態か」を記録する。
  // revision: -1 は「まだ何も取得していない」を表す。
  const [state, setState] = useState<
    SessionSourcesResult & {
      owner: typeof owner;
      loading: boolean;
      error: string | null;
      hydrated: boolean;
    }
  >({
    owner,
    revision: -1,
    sources: [],
    loading: enabled,
    error: null,
    hydrated: false,
  });
  // 【補足】最新リクエスト番号。古いリクエストの応答（後から届いたもの）を無視するために使う。
  const request = useRef(0);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const id = ++request.current;
    // 【補足】読み込み開始。所有者が変わっていれば前のセッションの一覧を捨てて初期状態から始める。
    setState((previous) => ({
      ...(previous.owner === owner
        ? previous
        : { owner, revision: -1, sources: [], hydrated: false }),
      loading: true,
      error: null,
    }));
    try {
      const result = await actions.listSources();
      if (request.current !== id || !owner.isCurrent()) return;
      // 【補足】手元の状態の revision の方が新しければ（upsert/remove の結果が先に反映済みなど）それを残す。
      setState((previous) => ({
        ...(previous.owner === owner && previous.revision > result.revision
          ? previous
          : { ...result, owner }),
        loading: false,
        error: null,
        hydrated: true,
      }));
    } catch (error) {
      if (request.current !== id || !owner.isCurrent()) return;
      setState((previous) => ({
        ...previous,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [actions, enabled, owner]);

  // 【補足】初回・条件変化時・daemon のイベントで sourcesVersion が変わったときに再取得する。
  // クリーンアップでリクエスト番号を進め、実行中の取得結果を無効化する。
  useEffect(() => {
    void refresh();
    return () => {
      request.current += 1;
    };
  }, [refresh, signals?.sourcesVersion]);

  // 【補足】ソースの追加/更新。daemon の応答で手元の一覧を楽観的に更新（同じ ID を除いて先頭に入れ、
  // 作成日時の新しい順 → ID 順に並べ替え）した後、refresh() で daemon の正式な一覧と同期する。
  // `||` を使った比較関数は「第 1 キーが同じ（0）なら第 2 キーで比較」の意味。
  const upsert = useCallback(
    async (input: SessionSourceInput) => {
      if (!owner.isCurrent())
        throw new Error('Session source owner is no longer available');
      const result = await actions.upsertSource(input);
      if (!owner.isCurrent()) return;
      setState((previous) =>
        previous.owner !== owner || previous.revision > result.revision
          ? previous
          : {
              ...previous,
              revision: result.revision,
              sources: [
                result.source,
                ...previous.sources.filter(
                  (source) => source.id !== result.source.id,
                ),
              ].sort(
                (a, b) =>
                  b.createdAt.localeCompare(a.createdAt) ||
                  a.id.localeCompare(b.id),
              ),
              hydrated: true,
            },
      );
      await refresh();
      return result;
    },
    [actions, owner, refresh],
  );
  // 【補足】ソースの削除。手元の一覧から除いてから refresh() で同期する。
  const remove = useCallback(
    async (id: string) => {
      if (!owner.isCurrent())
        throw new Error('Session source owner is no longer available');
      const result = await actions.removeSource(id);
      if (!owner.isCurrent()) return;
      setState((previous) =>
        previous.owner !== owner || previous.revision > result.revision
          ? previous
          : {
              ...previous,
              revision: result.revision,
              sources: previous.sources.filter((source) => source.id !== id),
            },
      );
      await refresh();
    },
    [actions, owner, refresh],
  );
  // 【補足】state が現在の所有者のものでなければ（セッション切り替え直後など）使わず、既定値を返す。
  const current =
    state.owner === owner && owner.isCurrent() ? state : undefined;
  return {
    supported,
    sources: current?.sources ?? [],
    revision: current?.revision ?? -1,
    hydrated: current?.hydrated ?? false,
    loading: enabled && (current?.loading ?? true),
    error: current?.error ?? null,
    refresh,
    upsert,
    remove,
    owner,
  };
}

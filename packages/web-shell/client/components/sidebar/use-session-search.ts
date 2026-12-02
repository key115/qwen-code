/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション検索ダイアログ（SessionSearchDialog.tsx）用のカスタムフック。
// 信頼済みの全ワークスペース（qualified でない場合はプライマリのみ）と、ワークスペースに属さない
// スタンドアロンセッションを、デーモンの一覧 API でページングしながら集め、さらに 2 文字以上の検索語では
// 本文の全文検索 API の結果（抜粋 snippet 付き）も加える。最後にサイドバーが保持する最新カタログ
// （initialSessions）で上書きし、検索語で絞り込んで更新日時の新しい順に返す。
// サイドバー内のインライン検索（useSessionContentSearch.ts）とは別物で、こちらは全ワークスペース横断。
import { useEffect, useState } from 'react';
import {
  DaemonHttpError,
  type DaemonClient,
  type DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { sessionMatchesGitQuery, sessionMatchesSource } from './sessionSearch';

// 【補足】検索結果 1 件。workspaceCwd が undefined ならスタンドアロンセッション。snippet は本文検索でヒットした抜粋。
export interface SessionSearchEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
  snippet?: string;
}

// 【補足】フックの引数。trusted === false のワークスペースは検索対象外。organizationEnabled はセッション整理機能
// （アーカイブ状態・グループ表示）が有効なデーモンかどうかで、一覧 API に渡すオプションが変わる。
// qualified はワークスペース単位のルート（workspaceByCwd）で複数ワークスペースを扱えるかどうか。
export interface SessionSearchOptions {
  client: DaemonClient | undefined;
  workspaces: readonly {
    cwd: string;
    trusted?: boolean;
    displayName?: string;
  }[];
  initialSessions: readonly DaemonSessionSummary[];
  primaryWorkspaceCwd?: string;
  includeStandalone: boolean;
  source?: string;
  organizationEnabled: boolean;
  qualified: boolean;
  /**
   * Order-insensitive catalog membership (reload token + sorted session ids).
   * A change drops settled content hits for sessions deleted, archived, or
   * renamed while a query is active.
   *
   * 日本語
   * 順序に依存しないカタログのメンバー構成（リロードトークン + ソート済みセッション id）。
   * これが変わると、クエリが有効な間に削除・アーカイブ・リネームされたセッションについての
   * 確定済み本文ヒットを破棄する。
   */
  catalogKey: string;
  query: string;
}

// 【補足】ソースフィルタ。スタンドアロンセッション（cwd なし）は、フィルタ無し・'default'・'standalone' のときだけ表示し、
// それ以外は sessionSearch.ts の sessionMatchesSource に委ねる。
function matchesSource(entry: SessionSearchEntry, source: string | undefined) {
  return entry.workspaceCwd === undefined
    ? source === undefined || source === 'default' || source === 'standalone'
    : sessionMatchesSource(entry.session, source);
}

export function useSessionSearch({
  client,
  workspaces,
  initialSessions,
  primaryWorkspaceCwd,
  includeStandalone,
  source,
  organizationEnabled,
  qualified,
  catalogKey,
  query,
}: SessionSearchOptions) {
  // 【補足】信頼済みワークスペースの cwd を重複排除・ソートして JSON 文字列化したキー（依存配列の比較を安定させる）。
  // 検索語は 200 文字で切り詰め、末尾が上位サロゲートならサロゲートペアを壊さないよう 1 文字削る。
  // key は検索条件すべて（attempt = 再試行回数を含む）を連結したもので、結果がどの条件のものかを判定する。
  const workspaceKey = JSON.stringify(
    [
      ...new Set(
        workspaces
          .filter((item) => item.trusted !== false)
          .map((item) => item.cwd),
      ),
    ].sort(),
  );
  let normalizedQuery = query.trim().slice(0, 200);
  if (/[\uD800-\uDBFF]$/.test(normalizedQuery)) {
    normalizedQuery = normalizedQuery.slice(0, -1);
  }
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([
    workspaceKey,
    primaryWorkspaceCwd,
    includeStandalone,
    source,
    organizationEnabled,
    qualified,
    catalogKey,
    normalizedQuery,
    attempt,
  ]);
  const [state, setState] = useState<{
    key: string;
    client: DaemonClient | undefined;
    entries: SessionSearchEntry[];
    loading: boolean;
    failed: boolean;
  }>();

  // 【補足】検索の本体（非同期）:
  // 1. 各ワークスペースの一覧 API を pageSize 50 で呼び、検索語があれば nextCursor を辿って全ページ取得する
  //    （検索語が空なら 1 ページ目のみ）。ページが届くたびに publish(true) で途中結果を表示する。
  // 2. includeStandalone ならスタンドアロンセッション一覧も同様に取得する。
  // 3. 検索語が 2 文字以上なら本文検索 API も各ワークスペースで呼ぶ。
  // 4. すべて終わったら publish(false)（loading 終了）。どれかが失敗したら failed を立てる。
  // 入力中は 300ms のデバウンス、条件が変わったらクリーンアップでタイマー停止と AbortController による中断を行う。
  useEffect(() => {
    const controller = new AbortController();
    const cwds = (JSON.parse(workspaceKey) as string[]).filter(
      (cwd) => qualified || cwd === primaryWorkspaceCwd,
    );
    const entries = new Map<string, SessionSearchEntry>();
    let failed = false;
    const publish = (loading: boolean) => {
      if (!controller.signal.aborted) {
        setState({
          key,
          client,
          entries: [...entries.values()],
          loading,
          failed,
        });
      }
    };
    // 【補足】結果を Map に追加する。同じセッションが一覧と本文検索の両方から来た場合はマージし、snippet は残す。
    const add = (entry: SessionSearchEntry) => {
      if (entry.session.isArchived || !matchesSource(entry, source)) return;
      const id = JSON.stringify([entry.workspaceCwd, entry.session.sessionId]);
      const previous = entries.get(id);
      entries.set(id, {
        ...previous,
        ...entry,
        snippet: entry.snippet ?? previous?.snippet,
      });
    };
    publish(Boolean(client));
    const run = async () => {
      if (!client) return;
      const tasks = cwds.map(async (cwd) => {
        if (typeof client.listWorkspaceSessionsPage !== 'function') return;
        let cursor: string | undefined;
        const cursors = new Set<string>();
        do {
          const options = {
            pageSize: 50,
            ...(organizationEnabled
              ? {
                  archiveState: 'active' as const,
                  view: 'organized' as const,
                  group: 'all',
                }
              : {}),
            ...(cursor ? { cursor } : {}),
          };
          const page = await (qualified
            ? client.workspaceByCwd(cwd).listWorkspaceSessionsPage(options)
            : client.listWorkspaceSessionsPage(cwd, options));
          if (controller.signal.aborted) return;
          for (const session of page.sessions)
            add({ session, workspaceCwd: cwd });
          if (page.liveMergeFailed || page.truncated) failed = true;
          publish(true);
          cursor = page.nextCursor;
          if (!normalizedQuery || !cursor || cursors.has(cursor)) break;
          cursors.add(cursor);
        } while (!controller.signal.aborted);
      });
      if (
        includeStandalone &&
        typeof client.listStandaloneSessionsPage === 'function'
      ) {
        tasks.push(
          (async () => {
            let cursor: string | undefined;
            const cursors = new Set<string>();
            do {
              const page = await client.listStandaloneSessionsPage({
                pageSize: 50,
                ...(organizationEnabled
                  ? { archiveState: 'active' as const }
                  : {}),
                ...(cursor ? { cursor } : {}),
              });
              if (controller.signal.aborted) return;
              for (const session of page.sessions) add({ session });
              if (page.liveMergeFailed || page.truncated) failed = true;
              publish(true);
              cursor = page.nextCursor;
              if (!normalizedQuery || !cursor || cursors.has(cursor)) break;
              cursors.add(cursor);
            } while (!controller.signal.aborted);
          })(),
        );
      }
      if (
        normalizedQuery.length >= 2 &&
        typeof client.searchWorkspaceSessions === 'function'
      ) {
        tasks.push(
          ...cwds.map(async (cwd) => {
            try {
              const result = await client.searchWorkspaceSessions(
                cwd,
                normalizedQuery,
                {
                  signal: controller.signal,
                },
              );
              if (controller.signal.aborted) return;
              for (const hit of result.results)
                add({ ...hit, workspaceCwd: cwd });
              publish(true);
            } catch (error) {
              // A daemon too old for the content-search route answers 404
              // (501 for an unimplemented route). That is a supported legacy
              // configuration, not a partial failure: degrade to local-only.
              // 本文検索ルートを持たない古いデーモンは 404（ルート未実装なら 501）を返す。これはサポート対象の
              // 旧構成であって部分的な失敗ではないので、ローカルのみの検索に縮退する。
              if (
                error instanceof DaemonHttpError &&
                (error.status === 404 || error.status === 501)
              )
                return;
              throw error;
            }
          }),
        );
      }
      await Promise.all(
        tasks.map(async (task) => {
          try {
            await task;
          } catch {
            failed = true;
          }
        }),
      );
      publish(false);
    };
    const timer = setTimeout(() => void run(), normalizedQuery ? 300 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    client,
    key,
    workspaceKey,
    primaryWorkspaceCwd,
    includeStandalone,
    source,
    organizationEnabled,
    qualified,
    catalogKey,
    normalizedQuery,
  ]);

  // 【補足】ここからは描画のたびに実行される同期処理。現在のキーに対応する結果（current）だけを使い、
  // 古い条件の結果は捨てる。
  const allowed = new Set(JSON.parse(workspaceKey) as string[]);
  const current =
    state?.key === key && state.client === client ? state : undefined;
  const merged = new Map<string, SessionSearchEntry>();
  for (const entry of current?.entries ?? []) {
    merged.set(
      JSON.stringify([entry.workspaceCwd, entry.session.sessionId]),
      entry,
    );
  }
  // The freshly polled catalog wins over a query-time snapshot so an
  // archiving or rename is honoured while the dialog is open; keep the
  // content-search snippet the snapshot contributed.
  // ダイアログを開いている間のアーカイブやリネームを反映するため、新しくポーリングされたカタログを
  // クエリ時点のスナップショットより優先する。ただしスナップショット側が持つ本文検索の抜粋は残す。
  for (const session of initialSessions) {
    const cwd = session.workspaceCwd || primaryWorkspaceCwd;
    if (
      !cwd ||
      !allowed.has(cwd) ||
      (!qualified && cwd !== primaryWorkspaceCwd)
    )
      continue;
    const id = JSON.stringify([cwd, session.sessionId]);
    merged.set(id, {
      session,
      workspaceCwd: cwd,
      snippet: merged.get(id)?.snippet,
    });
  }
  // 【補足】最終的な絞り込み: アーカイブ済みとソース不一致を除き、検索語があれば「本文ヒット（snippet あり）」
  // 「表示名」「セッション id」「git 情報」のいずれかに一致するものを残す。並びは更新日時の新しい順。
  const needle = normalizedQuery.toLowerCase();
  const entries = [...merged.values()]
    .filter(
      (entry) =>
        !entry.session.isArchived &&
        matchesSource(entry, source) &&
        (!needle ||
          entry.snippet !== undefined ||
          entry.session.displayName?.toLowerCase().includes(needle) ||
          entry.session.sessionId.toLowerCase().includes(needle) ||
          sessionMatchesGitQuery(entry.session, needle)),
    )
    .sort((a, b) => {
      const time = (session: DaemonSessionSummary) =>
        Date.parse(session.updatedAt ?? session.createdAt ?? '') || 0;
      return time(b.session) - time(a.session);
    });
  return {
    entries,
    loading: current?.loading ?? Boolean(client),
    failed: current?.failed ?? false,
    retry: () => setAttempt((value) => value + 1),
  };
}

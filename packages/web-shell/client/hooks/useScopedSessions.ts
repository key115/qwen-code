// 【補足】このファイルの役割: セッション一覧を「対象ワークスペース（cwd）指定あり/なし」で切り替えて取得するフック。
// - workspaceCwd なし: 現在の（プライマリ）ワークスペースの一覧を useWebShellSessions（legacy ルート）で取得し、それをそのまま返す。
// - workspaceCwd あり: 指定ワークスペースの一覧を useSessionCatalogQuery（qualified ルート）で取得し、
//   削除・解放（release）もそのワークスペース向けの API で行う。
// どちらの場合も戻り値の形を揃え、呼び出し側が分岐を意識せずに使えるようにしている。
// 主な呼び出し元: client/components/SplitView.tsx、client/components/SessionOverviewPanel.tsx、
// client/components/dialogs/ResumeDialog.tsx・DeleteSessionDialog.tsx・ReleaseSessionDialog.tsx。
import { useCallback, useContext, useMemo } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionArchiveState } from '@qwen-code/sdk/daemon';
import { WEB_SHELL_SESSION_SOURCE_TYPE } from '../constants/sessions';
import {
  useSessionCatalogController,
  useSessionCatalogQuery,
  useWebShellSessions,
} from '../session-catalog/session-catalog-hooks';
import type { SessionCatalogQuery } from '../session-catalog/session-catalog-store';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';

// 【補足】一覧取得オプション。autoLoad=マウント時に自動取得するか、enabled=取得を有効にするか、
// maxAgeMs=キャッシュを新鮮とみなす期間【推測】、pageSize=1 ページの件数、archiveState=アーカイブ状態の絞り込み、
// view/group=整理済み表示とグループ指定、pollIntervalMs=定期再取得の間隔。
interface ScopedSessionsOptions {
  autoLoad?: boolean;
  enabled?: boolean;
  maxAgeMs?: number;
  pageSize?: number;
  archiveState?: DaemonSessionArchiveState;
  view?: 'organized';
  group?: string;
  pollIntervalMs?: number;
  /** `null` queries every source type; omitted keeps the sidebar default. （`null` なら全ソース種別を照会し、省略時はサイドバーの既定値（Web Shell 由来のセッション）を使う） */
  sourceType?: string | null;
  /** List live bridge sessions only, so closed history cannot hide them. （稼働中のブリッジセッションだけを一覧し、閉じた履歴に埋もれて見えなくならないようにする） */
  liveOnly?: boolean;
}

export function useScopedSessions(
  workspaceCwd: string | undefined,
  options: ScopedSessionsOptions = {},
) {
  const generatedUiOwner = useContext(McpAppGeneratedUiOwnerContext);
  const {
    autoLoad = false,
    enabled = true,
    maxAgeMs,
    pageSize,
    archiveState,
    view,
    group,
    pollIntervalMs,
    liveOnly,
    sourceType: sourceTypeOption,
  } = options;
  // 【補足】sourceType の 3 状態: null → undefined（絞り込みなし）、undefined（省略）→ 既定の Web Shell ソース種別、
  // 文字列 → その種別。`??` は左辺が null/undefined のときだけ右辺を使う演算子だが、null は先に分岐で除いている。
  const sourceType =
    sourceTypeOption === null
      ? undefined
      : (sourceTypeOption ?? WEB_SHELL_SESSION_SOURCE_TYPE);
  // 【補足】React のフックは条件付きで呼べない（呼び出し順を毎回同じにする必要がある）ため、
  // primary と scoped の両方を常に呼び、enabled で片方だけを実際に動かす。
  // `...(cond ? { key } : {})` は値があるときだけプロパティを追加する書き方（undefined のキーを作らない）。
  const primary = useWebShellSessions({
    autoLoad,
    enabled: enabled && !workspaceCwd,
    maxAgeMs,
    pageSize,
    archiveState,
    view,
    group,
    ...(sourceType !== undefined ? { sourceType } : {}),
    ...(liveOnly === true ? { liveOnly: true } : {}),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
  });
  const primaryDeleteSession = primary.deleteSession;
  const primaryDeleteSessions = primary.deleteSessions;
  const primaryReleaseSessionAction = primary.releaseSessionAction;
  const workspace = useWorkspace();
  const controller = useSessionCatalogController(workspace.client);
  const query = useMemo<SessionCatalogQuery | undefined>(
    () =>
      workspaceCwd
        ? {
            routeKind: 'qualified',
            workspaceCwd,
            options: {
              ...(pageSize !== undefined ? { pageSize } : {}),
              ...(archiveState !== undefined ? { archiveState } : {}),
              ...(view !== undefined ? { view } : {}),
              ...(group !== undefined ? { group } : {}),
              ...(sourceType !== undefined ? { sourceType } : {}),
              ...(liveOnly === true ? { liveOnly: true } : {}),
            },
          }
        : undefined,
    [archiveState, group, liveOnly, pageSize, sourceType, view, workspaceCwd],
  );
  const scoped = useSessionCatalogQuery(workspace.client, query, {
    autoLoad,
    enabled: enabled && Boolean(workspaceCwd),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
  });
  const reloadScopedPage = scoped.reload;
  const reloadScoped = useCallback(async () => {
    const page = await reloadScopedPage();
    return page?.sessions ?? [];
  }, [reloadScopedPage]);
  // 【補足】複数セッション削除。cwd 指定なしならプライマリ側の削除に委譲する。
  // cwd 指定ありの場合:
  // 1. MCP App の生成 UI 所有者に削除を事前通知し、無効化関数を受け取る（captureSessionDeletion）
  // 2. 指定ワークスペースの API で削除を実行する
  // 3. 削除済み・既に存在しないセッションに紐づく生成 UI を無効化する
  // 4. 成否にかかわらず（finally）そのワークスペースの一覧キャッシュを無効化し、再取得を促す
  const deleteSessions = useCallback(
    async (sessionIds: string[]) => {
      if (!workspaceCwd) return primaryDeleteSessions(sessionIds);
      try {
        const invalidateDeleted =
          generatedUiOwner?.captureSessionDeletion(workspaceCwd);
        const result = await workspace.client
          .workspaceByCwd(workspaceCwd)
          .deleteSessionsData(sessionIds);
        invalidateDeleted?.([...result.removed, ...result.notFound]);
        return result;
      } finally {
        controller.invalidateWorkspace(workspaceCwd);
      }
    },
    [
      controller,
      generatedUiOwner,
      primaryDeleteSessions,
      workspace.client,
      workspaceCwd,
    ],
  );
  // 【補足】単一削除は複数削除のラッパー。エラーがあれば最初のエラーを例外として投げ、
  // 削除できた（または既に無かった）なら true を返す。
  const deleteSession = useCallback(
    async (sessionId: string) => {
      if (!workspaceCwd) return primaryDeleteSession(sessionId);
      const result = await deleteSessions([sessionId]);
      if (result.errors.length > 0) throw new Error(result.errors[0]!.error);
      return result.removed.length > 0 || result.notFound.length > 0;
    },
    [deleteSessions, primaryDeleteSession, workspaceCwd],
  );
  // 【補足】セッションの解放（release）はプライマリ側のアクションを使い、cwd 指定時は一覧キャッシュも無効化する。
  // プライマリ側に解放アクションが無い場合は戻り値で releaseSession を undefined にする（下の return を参照）。
  const releaseSession = useCallback(
    async (sessionId: string) => {
      try {
        return await primaryReleaseSessionAction?.(sessionId);
      } finally {
        if (workspaceCwd) controller.invalidateWorkspace(workspaceCwd);
      }
    },
    [controller, primaryReleaseSessionAction, workspaceCwd],
  );

  if (!workspaceCwd) return primary;
  return {
    data: scoped.page ? scoped.sessions : undefined,
    sessions: scoped.sessions,
    loading: scoped.loading,
    error: scoped.error,
    reload: reloadScoped,
    // Page-completeness markers, mirrored from the primary branch so a
    // workspace-locked split call site can read them off the union without a
    // TS2339: the prune guard needs them to tell "not in this page" from
    // "gone".
    // ページの完全性を示すマーカー。プライマリ側の分岐と同じ形にしておくことで、ワークスペース固定の
    // split 表示の呼び出し箇所がユニオン型から TS2339（プロパティが存在しない）エラーなしで読める。
    // 剪定（prune）ガードは「このページに含まれていないだけ」と「本当に消えた」を区別するのにこれらを必要とする。
    nextCursor: scoped.nextCursor,
    liveMergeFailed: scoped.liveMergeFailed,
    truncated: scoped.truncated,
    // Same reason: a stale-retained scoped page is not proof of absence.
    // 同じ理由: 古いまま保持されているスコープ付きページは、そこに無いことの証明にはならない。
    stale: scoped.stale,
    deleteSession,
    deleteSessions,
    releaseSession: primaryReleaseSessionAction ? releaseSession : undefined,
  };
}

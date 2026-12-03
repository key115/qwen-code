/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type {
  DaemonSessionArchiveState,
  DaemonSessionExportFormat,
} from '@qwen-code/sdk/daemon';
import { useOptionalDaemonActions } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';

// 【補足】このファイルの役割: ワークスペースのセッション（会話履歴）一覧をページ単位で読み込み、
// 削除・一括削除・エクスポート・アーカイブ/アーカイブ解除、およびセッションの読み込み/再開/新規作成/解放
// の操作関数をまとめて返す React フック。daemon-react-sdk.ts では useSessions として公開される。
// 一覧系の操作は DaemonWorkspaceProvider の actions、セッションの接続系（loadSession 等）は
// DaemonSessionProvider の actions（useOptionalDaemonActions。Provider 外では undefined）から取る。

// 【補足】一覧取得のオプション。pageSize/cursor はページング（cursor は前ページの nextCursor）、
// view/group/sourceType は整理済みビュー・グループ・作成元種別による絞り込み【推測】。
export interface DaemonSessionsOptions extends DaemonResourceOptions {
  pageSize?: number;
  cursor?: string;
  /** Which session directory to list. Defaults to the daemon's `active`. （一覧するセッションディレクトリ。省略時はデーモン既定の `active`） */
  archiveState?: DaemonSessionArchiveState;
  view?: 'organized';
  group?: string;
  sourceType?: string;
}

export function useDaemonSessions(options: DaemonSessionsOptions = {}) {
  const {
    pageSize,
    cursor,
    archiveState,
    view,
    group,
    sourceType,
    ...resourceOptions
  } = options;
  const workspace = useDaemonWorkspace();
  const sessionActions = useOptionalDaemonActions();
  const load = useCallback(() => {
    const listOptions = {
      ...(pageSize !== undefined ? { pageSize } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(archiveState !== undefined ? { archiveState } : {}),
      ...(view !== undefined ? { view } : {}),
      ...(group !== undefined ? { group } : {}),
      ...(sourceType !== undefined ? { sourceType } : {}),
    };
    return workspace.actions.listSessionsPage(listOptions);
  }, [
    archiveState,
    cursor,
    group,
    pageSize,
    sourceType,
    view,
    workspace.actions,
  ]);
  // 【補足】`!!x` は値を真偽値に変換する慣用句。ワークスペースが決まるまでは取得しない。
  const workspaceReady = !!workspace.workspaceCwd;
  const result = useDaemonResource(load, {
    ...resourceOptions,
    enabled: (resourceOptions.enabled ?? true) && workspaceReady,
  });
  // 【補足】外部向けの reload はページ全体ではなくセッション配列だけを返す（data もセッション配列に揃えている）。
  const reloadPage = result.reload;
  const reload = useCallback(async () => {
    const reloaded = await reloadPage();
    return reloaded?.sessions;
  }, [reloadPage]);
  const page = result.data;
  const sessions = page?.sessions ?? [];
  // 【補足】変更系操作は成功（または一括削除で何らかの変化があった）ときだけ一覧を再読み込みする。
  // reload() の Promise は待たずに結果を返す（一覧の更新はバックグラウンドで反映される）。
  const deleteSession = useCallback(
    async (sessionId: string) => {
      const removed = await workspace.actions.deleteSession(sessionId);
      if (removed) reload();
      return removed;
    },
    [workspace.actions, reload],
  );
  const deleteSessions = useCallback(
    async (sessionIds: string[]) => {
      const res = await workspace.actions.deleteSessions(sessionIds);
      if (res.removed.length > 0 || res.notFound.length > 0) reload();
      return res;
    },
    [workspace.actions, reload],
  );
  const exportSession = useCallback(
    (sessionId: string, format: DaemonSessionExportFormat = 'html') =>
      workspace.actions.exportSession(sessionId, format),
    [workspace.actions],
  );
  const archiveSession = useCallback(
    async (sessionId: string) => {
      const archived = await workspace.actions.archiveSession(sessionId);
      if (archived) reload();
      return archived;
    },
    [workspace.actions, reload],
  );
  const unarchiveSession = useCallback(
    async (sessionId: string) => {
      const unarchived = await workspace.actions.unarchiveSession(sessionId);
      if (unarchived) reload();
      return unarchived;
    },
    [workspace.actions, reload],
  );
  // 【補足】liveMergeFailed: 実行中（ライブ）セッションの情報を一覧に合成できなかったか【推測】。
  // truncated: 一覧が上限で打ち切られたか。
  return {
    ...result,
    data: page !== undefined ? sessions : undefined,
    reload,
    sessions,
    nextCursor: page?.nextCursor,
    liveMergeFailed: page?.liveMergeFailed === true,
    truncated: page?.truncated === true,
    loadSession: sessionActions?.loadSession,
    resumeSession: sessionActions?.resumeSession,
    newSession: sessionActions?.newSession,
    releaseSession: sessionActions?.releaseSession,
    deleteSession,
    deleteSessions,
    exportSession,
    archiveSession,
    unarchiveSession,
  };
}

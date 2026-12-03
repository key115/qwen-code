/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type {
  DaemonWorkspaceCapability,
  DaemonWorkspaceRemovalActivity,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: ワークスペース削除フロー（確認→削除→エラー別の分岐と再試行）を
// まとめた React カスタムフック。UI テキストは持たず、状態と操作関数だけを返す。
// 呼び出し元: components/sidebar/WebShellSidebar.tsx、./WorkspacesOverviewPanel.tsx、
// ./WorkspaceHostProjects.tsx。描画は ./WorkspaceRemovalDialog.tsx が担当する。

export interface UseWorkspaceRemovalOptions {
  /** The daemon mutation; the sidebar and the Workspaces panel share it. （daemon への削除リクエスト。サイドバーとワークスペースパネルで共通） */
  removeWorkspace: (
    workspaceId: string,
    options: { force: boolean },
  ) => Promise<unknown>;
  /**
   * Runs after the daemon confirmed the removal (directly, or via the
   * `workspace_mismatch` answer that means it was already gone). The caller
   * reconciles its own view — capability refresh, catalog invalidation,
   * selection. The hook clears its dialog state afterwards.
   *
   * 日本語
   * daemon が削除を確定した後（直接成功、または「既に存在しない」を意味する
   * `workspace_mismatch` 応答の場合）に実行される。呼び出し側は自身の表示を再調整する
   * （capabilities の再取得、カタログの無効化、選択状態の更新など）。その後フックが
   * ダイアログの状態をクリアする。
   */
  onRemoved: (removed: DaemonWorkspaceCapability) => Promise<void> | void;
  onError: (error: unknown, message: string) => void;
  /** Localized message for `onError`; the hook itself renders no text. （`onError` に渡すローカライズ済みメッセージ。フック自身は文字列を描画しない） */
  errorMessage: string;
  /**
   * Refuses the forced retry for a candidate (e.g. the active session lives
   * in it). Mirrors the dialog's disabled state so a stale click cannot
   * bypass it.
   *
   * 日本語
   * 特定の候補に対する強制再試行を拒否する（例: アクティブなセッションがそのワークスペースにある）。
   * ダイアログの無効化状態と対応させ、古い（stale な）クリックで回避されないようにする。
   */
  blockForce?: (candidate: DaemonWorkspaceCapability) => boolean;
}

export interface WorkspaceRemovalController {
  candidate: DaemonWorkspaceCapability | null;
  activity: DaemonWorkspaceRemovalActivity | null;
  submitting: boolean;
  remoteInProgress: boolean;
  /** Opens the dialog for one workspace; ignored while a removal runs. （1 つのワークスペースについてダイアログを開く。削除実行中は無視） */
  request: (candidate: DaemonWorkspaceCapability) => void;
  confirm: () => Promise<void>;
  dismiss: () => void;
}

/**
 * The workspace-removal flow shared by the sidebar rows and the Workspaces
 * panel: confirm → remove, `workspace_busy` (409) surfaces the daemon's
 * activity report and arms a forced retry, `workspace_mismatch` (400) means
 * the workspace is already gone and reconciles, and
 * `workspace_removal_in_progress` / `workspace_registration_in_progress`
 * retry briefly while another writer converges.
 *
 * 日本語
 * サイドバーの行とワークスペースパネルで共有するワークスペース削除フロー:
 * 確認 → 削除。`workspace_busy`（409）なら daemon の稼働状況レポートを表示して強制再試行を
 * 準備し、`workspace_mismatch`（400）なら既に削除済みとみなして再調整する。
 * `workspace_removal_in_progress` / `workspace_registration_in_progress` の場合は、
 * 別の書き込み処理が収束するまで短時間再試行する。
 */
export function useWorkspaceRemoval(
  options: UseWorkspaceRemovalOptions,
): WorkspaceRemovalController {
  // Callers pass fresh option closures every render; reading them through a
  // ref keeps the controller's identity stable across renders that change
  // nothing, so consumers can key memos (the panel's column definitions)
  // on it without rebuilding per render.
  // 日本語: 呼び出し側は毎レンダーで新しいオプションのクロージャを渡してくる。ref 経由で読むことで、
  // 何も変わらないレンダーではコントローラーの同一性（identity）を保ち、利用側がそれを
  // メモ化（パネルの列定義など）のキーにしても毎回作り直さずに済む。
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [candidate, setCandidate] = useState<DaemonWorkspaceCapability | null>(
    null,
  );
  const [activity, setActivity] =
    useState<DaemonWorkspaceRemovalActivity | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [remoteInProgress, setRemoteInProgress] = useState(false);
  const mountedRef = useRef(false);
  const dismissedRef = useRef(false);
  // 【補足】mountedRef: アンマウント後に setState しないためのフラグ。
  // dismissedRef: ユーザーがダイアログを閉じたら、進行中の再試行ループを打ち切るためのフラグ。

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dismissedRef.current = true;
    };
  }, []);

  const handleRemoved = useCallback(
    async (removed: DaemonWorkspaceCapability) => {
      await optionsRef.current.onRemoved(removed);
      if (!mountedRef.current) return;
      setCandidate(null);
      setActivity(null);
      setRemoteInProgress(false);
    },
    [],
  );

  const request = useCallback(
    (next: DaemonWorkspaceCapability) => {
      if (submitting) return;
      dismissedRef.current = false;
      setActivity(null);
      setRemoteInProgress(false);
      setCandidate(next);
    },
    [submitting],
  );

  const dismiss = useCallback(() => {
    dismissedRef.current = true;
    setCandidate(null);
    setActivity(null);
    setRemoteInProgress(false);
  }, []);

  // 【補足】confirm の流れ:
  // 1. activity（稼働状況）を既に受け取っていれば force=true（強制削除）で送る
  // 2. 成功 → handleRemoved() で呼び出し側へ通知し、状態をクリア
  // 3. 409 workspace_busy → activity を保存してダイアログに表示（次回 confirm で強制削除）
  // 4. 400 workspace_mismatch → 既に存在しないので削除成功として扱う
  // 5. 409 *_in_progress → 250ms 間隔で最大 20 回（約 5 秒）再試行。途中で busy / mismatch に
  //    変われば上と同じ扱い、それ以外のエラーなら打ち切って onError
  // 6. それ以外のエラー → onError
  const confirm = useCallback(async () => {
    const { removeWorkspace, onError, errorMessage, blockForce } =
      optionsRef.current;
    if (!candidate || submitting) return;
    const force = activity !== null;
    if (force && blockForce?.(candidate)) return;
    setSubmitting(true);
    try {
      await removeWorkspace(candidate.id, { force });
      await handleRemoved(candidate);
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof DaemonHttpError) {
        const body = error.body as
          | {
              code?: unknown;
              activity?: DaemonWorkspaceRemovalActivity;
            }
          | undefined;
        if (
          error.status === 409 &&
          body?.code === 'workspace_busy' &&
          body.activity
        ) {
          setActivity(body.activity);
          return;
        }
        if (error.status === 400 && body?.code === 'workspace_mismatch') {
          await handleRemoved(candidate);
          return;
        }
        if (
          error.status === 409 &&
          (body?.code === 'workspace_removal_in_progress' ||
            body?.code === 'workspace_registration_in_progress')
        ) {
          setRemoteInProgress(true);
          let lastError: unknown = error;
          let exhaustedTransientRetries = true;
          for (let attempt = 0; attempt < 20; attempt++) {
            if (!mountedRef.current || dismissedRef.current) {
              return;
            }
            await new Promise((resolve) => window.setTimeout(resolve, 250));
            if (!mountedRef.current || dismissedRef.current) {
              return;
            }
            try {
              await removeWorkspace(candidate.id, { force });
              await handleRemoved(candidate);
              return;
            } catch (retryError) {
              if (!mountedRef.current) return;
              lastError = retryError;
              if (retryError instanceof DaemonHttpError) {
                const retryBody = retryError.body as
                  | {
                      code?: unknown;
                      activity?: DaemonWorkspaceRemovalActivity;
                    }
                  | undefined;
                if (
                  retryError.status === 400 &&
                  retryBody?.code === 'workspace_mismatch'
                ) {
                  await handleRemoved(candidate);
                  return;
                }
                if (
                  retryError.status === 409 &&
                  retryBody?.code === 'workspace_busy' &&
                  retryBody.activity
                ) {
                  setRemoteInProgress(false);
                  setActivity(retryBody.activity);
                  return;
                }
                if (
                  retryError.status === 409 &&
                  (retryBody?.code === 'workspace_removal_in_progress' ||
                    retryBody?.code === 'workspace_registration_in_progress')
                ) {
                  continue;
                }
              }
              exhaustedTransientRetries = false;
              break;
            }
          }
          if (!mountedRef.current || dismissedRef.current) {
            return;
          }
          setRemoteInProgress(false);
          onError(
            exhaustedTransientRetries
              ? new Error(
                  'Workspace removal remained in progress after retries.',
                )
              : lastError,
            errorMessage,
          );
          return;
        }
      }
      onError(error, errorMessage);
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }, [activity, candidate, handleRemoved, submitting]);

  // A stable controller identity: consumers put it in memo dependencies
  // (the panel's column definitions), and a fresh object per render would
  // rebuild those on every render — remounting every table cell and
  // re-firing their fetches.
  // 日本語: コントローラーの同一性を安定させる。利用側はこれを memo の依存配列（パネルの列定義）に
  // 入れており、毎レンダー新しいオブジェクトを返すと列定義が毎回作り直され、テーブルのセルが
  // すべて再マウントされてフェッチが再発火してしまう。
  return useMemo(
    () => ({
      candidate,
      activity,
      submitting,
      remoteInProgress,
      request,
      confirm,
      dismiss,
    }),
    [
      candidate,
      activity,
      submitting,
      remoteInProgress,
      request,
      confirm,
      dismiss,
    ],
  );
}

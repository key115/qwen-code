/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
// 【補足】このファイルの役割: 未信頼（untrusted）ワークスペースに「信頼する」操作を行い、
// daemon 側でそのワークスペースが trusted と報告されるまで待つ React カスタムフック。
// 呼び出し元: components/workspaces/WorkspacesOverviewPanel.tsx、
// components/sidebar/WebShellSidebar.tsx。
// 戻り値の trustPendingCwd（処理中の cwd、無ければ null）で UI はボタンの無効化やスピナー表示を行う。
import type {
  DaemonClient,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';

/**
 * A trust grant is written to the daemon's trust file at once, but the
 * capabilities payload reflects each workspace's runtime, which the daemon
 * rebuilds asynchronously. Poll until the rebuild shows up, bounded so a
 * failed reconcile still returns the action to a clickable state.
 *
 * 日本語
 * 信頼付与（trust grant）は daemon の trust ファイルへ即座に書き込まれるが、capabilities の
 * ペイロードは各ワークスペースのランタイム状態を反映しており、daemon はそれを非同期に
 * 再構築する。再構築が反映されるまでポーリングする。ただし上限時間を設け、再調整（reconcile）が
 * 失敗した場合でも操作ボタンがクリック可能な状態に戻るようにする。
 */
const TRUST_APPLY_POLL_MS = 1_000;
const TRUST_APPLY_TIMEOUT_MS = 30_000;

export interface UseWorkspaceTrustGrantOptions {
  client: DaemonClient;
  workspaces: readonly DaemonWorkspaceCapability[];
  refreshCapabilities?: () => Promise<unknown>;
  onError: (error: unknown, message: string) => void;
  errorMessage: string;
}

export interface WorkspaceTrustGrantState {
  trustPendingCwd: string | null;
  grantTrust: (ws: DaemonWorkspaceCapability) => void;
}

export function useWorkspaceTrustGrant({
  client,
  workspaces,
  refreshCapabilities,
  onError,
  errorMessage,
}: UseWorkspaceTrustGrantOptions): WorkspaceTrustGrantState {
  const [trustPendingCwd, setTrustPendingCwd] = useState<string | null>(null);
  const [trustTick, setTrustTick] = useState(0);
  const trustDeadlineRef = useRef(0);
  const clientRef = useRef(client);
  const refreshRef = useRef(refreshCapabilities);
  // 【補足】client / refreshCapabilities を ref に保持し、非同期処理やタイマーのコールバックが
  // 常に最新の値を参照できるようにする（古いクロージャ（stale closure）を掴まないための定番手法）。

  useEffect(() => {
    clientRef.current = client;
    refreshRef.current = refreshCapabilities;
  }, [client, refreshCapabilities]);

  // 【補足】grantTrust の流れ:
  // 1. 既に別の付与処理中なら何もしない（多重実行防止）
  // 2. 期限（現在時刻 + 30 秒）を設定し、処理中の cwd を記録
  // 3. daemon の grantWorkspaceTrust() を呼ぶ。失敗したら状態を戻して onError で通知
  // 4. 成功したら capabilities を再取得（失敗は握りつぶし、下の useEffect のポーリングに任せる）
  // `void (async () => {...})()` は戻り値の Promise を意図的に待たない即時実行の非同期関数。
  const grantTrust = useCallback(
    (ws: DaemonWorkspaceCapability) => {
      if (trustPendingCwd !== null) return;
      trustDeadlineRef.current = Date.now() + TRUST_APPLY_TIMEOUT_MS;
      setTrustPendingCwd(ws.cwd);
      void (async () => {
        try {
          await clientRef.current.workspaceByCwd(ws.cwd).grantWorkspaceTrust();
        } catch (error) {
          setTrustPendingCwd(null);
          onError(error, errorMessage);
          return;
        }
        void refreshRef.current?.().catch(() => {});
      })();
    },
    [errorMessage, onError, trustPendingCwd],
  );

  // Clears once the granted workspace reports trusted, or at the deadline.
  // The timer re-arms itself rather than relying on the polled payload to
  // change: a refresh that fails leaves `workspaces` untouched, and the
  // deadline must still be reached so the control becomes clickable again.
  // 日本語: 付与したワークスペースが trusted と報告されるか、期限に達した時点で解除する。
  // タイマーはポーリング結果の変化に頼らず自分自身を再設定する。再取得が失敗すると
  // `workspaces` は変わらないままだが、それでも期限には到達してコントロールが再びクリック可能に
  // なる必要があるため（trustTick を増やして effect を再実行させる）。
  useEffect(() => {
    if (trustPendingCwd === null) return;
    const entry = workspaces.find((ws) => ws.cwd === trustPendingCwd);
    if (entry?.trusted || Date.now() >= trustDeadlineRef.current) {
      setTrustPendingCwd(null);
      return;
    }
    const timer = setTimeout(() => {
      void refreshRef.current?.().catch(() => {});
      setTrustTick((tick) => tick + 1);
    }, TRUST_APPLY_POLL_MS);
    return () => clearTimeout(timer);
  }, [trustPendingCwd, trustTick, workspaces]);

  return { trustPendingCwd, grantTrust };
}

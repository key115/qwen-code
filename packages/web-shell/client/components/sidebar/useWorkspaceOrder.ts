import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { readWorkspaceOrder, writeWorkspaceOrder } from './workspaceOrder';

// 【補足】このファイルの役割: サイドバーに並ぶワークスペース（プロジェクト）の
// 表示順を読み込み・保存する React カスタムフック useWorkspaceOrder を提供する。
// - デーモンが 'workspace_order' 機能を広告している場合（serverEnabled）はサーバー側
//   （DaemonClient.getWorkspaceOrder / setWorkspaceOrder）に保存する。
// - そうでなければブラウザの localStorage（./workspaceOrder.ts）に保存する。
// 主な呼び出し元: components/sidebar/WebShellSidebar.tsx（並べ替え UI のドラッグ＆ドロップ・
// 上下移動ボタン）。取得した order は workspaceOrder.ts の orderWorkspaces() で適用される。

// 【補足】戻り値:
// - order: 保存済みの cwd（作業ディレクトリ）の順序配列
// - canReorder: 読み込み完了かつ保存中でないときだけ true（多重保存を防ぐ）
// - saveOrder(next): 楽観的更新（optimistic update）で新しい順序を即反映し、保存失敗時は元に戻す
export function useWorkspaceOrder({
  client,
  scope,
  primaryWorkspaceCwd,
  serverEnabled,
  onError,
}: {
  client: Pick<DaemonClient, 'getWorkspaceOrder' | 'setWorkspaceOrder'>;
  scope: string;
  primaryWorkspaceCwd: string | undefined;
  serverEnabled: boolean;
  onError: (error: unknown) => void;
}) {
  // 【補足】owner は「どのクライアント・スコープ・保存先に対する状態か」を表す識別オブジェクト。
  // useMemo で依存値が変わったときだけ新しいオブジェクトになるため、参照比較（===）で
  // 「状態が今の owner のものか」を判定できる。接続先やワークスペースが切り替わった後に
  // 古い非同期処理の結果が新しい画面へ書き込まれる競合（race condition）を防ぐための仕組み。
  const serverScope = serverEnabled ? primaryWorkspaceCwd : undefined;
  const owner = useMemo(
    () => ({ client, scope, serverEnabled, serverScope }),
    [client, scope, serverEnabled, serverScope],
  );
  // 【補足】activeOwner: 現在マウント中で有効な owner。アンマウント・切り替え時に undefined になり、
  // 遅れて完了した Promise がこれと比較して自分が古いかどうかを判断する。
  // pendingOwner: 保存処理が進行中の owner（同じ owner での二重保存を防ぐ）。
  // reportError: onError を ref に入れ、useEffect/useCallback の依存配列に含めずに最新版を呼べるようにする。
  const activeOwner = useRef<typeof owner | undefined>(owner);
  activeOwner.current = owner;
  const pendingOwner = useRef<typeof owner | undefined>(undefined);
  const reportError = useRef(onError);
  reportError.current = onError;
  const [state, setState] = useState(() => ({
    owner,
    order: serverEnabled ? ([] as string[]) : readWorkspaceOrder(scope),
    ready: !serverEnabled,
    saving: false,
  }));

  // 【補足】owner が変わるたびに状態を初期化し、サーバー保存モードなら順序を非同期に取得する。
  // cancelled フラグはクリーンアップ（次の effect 実行またはアンマウント）後に届いた
  // 結果を捨てるためのもの（AbortController を使わない簡易キャンセル）。
  useEffect(() => {
    activeOwner.current = owner;
    const initial = {
      owner,
      order: serverEnabled ? ([] as string[]) : readWorkspaceOrder(scope),
      ready: !serverEnabled,
      saving: false,
    };
    setState(initial);
    let cancelled = false;
    if (serverEnabled) {
      void client
        .getWorkspaceOrder()
        .then(({ cwds }) => {
          if (!cancelled) setState({ ...initial, order: cwds, ready: true });
        })
        .catch((error: unknown) => {
          if (!cancelled) reportError.current(error);
        });
    }
    return () => {
      cancelled = true;
      if (activeOwner.current === owner) activeOwner.current = undefined;
    };
  }, [client, scope, serverEnabled, owner]);

  // 【補足】state.owner !== owner の場合は、owner 切り替え直後で effect がまだ走っていない
  // 1 回目の描画。古い順序を見せないよう空配列を返し、並べ替えも禁止する。
  const canReorder = state.owner === owner && state.ready && !state.saving;
  const order = state.owner === owner ? state.order : [];
  const saveOrder = useCallback(
    async (next: string[]) => {
      if (!canReorder || pendingOwner.current === owner) return;
      pendingOwner.current = owner;
      // 【補足】楽観的更新: 先に画面へ新しい順序を反映し、保存に失敗したら previous へロールバックする。
      const previous = state.order;
      setState({ owner, order: next, ready: true, saving: true });
      try {
        if (serverEnabled) await client.setWorkspaceOrder(next);
        else writeWorkspaceOrder(scope, next);
      } catch (error) {
        if (activeOwner.current === owner) {
          setState({ owner, order: previous, ready: true, saving: false });
          reportError.current(error);
        }
      } finally {
        if (pendingOwner.current === owner) pendingOwner.current = undefined;
        if (activeOwner.current === owner)
          setState((current) => ({ ...current, saving: false }));
      }
    },
    [canReorder, owner, state.order, serverEnabled, client, scope],
  );

  return { order, canReorder, saveOrder };
}

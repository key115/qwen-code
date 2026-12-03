// 【補足】このファイルの役割: daemon に「利用可能なモデル一覧の再読み込み」を要求する
// フック。実行中フラグ（refreshing）とエラー文言（error）を UI に提供する。
// 主な利用側: client/components/ModelRefreshControl.tsx、client/components/ChatPane.tsx、
// client/App.tsx。実際の要求は daemon-react-sdk の actions.refreshModels()。
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  useActions,
  useConnection,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { sessionContextKey } from '../daemon/session/session-context.js';

export function useModelRefresh(
  beforeRefresh?: Parameters<DaemonSessionActions['refreshModels']>[0],
) {
  const actions = useActions();
  const connection = useConnection();
  const ownerGuard = useDaemonSessionOwnerGuard();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const generation = useRef(0);
  const contextKey = sessionContextKey(connection.sessionContext);
  // 【補足】セッション/ワークスペース/コンテキストが切り替わったら状態をリセットする。
  // generation（世代番号）を進めることで、切り替え前に開始した要求の結果が
  // 後から届いても無視される（古い応答による状態上書きを防ぐ）。
  // useLayoutEffect は描画前に同期実行されるため、旧状態が一瞬表示されるのを避けられる。
  useLayoutEffect(() => {
    generation.current += 1;
    pending.current = false;
    setRefreshing(false);
    setError(undefined);
    return () => {
      generation.current += 1;
    };
  }, [connection.sessionId, connection.workspaceCwd, contextKey]);
  // 【補足】localOnly=true のときは beforeRefresh（再読み込み前の追加処理）を渡さない。
  // 手順: 1) 実行中なら二重起動しない 2) 世代番号と所有者（owner）を記録
  // 3) refreshModels を await 4) 世代と所有者がまだ現在のものならエラーを表示
  // 5) 世代が一致する場合だけ実行中フラグを下ろす。
  const refresh = useCallback(
    async (localOnly: boolean) => {
      if (pending.current) return;
      pending.current = true;
      const request = ++generation.current;
      const owner = ownerGuard.capture();
      setRefreshing(true);
      setError(undefined);
      try {
        await actions.refreshModels(localOnly ? undefined : beforeRefresh);
      } catch (err) {
        if (request === generation.current && owner.isCurrent()) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (request === generation.current) {
          pending.current = false;
          setRefreshing(false);
        }
      }
    },
    [actions, beforeRefresh, ownerGuard],
  );
  const refreshAll = useCallback(() => refresh(false), [refresh]);
  const refreshLocal = useCallback(() => refresh(true), [refresh]);
  // 【補足】接続済み・ワークスペース種別のセッション・daemon が
  // 'workspace_model_reload' 機能を公開している場合だけ再読み込みを提供する。
  // 利用不可なら refresh/refreshLocal は undefined になり、UI 側でボタンを隠せる。
  const available =
    connection.status === 'connected' &&
    (!connection.sessionContext ||
      connection.sessionContext.kind === 'workspace') &&
    connection.capabilities?.features.includes('workspace_model_reload');
  return useMemo(
    () => ({
      refresh: available ? refreshAll : undefined,
      refreshLocal: available ? refreshLocal : undefined,
      refreshing,
      error,
    }),
    [available, refreshAll, refreshLocal, refreshing, error],
  );
}

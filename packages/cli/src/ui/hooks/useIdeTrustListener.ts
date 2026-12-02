/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  useRef,
} from 'react';
import {
  IdeClient,
  IDEConnectionStatus,
  ideContextStore,
  type IDEConnectionState,
} from '@qwen-code/qwen-code-core';
import { useSettings } from '../contexts/SettingsContext.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';

// 【補足】このファイルの役割: VS Code 等の IDE コンパニオン拡張から送られてくる「ワークスペース信頼状態」と
// IDE 接続状態の変化を監視し、CLI の信頼状態が変わったら再起動が必要であることを知らせるフック。
// 主な呼び出し元: ui/AppContainer.tsx（結果は ui/contexts/UIStateContext.tsx 経由で共有）、
// 再起動案内は ui/components/IdeTrustChangeDialog.tsx が表示する。
// 【補足】RestartReason は文字列リテラル型のユニオン（Java の enum に近いが、実体はただの文字列）。
export type RestartReason = 'NONE' | 'CONNECTION_CHANGE' | 'TRUST_CHANGE';

/**
 * This hook listens for trust status updates from the IDE companion extension.
 * It provides the current trust status from the IDE and a reason if a restart
 * is needed because the trust state has changed.
 *
 * 日本語
 * このフックは IDE コンパニオン拡張からの信頼状態の更新を監視する。
 * IDE から得た現在の信頼状態と、信頼状態が変化して再起動が必要な場合はその理由を提供する。
 */
export function useIdeTrustListener(enabled = true) {
  const settings = useSettings();
  const [connectionStatus, setConnectionStatus] = useState<IDEConnectionStatus>(
    IDEConnectionStatus.Disconnected,
  );
  const previousTrust = useRef<boolean | undefined>(undefined);
  const [restartReason, setRestartReason] = useState<RestartReason>('NONE');
  const [needsRestart, setNeedsRestart] = useState(false);

  // 【補足】useSyncExternalStore 用の購読関数。React の外部にあるストア（ここでは IdeClient と ideContextStore）の
  // 変化を React に知らせるための仕組みで、変化時に onStoreChange() を呼ぶと React が getSnapshot() を読み直す。
  // IdeClient.getInstance() は非同期（シングルトンの取得）なので、リスナー登録・解除は即時実行の async 関数で行う。
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled) return () => {};
      const handleStatusChange = (state: IDEConnectionState) => {
        setConnectionStatus(state.status);
        setRestartReason('CONNECTION_CHANGE');
        // Also notify useSyncExternalStore that the data has changed
        // useSyncExternalStore にもデータが変わったことを通知する。
        onStoreChange();
      };

      const handleTrustChange = () => {
        setRestartReason('TRUST_CHANGE');
        onStoreChange();
      };

      (async () => {
        const ideClient = await IdeClient.getInstance();
        ideClient.addTrustChangeListener(handleTrustChange);
        ideClient.addStatusChangeListener(handleStatusChange);
        setConnectionStatus(ideClient.getConnectionStatus().status);
      })();
      return () => {
        (async () => {
          const ideClient = await IdeClient.getInstance();
          ideClient.removeTrustChangeListener(handleTrustChange);
          ideClient.removeStatusChangeListener(handleStatusChange);
        })();
      };
    },
    [enabled],
  );

  // 【補足】IDE に接続しているときだけ IDE が報告するワークスペース信頼状態を返し、未接続なら undefined。
  const getSnapshot = () => {
    if (connectionStatus !== IDEConnectionStatus.Connected) {
      return undefined;
    }
    return ideContextStore.get()?.workspaceState?.isTrusted;
  };

  const isIdeTrusted = useSyncExternalStore(subscribe, getSnapshot);

  useEffect(() => {
    const currentTrust = isWorkspaceTrusted(settings.merged).isTrusted;
    // Trigger a restart if the overall trust status for the CLI has changed,
    // but not on the initial trust value.
    //
    // 日本語
    // CLI 全体としての信頼状態が変わった場合に再起動を要求する。ただし最初の信頼値（初回評価）では要求しない。
    // 【補足】isWorkspaceTrusted()（config/trustedFolders.ts）は ideContextStore の IDE 信頼状態も考慮して判定するため、
    // isIdeTrusted を依存配列に入れて IDE 側の変化でも再評価されるようにしている。
    if (
      previousTrust.current !== undefined &&
      previousTrust.current !== currentTrust
    ) {
      setNeedsRestart(true);
    }
    previousTrust.current = currentTrust;
  }, [isIdeTrusted, settings.merged]);

  return { isIdeTrusted, needsRestart, restartReason };
}

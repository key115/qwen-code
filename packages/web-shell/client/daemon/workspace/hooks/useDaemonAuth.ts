/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspaceActions } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

// 【補足】このファイルの役割: デーモンの認証状態（認証プロバイダー一覧・進行中のデバイスフロー）を読み込む
// React フック。OAuth デバイスフロー（device flow: 別端末でコードを入力してログインする方式）の
// 開始・状態取得・キャンセル関数も一緒に返す。daemon-react-sdk.ts 経由で外部公開される。
// authVersion（認証関連のワークスペースイベント）が増えたら自動で再読み込みする。

// 【補足】戻り値の providers / pendingDeviceFlows は未取得時に空配列へフォールバックする
// （`??` は左辺が null/undefined のときだけ右辺を使う演算子。Java の Objects.requireNonNullElse に近い）。
export function useDaemonAuth(options: DaemonResourceOptions = {}) {
  const workspaceActions = useDaemonWorkspaceActions();
  const load = useCallback(
    () => workspaceActions.getAuthStatus(),
    [workspaceActions],
  );
  const result = useDaemonResource(load, options);
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.authVersion,
    result.reload,
    options.autoLoad === true || result.data !== undefined,
  );
  return {
    ...result,
    status: result.data,
    providers: result.data?.providers ?? [],
    pendingDeviceFlows: result.data?.pendingDeviceFlows ?? [],
    startDeviceFlow: workspaceActions.startDeviceFlow,
    getDeviceFlow: workspaceActions.getDeviceFlow,
    cancelDeviceFlow: workspaceActions.cancelDeviceFlow,
  };
}

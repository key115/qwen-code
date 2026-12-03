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

// 【補足】このファイルの役割: ワークスペースで使えるツール（Tool Calling 用のツール）一覧と
// 有効/無効状態をデーモンから読み込む React フック。daemon-react-sdk.ts 経由で外部公開される。
// toolsVersion（ツール関連イベント）で自動再読み込みする。
// preheat は ACP（エージェントのランタイムプロセス）を事前起動してツール一覧を取得可能にする操作、
// setEnabled はツール単位の有効/無効切り替え。

export function useDaemonTools(options: DaemonResourceOptions = {}) {
  const workspaceActions = useDaemonWorkspaceActions();
  const load = useCallback(
    () => workspaceActions.loadToolsStatus(),
    [workspaceActions],
  );
  const result = useDaemonResource(load, options);
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.toolsVersion,
    result.reload,
    options.autoLoad === true || result.data !== undefined,
  );
  return {
    ...result,
    status: result.data,
    tools: result.data?.tools ?? [],
    preheat: workspaceActions.preheatAcp,
    setEnabled: workspaceActions.setWorkspaceToolEnabled,
  };
}

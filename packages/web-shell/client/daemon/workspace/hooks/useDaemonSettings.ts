/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo } from 'react';
import { useDaemonWorkspaceEventSignals } from '../../session/DaemonSessionProvider.js';
import { useDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';
import { useWorkspaceEventReload } from './useWorkspaceEventReload.js';

// 【補足】このファイルの役割: ワークスペースの設定項目（settings.json 相当の値の一覧）をデーモンから読み込み、
// 値を書き換える setValue と一緒に返す React フック。daemon-react-sdk.ts では useSettings として公開され、
// 設定画面が利用する【推測】。settingsVersion（設定変更イベント）で自動再読み込みする。
// workspaceCwd を指定すると、workspace スコープの読み書きはそのワークスペース専用クライアント経由になる
// （user スコープの書き込みは常に actions 経由）。

interface DaemonSettingsOptions extends DaemonResourceOptions {
  workspaceCwd?: string;
}

export function useDaemonSettings(options: DaemonSettingsOptions = {}) {
  const { actions: workspaceActions, client } = useDaemonWorkspace();
  const { workspaceCwd: requestedWorkspaceCwd, ...resourceOptions } = options;
  const workspaceClient = useMemo(
    () =>
      requestedWorkspaceCwd
        ? client.workspaceByCwd(requestedWorkspaceCwd)
        : undefined,
    [client, requestedWorkspaceCwd],
  );
  const load = useCallback(
    () =>
      workspaceClient
        ? workspaceClient.workspaceSettings()
        : workspaceActions.loadSettingsStatus(),
    [workspaceActions, workspaceClient],
  );
  const result = useDaemonResource(load, resourceOptions);
  // 【補足】scope は 'workspace' | 'user'。workspace スコープかつ別ワークスペース指定時のみ専用クライアントで書き込む。
  const setValue = useCallback<typeof workspaceActions.setWorkspaceSetting>(
    (scope, key, value) => {
      if (scope === 'workspace' && workspaceClient) {
        return workspaceClient.setWorkspaceSetting('workspace', key, value);
      }
      return workspaceActions.setWorkspaceSetting(scope, key, value);
    },
    [workspaceActions, workspaceClient],
  );
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.settingsVersion,
    result.reload,
    resourceOptions.autoLoad === true || result.data !== undefined,
  );
  return {
    ...result,
    status: result.data,
    settings: result.data?.settings ?? [],
    setValue,
  };
}

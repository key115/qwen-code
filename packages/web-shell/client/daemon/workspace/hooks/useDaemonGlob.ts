/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useDaemonWorkspaceActions } from '../DaemonWorkspaceProvider.js';

// 【補足】このファイルの役割: ワークスペース内のファイルを glob パターンで検索する関数
// （globWorkspace）だけを返す小さな React フック。useDaemonFiles の glob と同じ関数で、
// glob だけが必要な呼び出し側向けの薄いラッパー。daemon-react-sdk.ts 経由で外部公開される。
export function useDaemonGlob() {
  const workspaceActions = useDaemonWorkspaceActions();
  return {
    globWorkspace: workspaceActions.globWorkspace,
  };
}

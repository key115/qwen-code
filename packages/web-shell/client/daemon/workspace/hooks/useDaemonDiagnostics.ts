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

// 【補足】このファイルの役割: 診断用の 2 つの読み取り専用リソースを同時に扱う React フック。
//   - env: ワークスペースの環境情報（loadEnv）
//   - preflight: 実行前チェック（loadPreflight）の結果
// それぞれ独立した useDaemonResource で状態を持ち、どちらも initVersion（ワークスペース初期化イベント）で
// 再読み込みされる。daemon-react-sdk.ts 経由で外部公開される。

// 【補足】戻り値は { env, preflight } で、各要素が data/loading/error/reload を持つ。
export function useDaemonDiagnostics(options: DaemonResourceOptions = {}) {
  const workspaceActions = useDaemonWorkspaceActions();
  const loadEnv = useCallback(
    () => workspaceActions.loadEnv(),
    [workspaceActions],
  );
  const loadPreflight = useCallback(
    () => workspaceActions.loadPreflight(),
    [workspaceActions],
  );
  const env = useDaemonResource(loadEnv, options);
  const preflight = useDaemonResource(loadPreflight, options);
  const signals = useDaemonWorkspaceEventSignals();
  useWorkspaceEventReload(
    signals?.initVersion,
    env.reload,
    options.autoLoad === true || env.data !== undefined,
  );
  useWorkspaceEventReload(
    signals?.initVersion,
    preflight.reload,
    options.autoLoad === true || preflight.data !== undefined,
  );
  return { env, preflight };
}

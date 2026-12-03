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

// 【補足】このファイルの役割: 設定済みのモデルプロバイダー一覧と現在選択中のモデル（current）を
// デーモンから読み込む React フック。設定変更イベント（settingsVersion）で自動再読み込みする。
// daemon-react-sdk.ts 経由で外部公開され、モデル選択 UI などが利用する【推測】。

/**
 * Loads the configured model providers (`GET /workspace/providers`) and reloads
 * whenever a settings change is broadcast — installing or deleting a model both
 * bump the settings version, so the model list stays in sync.
 *
 * 日本語
 * 設定済みのモデルプロバイダー（`GET /workspace/providers`）を読み込み、設定変更がブロードキャスト
 * されるたびに再読み込みする。モデルの追加（インストール）も削除も settings バージョンを上げるので、
 * モデル一覧は常に同期された状態に保たれる。
 */
export function useDaemonProviders(options: DaemonResourceOptions = {}) {
  const workspaceActions = useDaemonWorkspaceActions();
  const load = useCallback(
    () => workspaceActions.loadProviders(),
    [workspaceActions],
  );
  const result = useDaemonResource(load, options);
  const signals = useDaemonWorkspaceEventSignals();
  // 【補足】他のフックと違い、enabled=false のときはイベントでも再読み込みしない。
  // 第 4 引数 autoLoad を渡すことで、自動読み込み effect と同じレンダーでイベントが来ても
  // リクエストが二重にならないようにしている（useWorkspaceEventReload.ts 参照）。
  useWorkspaceEventReload(
    signals?.settingsVersion,
    result.reload,
    options.enabled !== false &&
      (options.autoLoad === true || result.data !== undefined),
    options.autoLoad === true,
  );
  return {
    ...result,
    status: result.data,
    providers: result.data?.providers ?? [],
    current: result.data?.current,
  };
}

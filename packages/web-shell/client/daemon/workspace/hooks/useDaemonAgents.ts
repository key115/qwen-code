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

// 【補足】このファイルの役割: ワークスペースのサブエージェント（Agents）一覧をデーモンから読み込み、
// 取得・作成・生成・削除・更新の操作関数と一緒に返す React フック。
// 外部には daemon-react-sdk.ts 経由で公開される（hooks/index.ts → workspace/index.ts → daemon/index.ts）。
// 読み込み状態は useDaemonResource、エージェント変更イベントでの自動再読み込みは useWorkspaceEventReload が担う。

// 【補足】options.autoLoad=true ならマウント時に自動で一覧を取得する。
// 戻り値は useDaemonResource の結果（data/loading/error/reload など）に、
// agents（未取得なら空配列）と workspaceActions 由来の CRUD 関数を足したもの。
export function useDaemonAgents(options: DaemonResourceOptions = {}) {
  const workspaceActions = useDaemonWorkspaceActions();
  // 【補足】useCallback で load 関数の参照を安定させる。参照が変わると useDaemonResource 側の
  // 自動読み込み effect が再実行されるため、依存配列は workspaceActions のみにしている。
  const load = useCallback(
    () => workspaceActions.listAgents(),
    [workspaceActions],
  );
  const result = useDaemonResource(load, options);
  // 【補足】signals は DaemonSessionProvider が SSE のワークスペースイベントを受けるたびに
  // 種類ごとのバージョン番号（agentsVersion など）を加算するカウンタ群。Provider の外では undefined。
  const signals = useDaemonWorkspaceEventSignals();
  // 【補足】第 3 引数 active: 自動読み込み指定か、一度でもデータを取得済みのときだけイベントで再読み込みする
  // （一度も表示していない画面のために無駄なリクエストを出さないため）。
  useWorkspaceEventReload(
    signals?.agentsVersion,
    result.reload,
    options.autoLoad === true || result.data !== undefined,
  );
  return {
    ...result,
    status: result.data,
    agents: result.data?.agents ?? [],
    getAgent: workspaceActions.getAgent,
    createAgent: workspaceActions.createAgent,
    generateAgent: workspaceActions.generateAgent,
    generateContent: workspaceActions.generateContent,
    deleteAgent: workspaceActions.deleteAgent,
    updateAgent: workspaceActions.updateAgent,
  };
}

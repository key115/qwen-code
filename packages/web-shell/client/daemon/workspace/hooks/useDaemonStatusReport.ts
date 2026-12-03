/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type { DaemonStatusReportDetail } from '@qwen-code/sdk/daemon';
import { useDaemonWorkspaceActions } from '../DaemonWorkspaceProvider.js';
import type { DaemonResourceOptions } from '../types.js';
import { useDaemonResource } from './useDaemonResource.js';

// 【補足】このファイルの役割: デーモン自身の稼働状況レポート（ランタイム、負荷受付状態など）を
// 読み込む読み取り専用の React フック。daemon-react-sdk.ts では useStatusReport として公開され、
// components/dialogs/DaemonStatusDialog.tsx などが利用する。イベントでの自動再読み込みはしない
// （呼び出し側が開いた時と手動更新・ポーリングで reload を呼ぶ想定）。

// 【補足】extends で DaemonResourceOptions（autoLoad/enabled）を継承し、detail を追加したオプション型。
export interface DaemonStatusReportOptions extends DaemonResourceOptions {
  /** Detail level to request; defaults to the cheap `summary` view. （要求する詳細度。省略時は軽量な `summary` ビュー） */
  detail?: DaemonStatusReportDetail;
}

export function useDaemonStatusReport(options: DaemonStatusReportOptions = {}) {
  // 【補足】分割代入（destructuring）で detail を取り出し（既定値 'summary'）、残りを resourceOptions に集める。
  // `...rest` は Java には無い構文で、指定しなかったプロパティをまとめた新しいオブジェクトになる。
  const { detail = 'summary', ...resourceOptions } = options;
  const workspaceActions = useDaemonWorkspaceActions();
  const load = useCallback(
    () => workspaceActions.loadDaemonStatus(detail),
    [workspaceActions, detail],
  );
  const result = useDaemonResource(load, resourceOptions);
  return {
    ...result,
    report: result.data,
  };
}

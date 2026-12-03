/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DEFAULT_LOCAL_SUBAGENT_MAX_TURNS } from '@qwen-code/core';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import type { AgentDetailField } from './AgentDetailTypes.js';

// 【補足】このファイルの役割: サブエージェント（subagent）詳細画面に並べる編集項目の定義を作るファクトリ関数群。
// 各項目は AgentDetailField（AgentDetailTypes.ts）で、key=識別子、label=表示名、
// path=エージェント設定オブジェクト内のどこを読み書きするか（例: ['runConfig','maxTurns']）、
// type='select'（選択肢から選ぶ）または 'action'（Enter で実行する操作）を表す。
// 呼び出し元: AgentDetailView.tsx が項目一覧を組み立てる際に使う。

export function createAgentEnabledField(): AgentDetailField {
  return {
    key: 'enabled',
    label: 'Enabled',
    path: ['enabled'],
    type: 'select',
    options: [
      { label: 'Yes', value: true },
      { label: 'No', value: false },
    ],
  };
}

// 【補足】モデルの選択肢は利用可能なモデル一覧に依存するため、呼び出し側から受け取る。
// `value: unknown` は Java の Object に近い「何でも入るが使う前に型確認が必要」な型。
export function createAgentModelField(
  modelOptions: Array<{ label: string; value: unknown }>,
): AgentDetailField {
  return {
    key: 'model',
    label: 'Model',
    path: ['modelConfig', 'model'],
    type: 'select',
    options: modelOptions,
  };
}

// 【補足】実行制限（最大ターン数・最大実行時間）と、実行・編集・削除の操作項目を返す。
// value: undefined の選択肢は「設定値を持たない＝既定値を使う」ことを意味する。
// 最大ターン数の既定値は core の DEFAULT_LOCAL_SUBAGENT_MAX_TURNS で、選択肢の並び順も数値順に合わせてある。
// ターン = モデルへの 1 回の問い合わせと、その応答で要求されたツール実行の 1 往復。暴走防止の上限になる。
export function createAgentExecutionFields(): AgentDetailField[] {
  return [
    {
      key: 'maxTurns',
      label: 'Max Turns',
      path: ['runConfig', 'maxTurns'],
      type: 'select',
      options: [
        { label: '5', value: 5 },
        { label: '10', value: 10 },
        { label: '25', value: 25 },
        { label: '50', value: 50 },
        { label: '100', value: 100 },
        {
          label: `${DEFAULT_LOCAL_SUBAGENT_MAX_TURNS} (default)`,
          value: undefined,
        },
        { label: '200', value: 200 },
        { label: '300', value: 300 },
        { label: '500', value: 500 },
        { label: '1000', value: 1000 },
      ],
    },
    {
      key: 'maxTimeMinutes',
      label: 'Max Time (min)',
      path: ['runConfig', 'maxTimeMinutes'],
      type: 'select',
      options: [
        { label: 'default', value: undefined },
        { label: '5', value: 5 },
        { label: '10', value: 10 },
        { label: '30', value: 30 },
        { label: '60', value: 60 },
      ],
    },
    {
      key: 'runAgent',
      label: 'Run Agent',
      type: 'action',
      actionLabel: `⏎ ${SHORTCUT_HINTS.ENTER_RUN}`,
    },
    {
      key: 'editAgent',
      label: 'Edit Source',
      type: 'action',
      actionLabel: `⏎ ${SHORTCUT_HINTS.ENTER_EDIT}`,
    },
    {
      key: 'deleteAgent',
      label: 'Delete Agent',
      type: 'action',
      actionLabel: `⏎ ${SHORTCUT_HINTS.ENTER_DELETE_ITEM}`,
    },
  ];
}

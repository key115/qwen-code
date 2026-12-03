/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo } from 'react';
import { AgentDetailEditor } from './AgentDetailEditor.js';
import { useModelSelectionEntries } from '../hooks/useModelSelectionEntries.js';
import type {
  AgentDetailField,
  AgentDetailPageProps,
} from './AgentDetailTypes.js';
import {
  createAgentEnabledField,
  createAgentModelField,
  createAgentExecutionFields,
} from './agentDetailFields.js';

// 【補足】このファイルの役割: CLI 版のエージェント詳細画面。表示・編集処理そのものは
// 共通の AgentDetailEditor に任せ、ここでは「どの設定項目を並べるか（fields）」だけを決める。
// DialogManager.tsx などから開かれる。

export type AgentDetailViewProps = AgentDetailPageProps;

// 【補足】CLI で編集できる項目一覧を組み立てる。
// 有効/無効、モデル、LLM のサンプリングパラメータ（temperature: ランダム性、topP/topK: 候補の絞り込み、
// maxOutputTokens: 1 回の応答の最大トークン数）、実行系の項目（最大ターン数など）の順。
// path は definition 内の書き込み先で、例えば temperature は
// definition.modelConfig.generateContentConfig.temperature に保存される。
// value: undefined の「default」を選ぶと上書きを解除してモデル既定値に戻す。
function buildCliAgentDetailFields(
  modelOptions: Array<{ label: string; value: unknown }>,
): AgentDetailField[] {
  return [
    createAgentEnabledField(),
    createAgentModelField(modelOptions),
    {
      key: 'temperature',
      label: 'Temperature',
      path: ['modelConfig', 'generateContentConfig', 'temperature'],
      type: 'select',
      options: [
        { label: 'default', value: undefined },
        { label: '0.0', value: 0.0 },
        { label: '0.2', value: 0.2 },
        { label: '0.4', value: 0.4 },
        { label: '0.7', value: 0.7 },
        { label: '1.0', value: 1.0 },
        { label: '1.5', value: 1.5 },
        { label: '2.0', value: 2.0 },
      ],
    },
    {
      key: 'topP',
      label: 'Top P',
      path: ['modelConfig', 'generateContentConfig', 'topP'],
      type: 'select',
      options: [
        { label: 'default', value: undefined },
        { label: '0.1', value: 0.1 },
        { label: '0.5', value: 0.5 },
        { label: '0.8', value: 0.8 },
        { label: '0.9', value: 0.9 },
        { label: '0.95', value: 0.95 },
        { label: '1.0', value: 1.0 },
      ],
    },
    {
      key: 'topK',
      label: 'Top K',
      path: ['modelConfig', 'generateContentConfig', 'topK'],
      type: 'select',
      options: [
        { label: 'default', value: undefined },
        { label: '1', value: 1 },
        { label: '5', value: 5 },
        { label: '10', value: 10 },
        { label: '20', value: 20 },
        { label: '40', value: 40 },
        { label: '64', value: 64 },
      ],
    },
    {
      key: 'maxOutputTokens',
      label: 'Max Output Tokens',
      path: ['modelConfig', 'generateContentConfig', 'maxOutputTokens'],
      type: 'select',
      options: [
        { label: 'default', value: undefined },
        { label: '1024', value: 1024 },
        { label: '2048', value: 2048 },
        { label: '4096', value: 4096 },
        { label: '8192', value: 8192 },
        { label: '16384', value: 16384 },
        { label: '65536', value: 65536 },
      ],
    },
    ...createAgentExecutionFields(),
  ];
}

export function AgentDetailView(
  props: AgentDetailViewProps,
): React.JSX.Element {
  const { selectableModels: models } = useModelSelectionEntries(
    props.config,
    0,
  );
  // 【補足】モデル選択肢は「inherit（親エージェントと同じモデルを使う）」＋有効な登録モデル。
  // プラグイン提供のエージェントはプラグイン側が定義を管理するため、編集項目を出さない（空配列）。
  // useMemo で、source やモデル一覧が変わった時だけ項目を作り直す。
  const fields = useMemo(() => {
    if (props.source === 'plugin') return [];
    return buildCliAgentDetailFields([
      { label: 'inherit', value: 'inherit' },
      ...models
        .filter((model) => model.enable !== false)
        .map((model) => ({ label: model.display_name, value: model.key })),
    ]);
  }, [props.source, models]);
  return <AgentDetailEditor {...props} fields={fields} />;
}

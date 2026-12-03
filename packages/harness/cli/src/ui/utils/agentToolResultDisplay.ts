/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェント起動ツールの実行結果（ツール結果の display 情報）が、
// 「バックグラウンドで非同期起動した」ものか「チームメイトを生成した」ものかを判定する型ガード関数を提供する。
// ツール結果は unknown（型の分からない値）として届くため、プロパティを 1 つずつ実行時に検査してから型を確定させる。
// 主な利用元: utils/toolDisplayProjection.ts、components/messages/SubagentGroupDisplay.tsx。
import {
  AGENT_COLORS,
  type AgentColor,
} from '@qwen-code/core';

// 【補足】エージェントをバックグラウンドで起動したときの結果。outputFile にエージェントの出力が書かれていく。
// `isAsync: true` や `status: 'async_launched'` のように型として具体的な値を書くと、その値しか許さない
// リテラル型になる（判定用の目印として使う）。
export interface AgentBackgroundLaunchDisplay {
  isAsync: true;
  status: 'async_launched';
  agentId: string;
  description: string;
  resolvedModel?: string;
  prompt: string;
  outputFile: string;
  canReadOutputFile?: boolean;
}

// 【補足】チームメイト（同一プロセス内で動くエージェント）を生成したときの結果。
// tmux_* の項目は tmux（端末多重化ツール）のペイン情報の形式に合わせたもので、
// 同一プロセス実行では常に 'in-process' という固定値が入る【推測】。
export interface AgentTeammateSpawnDisplay {
  status: 'teammate_spawned';
  prompt: string;
  teammate_id: string;
  agent_id: string;
  agent_type?: string;
  model?: string;
  name: string;
  color?: AgentColor;
  tmux_session_name: 'in-process';
  tmux_window_name: 'in-process';
  tmux_pane_id: 'in-process';
  team_name: string;
  is_splitpane: false;
  plan_mode_required: boolean;
}

// 【補足】Record<string, unknown> は「文字列キーで任意の値を持つオブジェクト」の型（Java の Map<String, Object> に近い）。
function hasStringProperty(
  record: Record<string, unknown>,
  key: string,
): boolean {
  const value = record[key];
  return typeof value === 'string';
}

function hasBooleanProperty(
  record: Record<string, unknown>,
  key: string,
): boolean {
  const value = record[key];
  return typeof value === 'boolean';
}

// 【補足】戻り値の型 `value is AgentBackgroundLaunchDisplay` は型ガード（type guard）。
// この関数が true を返した if ブロックの中では、value をその型として安全に扱える（Java の instanceof + キャストに相当）。
export function isAgentBackgroundLaunchDisplay(
  value: unknown,
): value is AgentBackgroundLaunchDisplay {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const record = value as unknown as Record<string, unknown>;
  return (
    record['status'] === 'async_launched' &&
    record['isAsync'] === true &&
    hasStringProperty(record, 'agentId') &&
    hasStringProperty(record, 'description') &&
    hasStringProperty(record, 'prompt') &&
    hasStringProperty(record, 'outputFile')
  );
}

// 【補足】チームメイト生成結果かを判定する。color は省略可能だが、指定されている場合は
// AGENT_COLORS（許可された色名の一覧）に含まれるかまで確認する。
export function isAgentTeammateSpawnDisplay(
  value: unknown,
): value is AgentTeammateSpawnDisplay {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record['status'] === 'teammate_spawned' &&
    hasStringProperty(record, 'prompt') &&
    hasStringProperty(record, 'teammate_id') &&
    hasStringProperty(record, 'agent_id') &&
    hasStringProperty(record, 'name') &&
    record['tmux_session_name'] === 'in-process' &&
    record['tmux_window_name'] === 'in-process' &&
    record['tmux_pane_id'] === 'in-process' &&
    hasStringProperty(record, 'team_name') &&
    (record['color'] === undefined ||
      AGENT_COLORS.includes(record['color'] as AgentColor)) &&
    record['is_splitpane'] === false &&
    hasBooleanProperty(record, 'plan_mode_required')
  );
}

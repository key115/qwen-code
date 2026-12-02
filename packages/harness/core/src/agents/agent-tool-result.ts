/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AgentColor,
  AgentTerminateMode,
  AgentTerminationDetails,
  SubagentProgress,
} from './types.js';

// 【補足】このファイルの役割: Agent ツール（src/agents/subagent-tool.ts）の実行結果として返す
// 構造化データ（ツール結果ペイロード）の型と、その生成関数・判定関数（型ガード）を定義する。
// 結果は 3 種類:
//   1. AgentToolCompletionResult      … フォアグラウンドで実行が完了した結果（kind: 'agent-result'）
//   2. AgentToolBackgroundLaunchResult … バックグラウンドで起動しただけの即時応答（status: 'async_launched'）
//   3. AgentToolTeammateSpawnedResult … エージェントチームのチームメイトを生成した応答
// 生成側: src/agents/subagent-tool.ts, run-agent.ts, src/workflows/workflow-agent-adapter.ts。
// 判定側: src/tool-executor/streaming/tool-result-conversion.ts（モデル向けテキストへの変換）、
//         packages/harness/cli/src/ui/utils/toolDisplayProjection.ts（UI 表示）。

// 【補足】完了結果。`kind: 'agent-result'` のような文字列リテラル型のフィールドは「判別子
// （discriminant）」として使われ、ユニオン型の中からどの種類かを実行時に見分ける目印になる。
// `NonNullable<SubagentProgress['state']>` はインデックスアクセス型で、SubagentProgress の state
// プロパティの型から null/undefined を除いたもの。
export interface AgentToolCompletionResult {
  kind: 'agent-result';
  agentId?: string;
  agentType: string;
  content: string;
  state: NonNullable<SubagentProgress['state']>;
  apiError?: string;
  terminateReason?: AgentTerminateMode;
  terminationDetails?: AgentTerminationDetails;
  outputPath?: string;
  transcriptPath?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  remoteContextId?: string;
  remoteTaskId?: string;
}

// 【補足】バックグラウンド起動の応答。モデルには outputFile（結果が書き込まれるファイル）を伝え、
// 後から読み取れるようにする。`isAsync: true` のように値そのものを型にしている（リテラル型）。
export interface AgentToolBackgroundLaunchResult {
  isAsync: true;
  status: 'async_launched';
  agentId: string;
  description: string;
  resolvedModel?: string;
  prompt: string;
  outputFile: string;
  canReadOutputFile?: boolean;
}

// 【補足】チームメイト生成の応答。tmux_* が常に 'in-process' 固定なのは、【推測】tmux ペイン上で
// 別プロセスとして動かす方式と同じ形のペイロードを保ちつつ、実際には同一プロセス内で動かしているため。
// フィールド名が snake_case なのはモデルにそのまま見せる JSON の形に合わせているため（【推測】）。
export interface AgentToolTeammateSpawnedResult {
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

// 【補足】型ガード関数。戻り値型 `value is X` により、true を返した分岐内では value が X 型として扱われる
// （Java の instanceof + キャストを 1 つにまとめたもの）。unknown 型の値を安全に絞り込む。
export function isAgentToolCompletionResult(
  value: unknown,
): value is AgentToolCompletionResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)['kind'] === 'agent-result'
  );
}

export function isAgentToolBackgroundLaunchResult(
  value: unknown,
): value is AgentToolBackgroundLaunchResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)['status'] === 'async_launched'
  );
}

// 【補足】以下の build* 関数は、判別子フィールド（kind / isAsync / status）を自動で埋めて結果を作る
// ファクトリ。`Omit<T, 'kind'>` で判別子を引数から除外し、呼び出し側の書き間違いを防ぐ。
export function buildAgentToolCompletionResult(
  params: Omit<AgentToolCompletionResult, 'kind'>,
): AgentToolCompletionResult {
  return { kind: 'agent-result', ...params };
}

export function buildAgentToolBackgroundLaunchResult(
  params: Omit<AgentToolBackgroundLaunchResult, 'isAsync' | 'status'>,
): AgentToolBackgroundLaunchResult {
  return { isAsync: true, status: 'async_launched', ...params };
}

export function buildAgentToolTeammateSpawnedResult(
  params: AgentToolTeammateSpawnedResult,
): AgentToolTeammateSpawnedResult {
  return params;
}

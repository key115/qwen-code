/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェントチーム（Agent Teams）機能の有効判定と、
// チーム関連の共通定数・命名規則を提供する小さなモジュール。
// 主な呼び出し元:
//   - agents/subagent-tool.ts（チームメイトとしての起動可否、タスク種別の判定）
//   - agents/teams/agent-team-tools.ts / agent-team-wakeup.ts（タスク種別とチーム名の導出）
// 環境変数名は config/brand.ts の ENV_AGENT_TEAMS（ブランド接頭辞 + `AGENT_TEAMS`）。

import { ENV_AGENT_TEAMS } from '../../config/brand.js';
import { isAgentSessionsEnabled } from '../agent-session-feature.js';

// 【補足】同一プロセス内で動くチームメイト（サブエージェント）を表すタスク種別の文字列。
// `as const` を付けると型が string ではなくリテラル型 'in_process_teammate' になり、
// ユニオン型の判別（discriminated union）に使える（Java の enum 定数に近い使い方）。
export const IN_PROCESS_TEAMMATE_TASK_TYPE = 'in_process_teammate' as const;

// 【補足】環境変数が '1' または 'true' のときだけ有効（既定は無効のオプトイン機能）。
// 毎回 process.env を読むため、テストなどで値を変えれば即座に反映される。
export function isAgentTeamsEnabled(): boolean {
  const value = process.env[ENV_AGENT_TEAMS];
  return value === '1' || value === 'true';
}

// 【補足】プロセス内チームメイト機能は「エージェントセッション機能（既定で有効）」と
// 「チーム機能（オプトイン）」の両方が有効な場合のみ使える。
// チームメイトはバックグラウンドで動くエージェントセッションを前提としているため。
export function isInProcessTeammateFeatureEnabled(): boolean {
  return isAgentSessionsEnabled() && isAgentTeamsEnabled();
}

// 【補足】セッション ID から既定のチーム名を導出する。英数字以外を除去した先頭 8 文字を使い、
// 例: 'a1b2-c3d4-e5f6...' → 'session-a1b2c3d4'。
// agent-team-tools.ts で、明示的なチーム名が無いときのチーム名として使われる。
export function deriveSessionTeamName(sessionId: string): string {
  const normalized = sessionId.replace(/[^a-zA-Z0-9]/g, '');
  return `session-${normalized.slice(0, 8)}`;
}

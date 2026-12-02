/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_ENABLE_AGENT_SESSIONS } from '../config/brand.js';

/**
 * Agent-session gate shared by CLI and SDK-launched sessions.
 *
 * The feature is enabled by default. Set the branded environment variable to
 * `0` before launching the CLI process to force Agent invocations to run in
 * the foreground and disable background-only Agent entry points.
 *
 * 日本語
 * CLI と SDK から起動されたセッションで共有される「エージェントセッション」機能の有効判定。
 *
 * 既定では有効。CLI プロセス起動前にブランド名付きの環境変数を `0` に設定すると、
 * Agent の呼び出しはすべてフォアグラウンドで実行され、バックグラウンド専用の
 * Agent 入口は無効になる。
 *
 * 【補足】環境変数名は src/config/brand.ts の ENV_ENABLE_AGENT_SESSIONS
 * （ブランドごとの接頭辞 + `ENABLE_AGENT_SESSIONS`）。主な呼び出し元は
 * src/agents/subagent-tool.ts（バックグラウンド実行の可否）と
 * src/agents/teams/agent-teams-feature.ts（チーム機能の前提条件）。
 * 毎回 process.env を読むので、プロセス起動後に値を変えても反映される点に注意。
 */
export function isAgentSessionsEnabled(): boolean {
  return process.env[ENV_ENABLE_AGENT_SESSIONS] !== '0';
}

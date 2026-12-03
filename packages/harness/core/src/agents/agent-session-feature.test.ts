/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-session-feature.ts の isAgentSessionsEnabled()（エージェントセッション機能の
// 有効/無効を環境変数 ENV_ENABLE_AGENT_SESSIONS で切り替えるフラグ判定）のユニットテスト。
// 呼び出し元の例: agents/subagent-tool.ts、agents/teams/agent-teams-feature.ts。
// 仕様は「既定で有効、値がちょうど '0' のときだけ無効」で、'false' などの他の値では無効にならない点を明示的に確認する。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENV_ENABLE_AGENT_SESSIONS } from '../config/brand.js';
import { isAgentSessionsEnabled } from './agent-session-feature.js';

describe('isAgentSessionsEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is enabled by default', () => {
    vi.stubEnv(ENV_ENABLE_AGENT_SESSIONS, undefined);
    expect(isAgentSessionsEnabled()).toBe(true);
  });

  it('is disabled only by the value 0', () => {
    vi.stubEnv(ENV_ENABLE_AGENT_SESSIONS, '0');
    expect(isAgentSessionsEnabled()).toBe(false);
  });

  it('remains enabled for other values', () => {
    vi.stubEnv(ENV_ENABLE_AGENT_SESSIONS, 'false');
    expect(isAgentSessionsEnabled()).toBe(true);
  });
});

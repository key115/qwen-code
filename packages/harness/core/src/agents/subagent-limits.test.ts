/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENV_MAX_SUBAGENT_SPAWN_DEPTH } from '../config/brand.js';
import {
  canSpawnSubagentAtDepth,
  getMaxSubagentSpawnDepth,
} from './subagent-limits.js';

// 【補足】このファイルの役割: subagent-limits.ts の「サブエージェント入れ子深さ上限」を検証する単体テスト。
// 上限は環境変数 ENV_MAX_SUBAGENT_SPAWN_DEPTH から毎回読み直されるため、vi.stubEnv() で
// 環境変数を差し替えて挙動を確かめる。この判定は subagent-tool.ts（Agent ツールの呼び出し拒否）と
// agent-setup.ts（子エージェントから Agent ツールを隠す）で使われ、誤ると無限に子を生む暴走を許してしまう。

describe('subagent nesting limits', () => {
  // 【補足】vi.stubEnv() で書き換えた process.env を各テスト後に元へ戻し、他テストへの漏れを防ぐ。
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】環境変数が未設定なら既定値 1: メイン（depth=0）は子を起動できるが、子（depth=1）は孫を起動できない。
  it('allows only one subagent level by default', () => {
    vi.stubEnv(ENV_MAX_SUBAGENT_SPAWN_DEPTH, undefined);

    expect(getMaxSubagentSpawnDepth()).toBe(1);
    expect(canSpawnSubagentAtDepth(0)).toBe(true);
    expect(canSpawnSubagentAtDepth(1)).toBe(false);
  });

  // 【補足】環境変数で上限を 3 に広げた場合、depth=2 までは起動可・depth=3 で拒否される境界を確認する。
  it('keeps supporting an explicit deeper nesting limit', () => {
    vi.stubEnv(ENV_MAX_SUBAGENT_SPAWN_DEPTH, '3');

    expect(getMaxSubagentSpawnDepth()).toBe(3);
    expect(canSpawnSubagentAtDepth(2)).toBe(true);
    expect(canSpawnSubagentAtDepth(3)).toBe(false);
  });
});

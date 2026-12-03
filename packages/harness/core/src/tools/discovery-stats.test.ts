/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: discovery-stats.ts（セッション単位の「ツール探索コスト」統計）のテスト。
// discovery-stats は codemode/host.ts や mcp-lazy/mcp-call-tool.ts から呼ばれ、
// MCP ツールを検索・一覧取得した回数と、最初に MCP 呼び出しが成功するまでの労力を計測する。
// 状態はモジュール内のグローバルな LRU マップに保持されるため、テストではセッション ID を分けて干渉を避けている。
import { describe, expect, it } from 'vitest';
import {
  recordDiscovery,
  recordSearchResults,
  searchRank,
  takeFirstMcpSuccess,
} from './discovery-stats.js';

describe('discovery stats', () => {
  // 【補足】検証内容（番号は実行順）:
  // 1. recordDiscovery で探索操作 1 回（operations=1、最初のプロンプト ID は 'turn-1'）。
  // 2. 検索結果 ['a','b'] → a は 1 位、b は 2 位（operations=2）。
  // 3. 2 回目の検索 ['b','c'] → b は最初の検索の順位 2 を保持し、c は新規で 2 位（operations=3）。
  // 4. 未知のセッション s2 では順位は undefined。
  // 5. takeFirstMcpSuccess は最初の 1 回だけ統計を返し、2 回目は undefined（重複報告しない）。
  //    'turn-1' で探索を始め 'turn-2' で成功したので sameTurn=false。
  // 6. 探索が一度もないセッション s3 では operations=0、firstPromptId なし、sameTurn=true。
  it('keeps the earliest rank and reports the effort before the first MCP success once', () => {
    recordDiscovery('s1', 'turn-1');
    recordSearchResults('s1', ['a', 'b'], 'turn-1');
    recordSearchResults('s1', ['b', 'c'], 'turn-2');
    expect([searchRank('s1', 'a'), searchRank('s1', 'b'), searchRank('s1', 'c')]).toEqual([1, 2, 2]);
    expect(searchRank('s2', 'a')).toBeUndefined();
    expect(takeFirstMcpSuccess('s1', 'turn-2')).toEqual({
      operations: 3,
      firstPromptId: 'turn-1',
      sameTurn: false,
    });
    expect(takeFirstMcpSuccess('s1', 'turn-2')).toBeUndefined();
    expect(takeFirstMcpSuccess('s3', 'turn-1')).toEqual({
      operations: 0,
      sameTurn: true,
    });
  });
});

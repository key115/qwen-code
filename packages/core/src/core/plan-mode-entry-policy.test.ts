/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ToolNames } from '../tools/tool-names.js';
import { findPlanModeEntryBatchBoundaryIndex } from './plan-mode-entry-policy.js';

// 【補足】このファイルの役割: ./plan-mode-entry-policy.ts の findPlanModeEntryBatchBoundaryIndex() の
// ユニットテスト。モデルが 1 ターンで並べた複数のツール呼び出しの中で、enter_plan_mode を「実行の境界」とし、
// その位置（最初の出現 index）を返すことを検証する。呼び出し側（./coreToolScheduler.ts など）は
// この index より後ろの呼び出しをスキップし、plan モード移行後の状態を見てから次のターンで再試行させる。

describe('findPlanModeEntryBatchBoundaryIndex', () => {
  // 【補足】テーブル駆動のケース一覧:
  // - 呼び出しが 0 件・1 件（enter_plan_mode 単独を含む）なら境界不要で undefined
  // - enter_plan_mode を含まなければ undefined
  // - 含む場合は最初の出現位置（先頭・末尾・中間・重複・名前不明 undefined の後ろ）
  // テスト名の `$expected` / `$names` は、it.each にオブジェクトを渡したときのプロパティ参照の書式。
  it.each([
    { names: [], expected: undefined },
    { names: [ToolNames.ENTER_PLAN_MODE], expected: undefined },
    { names: [ToolNames.READ_FILE], expected: undefined },
    {
      names: [ToolNames.ENTER_PLAN_MODE, ToolNames.READ_FILE],
      expected: 0,
    },
    {
      names: [ToolNames.WRITE_FILE, ToolNames.ENTER_PLAN_MODE],
      expected: 1,
    },
    {
      names: [
        ToolNames.READ_FILE,
        ToolNames.ENTER_PLAN_MODE,
        ToolNames.WRITE_FILE,
      ],
      expected: 1,
    },
    {
      names: [ToolNames.ENTER_PLAN_MODE, ToolNames.ENTER_PLAN_MODE],
      expected: 0,
    },
    {
      names: [undefined, ToolNames.ENTER_PLAN_MODE],
      expected: 1,
    },
  ])('returns $expected for $names', ({ names, expected }) => {
    expect(findPlanModeEntryBatchBoundaryIndex(names)).toBe(expected);
  });
});

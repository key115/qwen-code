/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: write-checker.ts の writeToolChecker のテスト。
// Write ツール（ファイル書き込み）の権限チェックのうち、パスが無い入力の扱いを検証する。
import { describe, expect, it } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../../../permissions/manager/decision/index.js';
import { writeToolChecker } from './write-checker.js';
import type { ToolPermissionReason } from '../checker-reasons.js';

const CWD = '/repo';

function contextFor(
  toolName: string,
  rules: PermissionRules,
  overrides: Partial<ToolCheckContext<ToolPermissionReason>> = {},
): ToolCheckContext<ToolPermissionReason> {
  return {
    mode: PermissionModes.Default,
    rules,
    cwd: CWD,
    additionalDirectories: [],
    rulesForTool: rulesForToolName(rules, toolName),
    toolUseId: 'tu-1',
    ...overrides,
  };
}

function emptyRules(): PermissionRules {
  return { allow: {}, ask: {}, deny: {} };
}

// 【補足】判定箇所（decisionPoint）を取り出す。allow では extra 側、ask/deny では reason 側に入るため両方を見る。
function decisionPointOf(result: {
  kind: string;
  extra?: { decisionPoint?: string };
  reason?: { decisionPoint?: string };
}): string | undefined {
  return result.extra?.decisionPoint ?? result.reason?.decisionPoint;
}

describe('writeToolChecker', () => {
  // 【補足】fail-closed（判定できないときは安全側＝拒否に倒す）。検証すべきパスが無い書き込みは deny。
  // ここで allow や ask にすると、パス不明のまま書き込みが通る恐れがある。
  it('fail-closes a write with no path to validate', async () => {
    const result = await writeToolChecker.check(
      {},
      contextFor('Write', emptyRules()),
    );

    expect(result.kind).toBe('deny');
    expect(decisionPointOf(result)).toBe('fs_write.no_path.deny');
  });
});

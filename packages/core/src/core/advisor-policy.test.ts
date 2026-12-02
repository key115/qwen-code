/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { buildAdvisorReminder } from './advisor-policy.js';

// 【補足】このファイルの役割: advisor-policy.ts の buildAdvisorReminder() の単体テスト。
// この関数は、別モデルに助言を求める advisor ツールの使い方をモデルへ伝える
// <system-reminder> 文字列を生成する（packages/core/src/core/client.ts と
// packages/core/src/agents/runtime/agent-core.ts から呼ばれる）。
// 検証観点は次の 3 つ:
//   1. advisor が直接宣言されておらず tool_search/tool_call 経由でしか呼べない場合の案内文
//   2. advisor が直接宣言されている場合の案内文
//   3. 無効化されている・呼び出し手段が無い場合はリマインダーを出さない（undefined）こと
// プロンプト文言の一部を toContain で確認しているので、文言を変えるとテストも更新が必要。

describe('Advisor task policy', () => {
  // 【補足】advisor のスキーマが未宣言（遅延読み込みツール方式）のとき、
  // 「tool_search で select:advisor を探してから呼ぶ」手順と、
  // 「まず文脈を集める」「助言はユーザー承認ではない」という安全上の注意が含まれることを確認する。
  it('guides discovery before the advisor schema is declared', () => {
    const reminder = buildAdvisorReminder(true, ['tool_search', 'tool_call']);
    expect(reminder).toContain('select:advisor');
    expect(reminder).toContain('gather context first');
    expect(reminder).toContain('Advice is not user approval');
  });

  // 【補足】advisor が直接宣言済みなら、検索手順ではなく「引数なしで advisor を呼べ」と案内することを確認する。
  it('uses a direct declaration when available', () => {
    expect(buildAdvisorReminder(true, ['advisor'])).toContain(
      'Call advisor with no arguments.',
    );
  });

  // 【補足】available=false（無効/未許可）の場合や、tool_search と tool_call の片方しか無い・
  // どちらも無い場合は呼び出し手段が成立しないため、リマインダーを付けない（undefined）ことを確認する。
  // 呼べないツールをモデルに案内すると無駄な呼び出しや失敗を誘発するため、この検証が必要。
  it('does not advertise a disabled or unreachable advisor', () => {
    expect(buildAdvisorReminder(false, ['advisor'])).toBeUndefined();
    expect(buildAdvisorReminder(true, ['tool_search'])).toBeUndefined();
    expect(buildAdvisorReminder(true, ['tool_call'])).toBeUndefined();
    expect(buildAdvisorReminder(true, [])).toBeUndefined();
  });
});

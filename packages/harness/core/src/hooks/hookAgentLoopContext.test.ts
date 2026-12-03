/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { TestPermissionManager } from '../test-utils/config.js';
import { createHookAgentLoopContext } from './hookAgentLoopContext.js';

// 【補足】このファイルの役割:
// - hookAgentLoopContext.ts の createHookAgentLoopContext() を検証する。
//   これは「agent 型フック」（フック処理として LLM エージェントを走らせるもの）用の
//   エージェントループコンテキスト（AgentLoopContext）を作る関数。
// - 検証の主眼は権限（permission）の扱い:
//   1. セッションの権限オブジェクトをコピーせず同一インスタンスで共有すること
//   2. フックエージェントは DontAsk モード固定で、ユーザーに確認プロンプトを出せないこと
//   3. セッションに権限オブジェクトが無ければ undefined のままであること
//   ユーザーが見ていない場所で動くエージェントなので、勝手に「確認待ち」で止まったり、
//   権限を迂回したりしないことが重要。

// 【補足】権限マネージャーのスタブ。モードは 'default'、セッション内で Bash を許可するルールを 1 つ持つ。

function makePermission(): TestPermissionManager {
  return {
    getPermissionMode: () => 'default',
    getRules: () => ({ allow: { session: ['Bash'] }, deny: {}, ask: {} }),
  } as unknown as TestPermissionManager;
}

// 【補足】Config のスタブ。createHookAgentLoopContext() が読むメソッドだけを用意している。
// permission を省略すると「権限オブジェクトを持たないセッション」を表す。
function makeConfig(permission?: TestPermissionManager): Config {
  return {
    getToolRegistry: vi.fn().mockReturnValue({}),
    getPromptRegistry: vi.fn().mockReturnValue({}),
    getResourceRegistry: vi.fn().mockReturnValue({}),
    getConversationMessages: vi.fn().mockReturnValue([]),
    stripThoughtsFromConversationHistory: vi.fn(),
    toolCallSnapshots: {},
    permission,
  } as unknown as Config;
}

describe('createHookAgentLoopContext', () => {
  it('shares the session permission object rather than copying its rules', () => {
    // Inheritance is by identity now: the hook agent sees a rule written
    // mid-session because it is looking at the same object, not a snapshot.
    //
    // 日本語
    // 権限の継承は「同一オブジェクトの共有」で行う。スナップショット（コピー）ではなく同じオブジェクトを
    // 見ているので、セッション途中で追加された許可ルールもフックエージェントから見える。
    // 【補足】toBe は参照の同一性（Java の == 相当）を確認する。toEqual だとコピーでも通ってしまう。
    const permission = makePermission();

    const context = createHookAgentLoopContext(
      makeConfig(permission),
      'hook-prompt-1',
    );

    expect(context.permission).toBe(permission);
  });

  // 【補足】permissionContext() が DontAsk モード・確認不可（canPrompt: false）を返すことを確認する。
  // `!` は非 null アサーション（TypeScript に「undefined ではない」と伝えるだけで実行時チェックはない）。
  it('pins the hook agent to DontAsk', () => {
    const context = createHookAgentLoopContext(
      makeConfig(makePermission()),
      'hook-prompt-1',
    );

    expect(context.permissionContext!()).toMatchObject({
      mode: 'dontAsk',
      canPrompt: false,
    });
  });

  it('refuses any ask, since a hook agent has nobody to ask', async () => {
    const context = createHookAgentLoopContext(
      makeConfig(makePermission()),
      'hook-prompt-1',
    );

    const override = context.permissionContext!();
    // DontAsk already denies anything that would have asked; nobody can be
    // prompted for the rest.
    //
    // 日本語
    // DontAsk モードは本来なら確認を求める操作をすべて拒否する。それ以外の操作でも、
    // 確認を求める相手（ユーザー）がいないのでプロンプトは出せない。
    expect(override?.canPrompt).toBe(false);
  });

  it('carries no permission object when the session has none', () => {
    const context = createHookAgentLoopContext(makeConfig(), 'hook-prompt-1');

    expect(context.permission).toBeUndefined();
  });
});

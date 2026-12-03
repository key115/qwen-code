/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  registerFrontmatterHooks,
  clearFrontmatterHooks,
} from './sessionHooks.js';
import { HookEventName, type HookConfig } from './types.js';
import type { HookSystem } from './hookSystem.js';

// 【補足】このファイルの役割: hooks/sessionHooks.ts の registerFrontmatterHooks() / clearFrontmatterHooks() を検証する。
// これらは、スキルやサブエージェント定義ファイル（Markdown）の frontmatter（先頭の YAML 部分）に書かれた
// `hooks:` 設定を、そのスキル／エージェントが動いている間だけ有効な「セッションフック」として登録・解除する。
// 本番の呼び出し元: tools/activate-skill.ts、skills/inlineSkillActivation.ts（スキル）、
// agents/run-agent.ts（サブエージェント）。
// HookSystem はモックにし、registerSessionHook() に渡された引数を calls 配列に記録して検証する。
//
// 【補足】警告ログ（runLogger.warn）が出たかどうかを検証に使うため、ロガーをモック化する。
// vi.mock は巻き上げられるので、下の import では差し替え後のモックが読み込まれる。
vi.mock('../utils/runLogger.js', () => ({
  runLogger: {
    warn: vi.fn(),
    debug: vi.fn(),
    log: vi.fn(),
    error: vi.fn(),
  },
}));

import { runLogger } from '../utils/runLogger.js';

// 【補足】registerSessionHook() に渡された 1 回分の引数を記録する型。
interface RegisteredCall {
  agentId: string;
  config: HookConfig;
  eventName: HookEventName;
  options?: { matcher?: string };
}

// 【補足】登録内容を記録する HookSystem のモックを作る。返り値の calls で登録された内容を、
// clearSessionHooks で解除呼び出しを確認できる。ReturnType<typeof vi.fn> は「vi.fn() の戻り値の型」。
function createMockHookSystem(): {
  hookSystem: HookSystem;
  calls: RegisteredCall[];
  clearSessionHooks: ReturnType<typeof vi.fn>;
} {
  const calls: RegisteredCall[] = [];
  const clearSessionHooks = vi.fn();
  const hookSystem = {
    registerSessionHook: (
      agentId: string,
      config: HookConfig,
      eventName: HookEventName,
      options?: { matcher?: string },
    ) => {
      calls.push({ agentId, config, eventName, options });
    },
    clearSessionHooks,
  } as unknown as HookSystem;
  return { hookSystem, calls, clearSessionHooks };
}

// 【補足】`echo hi` を実行するコマンドフック設定を作るヘルパー。extra で once などの追加項目を足せる。
const commandHook = (extra?: Record<string, unknown>): HookConfig =>
  ({ type: 'command', command: 'echo hi', ...extra }) as HookConfig;

// 【補足】frontmatter の hooks 形式 `{ イベント名: [{ matcher?, hooks: [フック設定] }] }` を 1 件分作るヘルパー。
// `[eventName]: ...` は計算されたプロパティ名（computed property）。
// matcher が undefined のときはキー自体を含めない（`...(条件 ? {...} : {})` の条件付きスプレッド）。
const hooksRecord = (
  eventName: string,
  hook: HookConfig,
  matcher?: string,
): Record<string, unknown> => ({
  [eventName]: [{ ...(matcher !== undefined ? { matcher } : {}), hooks: [hook] }],
});

describe('registerFrontmatterHooks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】HookEventName の全イベントが frontmatter でも受け付けられ、警告なしで登録されることを確認する。
  // 以前は一部のイベントしか許可していなかったため、全体の定義（単一の情報源）と一致していることを守る回帰テスト。
  it('accepts every event in the global HookEventName enum', () => {
    const { hookSystem, calls } = createMockHookSystem();
    const allEvents = Object.values(HookEventName);
    const hooks: Record<string, unknown> = {};
    for (const event of allEvents) {
      Object.assign(hooks, hooksRecord(event, commandHook()));
    }

    registerFrontmatterHooks(hookSystem, 'skill:test', hooks, false, true);

    expect(calls).toHaveLength(allEvents.length);
    expect(runLogger.warn).not.toHaveBeenCalled();
  });

  // 【補足】旧来のエージェント向け許可リストに無かった UserPromptSubmit でも、スキルなら登録でき、
  // matcher もそのまま渡ることを確認する。
  it('registers skill hooks for events outside the old agent subset (e.g. UserPromptSubmit)', () => {
    const { hookSystem, calls } = createMockHookSystem();

    registerFrontmatterHooks(
      hookSystem,
      'skill:test',
      hooksRecord('UserPromptSubmit', commandHook(), 'foo'),
      false,
      true,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].eventName).toBe(HookEventName.UserPromptSubmit);
    expect(calls[0].options?.matcher).toBe('foo');
  });

  // 【補足】存在しないイベント名は登録せず、警告ログを出す（設定ミスに気づけるように、かつ全体を失敗させない）。
  it('warns and skips unknown event names', () => {
    const { hookSystem, calls } = createMockHookSystem();

    registerFrontmatterHooks(
      hookSystem,
      'skill:test',
      hooksRecord('NotARealEvent', commandHook()),
      false,
      true,
    );

    expect(calls).toHaveLength(0);
    expect(runLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Ignoring unknown frontmatter hook event'),
    );
  });

  // 【補足】サブエージェント（isAgent=true）の frontmatter に書かれた Stop は SubagentStop に読み替える。
  // そうしないとメインセッションの停止時に発火してしまい、「このサブエージェントが終わったとき」という
  // 定義者の意図とずれる。メインセッションで動くスキルでは Stop のまま登録する。
  it('remaps Stop to SubagentStop for agents but not for main-session skills', () => {
    const { hookSystem: agentSystem, calls: agentCalls } =
      createMockHookSystem();
    registerFrontmatterHooks(
      agentSystem,
      'agent-1',
      hooksRecord('Stop', commandHook()),
      true,
    );
    expect(agentCalls[0].eventName).toBe(HookEventName.SubagentStop);

    const { hookSystem: skillSystem, calls: skillCalls } =
      createMockHookSystem();
    registerFrontmatterHooks(
      skillSystem,
      'skill:test',
      hooksRecord('Stop', commandHook()),
      false,
      true,
    );
    expect(skillCalls[0].eventName).toBe(HookEventName.Stop);
  });

  // 【補足】once（1 回だけ実行）フラグはスキル由来（fromSkill=true）のときだけ有効で、
  // エージェント由来では登録前に取り除かれることを確認する。`'once' in obj` はプロパティの存在判定。
  it('strips once for agent frontmatter but keeps it for skill frontmatter', () => {
    const { hookSystem: agentSystem, calls: agentCalls } =
      createMockHookSystem();
    registerFrontmatterHooks(
      agentSystem,
      'agent-1',
      hooksRecord('PreToolUse', commandHook({ once: true })),
      true,
      false,
    );
    expect('once' in agentCalls[0].config).toBe(false);

    const { hookSystem: skillSystem, calls: skillCalls } =
      createMockHookSystem();
    registerFrontmatterHooks(
      skillSystem,
      'skill:test',
      hooksRecord('PreToolUse', commandHook({ once: true })),
      false,
      true,
    );
    expect(
      (skillCalls[0].config as unknown as Record<string, unknown>)['once'],
    ).toBe(true);
  });

  // 【補足】matcher の要素がオブジェクトでない（'not-an-object'）など形が不正な場合は、警告して無視する。
  it('skips invalid matcher entries with a warning', () => {
    const { hookSystem, calls } = createMockHookSystem();

    registerFrontmatterHooks(
      hookSystem,
      'skill:test',
      { PreToolUse: ['not-an-object'] },
      false,
      true,
    );

    expect(calls).toHaveLength(0);
    expect(runLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Invalid matcher'),
    );
  });
});

describe('clearFrontmatterHooks', () => {
  // 【補足】解除は agentId をキーに HookSystem.clearSessionHooks() へ委譲するだけであることを確認する。
  // スキル／エージェント終了時にそのフックが残り続けないようにするための処理。
  it('delegates to hookSystem.clearSessionHooks with the agentId', () => {
    const { hookSystem, clearSessionHooks } = createMockHookSystem();

    clearFrontmatterHooks(hookSystem, 'skill:test');

    expect(clearSessionHooks).toHaveBeenCalledWith('skill:test');
  });
});

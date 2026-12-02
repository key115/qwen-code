/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hookPlanner.ts（HookPlanner と matcher 照合ヘルパー）の単体テスト。
// HookPlanner はイベント発生時に HookRegistry から該当イベントのフックを取り出し、matcher で絞り込み・
// 重複除去して実行計画（hookConfigs / sequential）を作る。hookEventHandler.ts の executeHooks() から呼ばれる。
// 主な検証内容:
//   - getHookMatcherTarget: イベント種別ごとに matcher をどの値（ツール名・エージェント種別・トリガー等）と照合するか。
//   - createExecutionPlan: 該当なしなら null、sequential の伝播、重複除去。
//   - matchesContext: 空文字/'*' のワイルドカード、完全一致、正規表現、'|' 区切り、不正な正規表現の完全一致フォールバック、
//     Claude Code 風のツール表示名（Bash, Read, WriteFile 等）と実行時ツール ID（run_shell_command 等）の対応付け。
//   - 末尾の describe は本物の HookRegistry を使い、サブエージェント単位で登録されたフックの所有者分離を検証する。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HookRegistry, HookRegistryEntry } from './hookRegistry.js';
import {
  getHookMatcherTarget,
  getToolMatcherTargets,
  HookPlanner,
} from './hookPlanner.js';
import type { HookEventContext } from './hookPlanner.js';
import { HookEventName, HookType, HooksConfigSource } from './types.js';

// 【補足】enum（HookEventName）の各メンバーを分割代入で取り出し、テスト内で短い名前で書けるようにしている。
const {
  InstructionsLoaded,
  MessageDisplay,
  Notification,
  PermissionDenied,
  PostCompact,
  PostToolBatch,
  PostToolUse,
  PreCompact,
  PreToolUse,
  SessionDelete,
  SessionStart,
  StopFailure,
  SubagentStart,
  SubagentStop,
  UserPromptExpansion,
  UserPromptSubmit,
} = HookEventName;

describe('HookPlanner', () => {
  let mockRegistry: HookRegistry;
  let planner: HookPlanner;

  // 【補足】HookRegistry は getHooksForEvent だけを持つモックにし、返すエントリーを各テストで指定する。
  beforeEach(() => {
    mockRegistry = {
      getHooksForEvent: vi.fn(),
    } as unknown as HookRegistry;
    planner = new HookPlanner(mockRegistry);
  });

  /** An enabled project `echo test` command hook; `fields` add or override. （有効化済みのプロジェクト設定の `echo test` コマンドフックのエントリー。`fields` で項目を追加・上書きする） */
  const entry = (
    eventName: HookEventName,
    fields: Partial<HookRegistryEntry> = {},
  ): HookRegistryEntry => ({
    config: { type: HookType.Command, command: 'echo test' },
    source: HooksConfigSource.Project,
    eventName,
    enabled: true,
    ...fields,
  });

  const register = (...entries: HookRegistryEntry[]) =>
    vi.mocked(mockRegistry.getHooksForEvent).mockReturnValue(entries);

  // Registers one hook (with `matcher` only when given) and plans `context`.
  // フックを 1 つ登録し（`matcher` は指定時のみ付ける）、`context` で実行計画を作る。
  // 【補足】expectMatch / expectNoMatch は「計画が作られた（＝マッチした）か、null（＝マッチしない）か」を確認する。
  // `Parameters<typeof planOne>` は関数の引数リストの型をタプルとして取り出すユーティリティ型。
  const planOne = (
    eventName: HookEventName,
    matcher?: string,
    context?: HookEventContext,
  ) => {
    register(entry(eventName, matcher === undefined ? {} : { matcher }));
    return planner.createExecutionPlan(eventName, context);
  };
  const expectMatch = (...args: Parameters<typeof planOne>) =>
    expect(planOne(...args)).not.toBeNull();
  const expectNoMatch = (...args: Parameters<typeof planOne>) =>
    expect(planOne(...args)).toBeNull();

  // 【補足】イベント種別 → 照合対象（kind と target）の対応を検証する。コンテキストに値が無ければ target は ''。
  // matcher の概念が無いイベント（UserPromptSubmit など）は undefined を返し、その場合は全フックが対象になる。
  describe('getHookMatcherTarget', () => {
    it('returns tool name targets for tool events', () => {
      expect(getHookMatcherTarget(PreToolUse, { toolName: 'shell' })).toEqual({
        kind: 'toolName',
        target: 'shell',
      });
      expect(getHookMatcherTarget(PostToolUse)).toEqual({
        kind: 'toolName',
        target: '',
      });
      // PermissionDenied is permission-related, so it uses the same tool-name
      // matcher as PermissionRequest rather than a classifier-reason matcher.
      // PermissionDenied は権限に関するイベントなので、拒否理由（分類器の理由）ではなく、
      // PermissionRequest と同じツール名の matcher を使う。
      expect(
        getHookMatcherTarget(PermissionDenied, { toolName: 'Bash' }),
      ).toEqual({ kind: 'toolName', target: 'Bash' });
    });

    it('returns agent type targets for subagent events', () => {
      expect(
        getHookMatcherTarget(SubagentStart, { agentType: 'explorer' }),
      ).toEqual({ kind: 'agentType', target: 'explorer' });
    });

    it('returns trigger targets for compact events', () => {
      expect(getHookMatcherTarget(PreCompact, { trigger: 'manual' })).toEqual({
        kind: 'trigger',
        target: 'manual',
      });
    });

    it('returns session trigger targets for session events', () => {
      expect(
        getHookMatcherTarget(SessionStart, { trigger: 'startup' }),
      ).toEqual({ kind: 'sessionTrigger', target: 'startup' });
    });

    it('returns error targets for stop failure events', () => {
      expect(
        getHookMatcherTarget(StopFailure, { error: 'rate_limit' }),
      ).toEqual({ kind: 'error', target: 'rate_limit' });
    });

    it('returns notification type targets for notification events', () => {
      expect(
        getHookMatcherTarget(Notification, {
          notificationType: 'permission_prompt',
        }),
      ).toEqual({ kind: 'notificationType', target: 'permission_prompt' });
    });

    it('returns file path targets for instruction load events', () => {
      expect(
        getHookMatcherTarget(InstructionsLoaded, {
          filePath: '/repo/.qwen/QWEN.local.md',
        }),
      ).toEqual({ kind: 'filePath', target: '/repo/.qwen/QWEN.local.md' });
    });

    // 【補足】FileChanged はフルパスではなくファイル名（basename）で照合する。監視ディレクトリの場所に依存せず
    // matcher（例: 'topic.md'）を書けるようにするため。
    it('matches FileChanged using the basename without the watched directory', () => {
      expect(
        getHookMatcherTarget(HookEventName.FileChanged, {
          filePath: '/outside/memory/topic.md',
        }),
      ).toEqual({ kind: 'filePath', target: 'topic.md' });
    });

    it('returns command name targets for user prompt expansion events', () => {
      expect(
        getHookMatcherTarget(UserPromptExpansion, { commandName: 'goal' }),
      ).toEqual({ kind: 'commandName', target: 'goal' });
    });

    it('returns undefined for events without matcher semantics', () => {
      expect(getHookMatcherTarget(UserPromptSubmit)).toBe(undefined);
      expect(getHookMatcherTarget(PostToolBatch)).toBe(undefined);
      expect(getHookMatcherTarget(SessionDelete)).toBe(undefined);
      expect(getHookMatcherTarget(MessageDisplay)).toBe(undefined);
    });
  });

  // 【補足】実行計画の作成: 該当フックが無ければ null（実行不要）、1 つでも sequential なら計画全体が逐次実行、
  // 同一設定のフックは 1 つにまとめる（重複除去）。
  describe('createExecutionPlan', () => {
    it('should return null when no hooks for event', () => {
      register();
      expect(planner.createExecutionPlan(PreToolUse)).toBeNull();
    });

    it('should return null when no hooks match context', () => {
      expectNoMatch(PreToolUse, 'bash', { toolName: 'glob' });
    });

    it('should create plan with matching hooks', () => {
      register(
        entry(PreToolUse, {
          config: {
            type: HookType.Command,
            command: 'echo test',
            name: 'test-hook',
          },
        }),
      );

      const result = planner.createExecutionPlan(PreToolUse);

      expect(result).not.toBeNull();
      expect(result!.eventName).toBe(PreToolUse);
      expect(result!.hookConfigs).toHaveLength(1);
      expect(result!.sequential).toBe(false);
    });

    it('should set sequential to true when any hook has sequential=true', () => {
      register(entry(PreToolUse, { sequential: true }));
      expect(planner.createExecutionPlan(PreToolUse)!.sequential).toBe(true);
    });

    it('should deduplicate hooks with same config', () => {
      const config = { type: HookType.Command as const, command: 'echo test' };
      register(entry(PreToolUse, { config }), entry(PreToolUse, { config }));
      const result = planner.createExecutionPlan(PreToolUse);
      expect(result!.hookConfigs).toHaveLength(1);
    });

    // 【補足】prompt フックの重複判定はプロンプト全文で行う。先頭 50 文字が同じだけの別プロンプトを
    // 誤って同一視して片方を落とさないことの回帰テスト（【推測】以前は先頭 50 文字をキーにしていた）。
    it('should not deduplicate prompt hooks that only share the first 50 characters', () => {
      const sharedPrefix = 'a'.repeat(50);
      const [entry1, entry2] = ['first', 'second'].map((which) =>
        entry(UserPromptSubmit, {
          config: {
            type: HookType.Prompt,
            prompt: `${sharedPrefix}-${which} prompt`,
          },
        }),
      );
      register(entry1, entry2);

      const result = planner.createExecutionPlan(UserPromptSubmit);

      expect(result).not.toBeNull();
      expect(result!.hookConfigs).toHaveLength(2);
      expect(result!.hookConfigs).toEqual([entry1.config, entry2.config]);
    });

    it('matches user prompt expansion hooks by command name', () => {
      const hook = entry(UserPromptExpansion, { matcher: 'goal' });
      register(hook);
      const result = planner.createExecutionPlan(UserPromptExpansion, {
        commandName: 'goal',
      });
      expect(result).not.toBeNull();
      expect(result!.hookConfigs).toEqual([hook.config]);
    });

    it('matches user prompt expansion command names with invalid-regex fallback', () => {
      const hook = entry(UserPromptExpansion, { matcher: '[invalid(regex' });
      register(hook);
      const result = planner.createExecutionPlan(UserPromptExpansion, {
        commandName: '[invalid(regex',
      });
      expect(result).not.toBeNull();
      expect(result!.hookConfigs).toEqual([hook.config]);
    });
  });

  // 【補足】matcher 文字列と照合値の照合規則（hookPlanner.ts の matchesContext / hook-matcher.ts）を網羅的に検証する:
  //   - matcher 無し・コンテキスト無し・空文字・'*' はすべてにマッチ。前後の空白はトリムされる。
  //   - それ以外は正規表現として評価（'|' 区切りもこれで表現できる）。不正な正規表現なら完全一致にフォールバック。
  //   - ツール名は実行時 ID（write_file）に加え、表示名（WriteFile）・旧名（SearchFiles 等）・Claude Code 名（Bash/Read/Write）
  //     の別名でもマッチする。ただし別名展開は完全一致のみで、正規表現の評価や除外パターンのすり抜けには使われない。
  describe('matchesContext', () => {
    it('should match all when no matcher', () => {
      expectMatch(PreToolUse, undefined, { toolName: 'bash' });
    });

    it('should match all when no context', () => {
      expectMatch(PreToolUse, 'bash');
    });

    it('should match empty string as wildcard', () => {
      expectMatch(PreToolUse, '', { toolName: 'bash' });
    });

    it('should match asterisk as wildcard', () => {
      expectMatch(PreToolUse, '*', { toolName: 'bash' });
    });

    it('should match tool name with exact string', () => {
      expectMatch(PreToolUse, 'bash', { toolName: 'bash' });
    });

    it('matches built-in tool display names against runtime tool ids', () => {
      expectMatch(PreToolUse, 'WriteFile', {
        toolName: 'write_file',
      });
    });

    it('matches pipe-separated display names against runtime tool ids', () => {
      expectMatch(PreToolUse, 'WriteFile|Edit', {
        toolName: 'write_file',
      });
    });

    it('matches legacy tool aliases against runtime tool ids', () => {
      expectMatch(PreToolUse, 'SearchFiles', {
        toolName: 'grep_search',
      });
    });

    it('matches legacy runtime aliases against runtime tool ids', () => {
      expectMatch(PreToolUse, 'search_file_content', {
        toolName: 'grep_search',
      });
    });

    it.each([
      ['Bash', 'run_shell_command'],
      ['Read', 'read_file'],
      ['Write', 'write_file'],
      ['Write|Edit', 'write_file'],
    ])(
      'matches the Claude Code tool name %s against %s',
      (matcher, toolName) => {
        expectMatch(PreToolUse, matcher, { toolName });
      },
    );

    // 【補足】Claude Code のツール名は、対応する 1 つのツールにだけ展開される（意味の近い別ツールまで広げない）。
    it.each([
      ['Read', 'grep_search'],
      ['Read', 'list_directory'],
      ['Edit', 'write_file'],
      ['Bash', 'monitor'],
    ])(
      'does not expand the Claude Code tool name %s to %s',
      (matcher, toolName) => {
        expectNoMatch(PreToolUse, matcher, { toolName });
      },
    );

    it('lists each tool matcher target once', () => {
      const targets = getToolMatcherTargets('run_shell_command');

      expect(targets).toEqual(
        expect.arrayContaining(['run_shell_command', 'Shell', 'Bash']),
      );
      expect(new Set(targets).size).toBe(targets.length);
    });

    // 【補足】'Edit' を正規表現として別名（例: NotebookEdit）に部分一致させない。正規表現は実行時 ID にだけ適用される。
    it('does not match regex against tool aliases', () => {
      expectNoMatch(PreToolUse, 'Edit', { toolName: 'notebook_edit' });
    });

    // 【補足】否定先読み `(?!write_file)` で write_file を除外する matcher が、別名（WriteFile 等）経由でマッチしてしまわないこと。
    // 除外指定がすり抜けると、利用者が意図しないツールでフックが動いてしまう。
    it('does not let alias expansion bypass runtime id regex exclusions', () => {
      expectNoMatch(PreToolUse, '^(?!write_file).*$', {
        toolName: 'write_file',
      });
    });

    it('passes through unknown tool ids without aliases', () => {
      expect(getToolMatcherTargets('third_party__click')).toEqual([
        'third_party__click',
      ]);
    });

    it('should not match tool name with different exact string', () => {
      expectNoMatch(PreToolUse, 'bash', { toolName: 'glob' });
    });

    it('should match tool name with regex', () => {
      expectMatch(PreToolUse, '^bash.*', { toolName: 'bash' });
    });

    it('should match tool name with regex wildcard', () => {
      expectMatch(PreToolUse, '.*', { toolName: 'any-tool' });
    });

    it('should match trigger with exact string', () => {
      expectMatch(PreCompact, 'auto', { trigger: 'auto' });
    });

    it('should not match trigger with different string', () => {
      expectNoMatch(PreCompact, 'auto', { trigger: 'manual' });
    });

    it('should match when context has both toolName and trigger (prefers toolName)', () => {
      expectMatch(PreToolUse, 'bash', {
        toolName: 'bash',
        trigger: 'api',
      });
    });

    it('should match with trimmed matcher', () => {
      expectMatch(PreToolUse, '  bash  ', { toolName: 'bash' });
    });

    // Invalid regex falls back to exact match: 'bash' must NOT match...
    // 不正な正規表現は完全一致にフォールバックする: 'bash' はマッチしてはならない…
    it('should fallback to exact match when regex is invalid', () => {
      expectNoMatch(PreToolUse, '[invalid(regex', {
        toolName: 'bash',
      });
    });

    // ...while the literal '[invalid(regex' must.
    // …一方、文字列そのままの '[invalid(regex' はマッチしなければならない。
    it('should match using fallback exact match when regex is invalid', () => {
      expectMatch(PreToolUse, '[invalid(regex', {
        toolName: '[invalid(regex',
      });
    });

    it('should handle complex invalid regex gracefully', () => {
      expectNoMatch(PreToolUse, '(unclosed', { toolName: 'bash' });
    });

    it('should match notification type with exact string', () => {
      expectMatch(Notification, 'permission_prompt', {
        notificationType: 'permission_prompt',
      });
    });

    it('should not match notification type with different string', () => {
      expectNoMatch(Notification, 'permission_prompt', {
        notificationType: 'idle_prompt',
      });
    });

    it('should match idle_prompt notification type', () => {
      expectMatch(Notification, 'idle_prompt', {
        notificationType: 'idle_prompt',
      });
    });

    it('should match instruction loaded file paths with regex', () => {
      expectMatch(InstructionsLoaded, '\\.qwen/QWEN\\.local\\.md$', {
        filePath: '/repo/.qwen/QWEN.local.md',
      });
    });

    it('should not match unrelated instruction loaded file paths', () => {
      expectNoMatch(InstructionsLoaded, '\\.qwen/QWEN\\.local\\.md$', {
        filePath: '/repo/QWEN.md',
      });
    });

    it('should match auth_success notification type', () => {
      expectMatch(Notification, 'auth_success', {
        notificationType: 'auth_success',
      });
    });

    it('should match elicitation_dialog notification type', () => {
      expectMatch(Notification, 'elicitation_dialog', {
        notificationType: 'elicitation_dialog',
      });
    });

    it('should match all notification types when matcher is wildcard', () => {
      expectMatch(Notification, '*', {
        notificationType: 'any_notification_type',
      });
    });

    it('should match agent type with exact string for SubagentStart', () => {
      expectMatch(SubagentStart, 'code-reviewer', {
        agentType: 'code-reviewer',
      });
    });

    it('should not match agent type with different string for SubagentStart', () => {
      expectNoMatch(SubagentStart, 'code-reviewer', {
        agentType: 'qwen-tester',
      });
    });

    it('should match agent type with regex for SubagentStart', () => {
      expectMatch(SubagentStart, '^code-.*', {
        agentType: 'code-reviewer',
      });
    });

    it('should match agent type with wildcard for SubagentStart', () => {
      expectMatch(SubagentStart, '*', { agentType: 'any-agent' });
    });

    it('should match agent type with exact string for SubagentStop', () => {
      expectMatch(SubagentStop, 'qwen-tester', {
        agentType: 'qwen-tester',
      });
    });

    it('should not match agent type with different string for SubagentStop', () => {
      expectNoMatch(SubagentStop, 'qwen-tester', {
        agentType: 'code-reviewer',
      });
    });

    it('should match agent type with regex for SubagentStop', () => {
      expectMatch(SubagentStop, '.*tester$', {
        agentType: 'qwen-tester',
      });
    });

    it('should fallback to exact match when regex is invalid for SubagentStart', () => {
      expectNoMatch(SubagentStart, '[invalid(regex', {
        agentType: 'code-reviewer',
      });
    });

    it('should match using fallback exact match when regex is invalid for SubagentStart', () => {
      expectMatch(SubagentStart, '[invalid(regex', {
        agentType: '[invalid(regex',
      });
    });

    it('should match regex wildcard .* for SubagentStop', () => {
      expectMatch(SubagentStop, '.*', {
        agentType: 'any-agent-type',
      });
    });

    // StopFailure matcher tests
    // StopFailure の matcher テスト（エラー種別で照合）
    it('should match error type with exact string for StopFailure', () => {
      expectMatch(StopFailure, 'rate_limit', {
        error: 'rate_limit',
      });
    });

    it('should not match error type with different string for StopFailure', () => {
      expectNoMatch(StopFailure, 'rate_limit', {
        error: 'authentication_failed',
      });
    });

    it('should match all error types when matcher is wildcard for StopFailure', () => {
      expectMatch(StopFailure, '*', { error: 'billing_error' });
    });

    it('matches a pipe-separated list of notification types', () => {
      register(
        entry(Notification, { matcher: 'permission_prompt|idle_prompt' }),
      );

      expect(
        planner.createExecutionPlan(Notification, {
          notificationType: 'idle_prompt',
        }),
      ).not.toBeNull();
      expect(
        planner.createExecutionPlan(Notification, {
          notificationType: 'auth_success',
        }),
      ).toBeNull();
    });

    it('matches notification types with a regex', () => {
      register(entry(Notification, { matcher: '^elicitation_' }));

      expect(
        planner.createExecutionPlan(Notification, {
          notificationType: 'elicitation_dialog',
        }),
      ).not.toBeNull();
      expect(
        planner.createExecutionPlan(Notification, {
          notificationType: 'idle_prompt',
        }),
      ).toBeNull();
    });

    it('matches a pipe-separated list of compact triggers', () => {
      expectMatch(PreCompact, 'manual|auto', { trigger: 'auto' });
    });

    it('matches a pipe-separated list of stop failure error types', () => {
      register(entry(StopFailure, { matcher: 'rate_limit|server_error' }));

      expect(
        planner.createExecutionPlan(StopFailure, { error: 'server_error' }),
      ).not.toBeNull();
      expect(
        planner.createExecutionPlan(StopFailure, { error: 'unknown' }),
      ).toBeNull();
    });

    // PostCompact matcher tests
    // PostCompact の matcher テスト（トリガー manual/auto で照合）
    it('should match trigger with exact string for PostCompact', () => {
      expectMatch(PostCompact, 'manual', { trigger: 'manual' });
    });

    it('should not match trigger with different string for PostCompact', () => {
      expectNoMatch(PostCompact, 'manual', { trigger: 'auto' });
    });

    it('should match all triggers when matcher is wildcard for PostCompact', () => {
      expectMatch(PostCompact, '*', { trigger: 'manual' });
    });

    it('should match auto trigger for PostCompact', () => {
      expectMatch(PostCompact, 'auto', { trigger: 'auto' });
    });
  });
});

// 【補足】本物の HookRegistry（動的 import）を使った統合寄りのテスト。サブエージェントが addAgentHooks() で
// 登録したフックの所有者分離と信頼判定を検証する。手順:
//   1. ユーザー設定のグローバルフック 'global' と、同名（name: 'same'）のエージェント A 用・B 用フックを登録する。
//   2. 発火元（sessionId / agentId）ごとの計画: メイン（null）は global のみ、A は global + A、B は global + B、
//      未登録の C や別セッション s2 の A は global のみ。所有者無しの計画（owner 未指定）にもエージェントフックは載らない。
//      → 所有者での絞り込みを重複除去「より前」に行うので、同名の A と B が互いを消し合わない。
//   3. A の出所の信頼が外れる（trusted = false）と A のフックだけ消え、設定の再読み込み（reloadConfiguredHooks）後も
//      エージェントフックは残り、信頼が戻れば再び実行対象になる。
//   4. 同じエージェント A が新たに登録（再開）した後、古い登録の解除関数 disposeA を 2 回呼んでも
//      新しい登録（'resumed A'）は消えない（解除は登録 ID 単位で冪等）。
describe('agent hook ownership with a real registry', () => {
  it('filters before dedup and preserves exact session/agent identity through reload and dispose', async () => {
    const { HookRegistry } = await import('./hookRegistry.js');
    const registry = new HookRegistry({
      getProjectRoot: () => '/source',
      isTrustedFolder: () => true,
      getSystemHooks: () => ({}),
      getUserHooks: () => ({
        [HookEventName.PreToolUse]: [
          { hooks: [{ type: HookType.Command, command: 'global' }] },
        ],
      }),
      getProjectHooks: () => ({}),
      getExtensions: () => [],
    });
    await registry.initialize();
    const planner = new HookPlanner(registry);
    let trusted = true;
    const local = (description: string) => ({
      [HookEventName.PreToolUse]: [
        {
          matcher: 'Read',
          hooks: [
            {
              type: HookType.Command as const,
              command: 'same',
              name: 'same',
              description,
            },
          ],
        },
      ],
    });
    const disposeA = registry.addAgentHooks(local('A'), 'registration-A', {
      owner: { sessionId: 's1', agentId: 'A' },
      isSourceTrusted: () => trusted,
    });
    registry.addAgentHooks(local('B'), 'registration-B', {
      owner: { sessionId: 's1', agentId: 'B' },
    });
    const plan = (agentId: string | null, sessionId = 's1') =>
      planner
        .createExecutionPlan(
          HookEventName.PreToolUse,
          { toolName: 'read_file' },
          { runtimeId: 'runtime', sessionId, agentId },
        )
        ?.hookConfigs.map(
          (hook) =>
            hook.description ??
            (hook.type === HookType.Command ? hook.command : hook.type),
        );
    expect(plan(null)).toEqual(['global']);
    expect(plan('A')).toEqual(['global', 'A']);
    expect(plan('B')).toEqual(['global', 'B']);
    expect(plan('C')).toEqual(['global']);
    expect(plan('A', 's2')).toEqual(['global']);
    expect(
      planner.createExecutionPlan(HookEventName.PreToolUse)?.hookConfigs,
    ).toHaveLength(1);
    trusted = false;
    expect(plan('A')).toEqual(['global']);
    expect(plan('B')).toEqual(['global', 'B']);
    await registry.reloadConfiguredHooks();
    expect(plan('A')).toEqual(['global']);
    trusted = true;
    expect(plan('A')).toEqual(['global', 'A']);
    registry.addAgentHooks(local('resumed A'), 'registration-A-new', {
      owner: { sessionId: 's1', agentId: 'A' },
    });
    disposeA();
    disposeA();
    expect(plan('A')).toEqual(['global', 'resumed A']);
    expect(plan('B')).toEqual(['global', 'B']);
  });
});

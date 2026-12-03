/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Skill ツール（ActivateSkillTool, activate-skill.ts）の単体テスト。
// Skill ツールは、LLM が「この作業には test-skill を使う」と判断したときに呼ぶツールで、
// SKILL.md の本文（手順書）を読み込み、引数（$ARGUMENTS など）を埋め込んだうえで会話に追加する。
//   - inline スキル: 本文を newMessages（メタ扱いのユーザーメッセージ）として会話に差し込み、LLM がそれに従って作業を続ける
//   - fork スキル（context: 'fork'）: 本文をプロンプトにしたサブエージェントを起動し、その出力を結果として返す
// ほかに、同じスキルの本文を二重に読み込まない重複排除、モデルからの呼び出し禁止（disableModelInvocation）、
// 本文中のシェルコマンド実行（!`cmd`）のポリシーによる無効化、フックへの帰属情報（attribution）の受け渡しなどを検証する。
// SkillManager や Config は vi.fn() で作ったフェイク、サブエージェント実行（runSubagent）は vi.spyOn でモック化している。
import { getMemoryTypesBody } from '../memory/memory-types.js';
import { systemPromptFromText } from '../prompts/system-prompt.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ActivateSkillTool,
  executeForkedSkillDirect,
} from './activate-skill.js';
import { SkillCallLifecycle } from '../skills/skillCallLifecycle.js';
import type { Config } from '../config/config.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { Message } from '../protocol/transcript/message.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import * as agentSetup from '../agents/agent-setup.js';
import * as runSubagentModule from '../agents/run-subagent.js';
import { RESOLVED_AGENT_REASONING } from '../agents/types.js';
import type { EffortValue } from '../utils/frontmatterParsers.js';
import type { ExtensionExecutionRawRecord } from '../extensions/extension-features.js';
import type { ToolUseContext } from './tool-types.js';

// 【補足】スキル本文中のシェルコマンドを実行する関数をモック化し、本文をそのまま返すようにする（実際にシェルを動かさないため）。
// importOriginal で本物のモジュールを読み込み、その関数だけを差し替える部分モックのパターン。
vi.mock('../utils/promptShellExecution.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/promptShellExecution.js')>();
  return {
    ...actual,
    executeShellCommandsInPrompt: vi
      .fn()
      .mockImplementation(async (body: string) => body),
  };
});

describe('ActivateSkillTool', () => {
  let mockConfig: Config;
  let tool: ActivateSkillTool;

  // 【補足】各テストの準備: 'test-skill' を 1 件だけ持つ SkillManager のフェイクと、それを返す Config のフェイクを作る。
  // getSkill は大文字小文字を無視して名前を照合し、本文には ${QWEN_SKILL_DIR}（スキルのディレクトリに置換される変数）を含めている。
  // activateSkill / getRenderedBody は「エージェントごとに描画済みの本文」を Map に保存・参照し、重複排除テストで使う。
  beforeEach(() => {
    const skills = [
      {
        name: 'test-skill',
        description: 'A test skill',
        location: '/path/to/test-skill/SKILL.md',
        skillRoot: '/registered/test-skill-root',
      },
    ];
    const renderedBodies = new Map<string, string>();
    const skillManager = {
      recordUsage: vi.fn().mockResolvedValue(undefined),
      getSkills: vi.fn().mockReturnValue(skills),
      getModelVisibleSkills: vi.fn(),
      getAllSkills: vi.fn().mockReturnValue(skills),
      isSkillAllowedForMainSession: vi.fn().mockReturnValue(true),
      getSkill: vi.fn().mockImplementation((name: string) => {
        if (name.toLowerCase() === 'test-skill') {
          return {
            name: 'test-skill',
            description: 'A test skill',
            location: '/path/to/test-skill/SKILL.md',
            skillRoot: '/registered/test-skill-root',
            body: 'Skill instructions content. ${QWEN_SKILL_DIR}',
          };
        }
        return null;
      }),
      activateSkill: vi.fn((name: string, body: string, agentId: string) => {
        renderedBodies.set(`${agentId}:${name}`, body);
      }),
      getRenderedBody: (name: string, agentId: string) =>
        renderedBodies.get(`${agentId}:${name}`),
      clearInvokedSkillsForAgent: vi.fn(),
    };
    // Mirror the real accessor: model-visible excludes disableModelInvocation.
    // Delegating to getSkills lets tests that update getSkills flow through
    // without also stubbing getModelVisibleSkills.
    // （訳）本物のアクセサーと同じ振る舞いにする。モデルに見えるスキルは disableModelInvocation のものを除外する。
    // getSkills に委譲することで、getSkills を差し替えたテストでは getModelVisibleSkills を別途スタブしなくても反映される。
    skillManager.getModelVisibleSkills.mockImplementation(() =>
      skillManager
        .getSkills()
        .filter(
          (s: { disableModelInvocation?: boolean }) =>
            !s.disableModelInvocation,
        ),
    );
    mockConfig = {
      isWorkflowsEnabled: vi.fn().mockReturnValue(false),
      getWorkspaceContext: vi.fn().mockReturnValue({
        addDirectory: vi.fn(),
        addReadOnlyPath: vi.fn(),
      }),
      getSkillManager: vi.fn().mockReturnValue(skillManager),
      getWorkingDir: vi.fn().mockReturnValue('/test/workspace'),
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      getModel: vi.fn().mockReturnValue('parent-session-model'),
      isSkillShellExecutionDisabled: vi.fn().mockReturnValue(false),
      getShellExecutionConfig: vi.fn().mockReturnValue({}),
    } as unknown as Config;
    tool = new ActivateSkillTool(mockConfig);
  });

  // 【補足】vi.stubEnv で設定した環境変数を各テスト後に元に戻す。
  afterEach(() => vi.unstubAllEnvs());

  // 【補足】凍結（Object.freeze）された子コンテキストで実行してもエラーにならず、Skill の帰属情報（skillHookContext）を
  // 共有コンテキストに書き込まないことを確認する（並列実行中の他ツールへ情報が漏れないようにするため）。
  it('executes with a frozen child context without writing Skill attribution onto it', async () => {
    const { createChildToolUseContext } = await import('./tool-use-context-factory.js');
    const parent = Object.freeze({ signal: new AbortController().signal });
    const { ctx, cleanup } = createChildToolUseContext(parent);
    try {
      const result = await tool.build({ skill: 'test-skill' }).executeWithContext!(ctx);
      expect(result.error).toBeUndefined();
      expect(Object.isFrozen(ctx)).toBe(true);
      expect(ctx).not.toHaveProperty('skillHookContext');
    } finally { cleanup(); }
  });

  // 【補足】旧来のテレメトリが無効でも、拡張機能の実行記録（extensionExecutionRawRecord）にスキル名と起動元（model_tool）が記録されることを確認する。
  it('collects selected Skill facts when legacy telemetry is disabled', async () => {
    const rawRecord: Partial<ExtensionExecutionRawRecord> = {};
    const invocation = tool.build({ skill: 'test-skill' });
    await invocation.executeWithContext!({ signal: new AbortController().signal, extensionExecutionRawRecord: rawRecord } as ToolUseContext);
    expect(rawRecord).toMatchObject({ skillName: 'test-skill', activationSource: 'model_tool' });
  });

  // 【補足】フック（PostToolUse 等）に渡される businessId などの帰属情報を検証するテスト群。
  describe('runtime hook businessId', () => {
    // 【補足】スラッシュコマンドから直接実行した fork スキルが end_turn（通常終了）でも max_turns（ターン上限到達）でも
    // 出力を返し、PostToolUse フックに親の businessId・成功状態が渡されることを確認する。
    // post.mock.calls[0][11] はフック呼び出しの 12 番目の引数（帰属情報オブジェクト）を指す。
    it.each(['end_turn', 'max_turns'] as const)(
      'returns direct slash fork output and parent attribution after %s',
      async (reason) => {
        const post = vi.fn(async (..._args: unknown[]) => undefined);
        Object.assign(mockConfig, {
          getAgentRegistry: () => undefined,
          getToolRegistry: () => ({ getAllTools: () => [] }),
          getHookSystem: () => ({
            clearSessionHooks: () => {},
            firePreToolUseEvent: async () => undefined,
            firePostToolUseEvent: post,
          }),
        });
        const skill = {
          name: 'fork',
          description: '',
          location: '/skill/SKILL.md',
          skillRoot: '/skill',
          body: 'instructions',
          context: 'fork' as const,
        };
        vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(skill);
        const registries = vi
          .spyOn(agentSetup, 'buildSubagentRegistries')
          .mockResolvedValueOnce({
            toolRegistry: {},
            toolBridge: { dispose: () => {} },
            schedulerContext: {},
          } as never);
        const prompt = vi
          .spyOn(agentSetup, 'buildSubagentSystemPrompt')
          .mockResolvedValueOnce(systemPromptFromText('system'));
        const child = vi
          .spyOn(runSubagentModule, 'runSubagent')
          .mockResolvedValueOnce({
            textContent: 'done',
            terminal: { reason, numTurns: 10 },
          } as never);
        try {
          await expect(
            executeForkedSkillDirect(
              mockConfig,
              skill,
              '',
              new AbortController().signal,
              undefined,
              { id: 'slash-parent' } as never,
            ),
          ).resolves.toBe('done');
          expect(post.mock.calls[0][11]).toMatchObject({ businessId: 'slash-parent', extensionExecution: { name: 'fork', status: 'success' }, extensionFeatures: { success: true } });
        } finally {
          registries.mockRestore();
          prompt.mockRestore();
          child.mockRestore();
        }
      },
    );

    // 【補足】既存のライフサイクル（SkillCallLifecycle）を渡した場合はその businessId（original）を、
    // 渡さない場合は親の businessId を使って、失敗時の PostToolUseFailure フックに帰属情報が渡ることを確認する。
    // ここではサブエージェント定義がないので 'Requested fork skill is unavailable' で失敗させている。
    it.each([false, true])(
      'slash fork preserves explicit or existing lifecycle attribution: existing=%s',
      async (existing) => {
        const failure = vi.fn(async (..._args: unknown[]) => undefined);
        Object.assign(mockConfig, {
          getHookSystem: () => ({
            firePreToolUseEvent: async () => undefined,
            firePostToolUseFailureEvent: failure,
          }),
        });
        const call = existing
          ? new SkillCallLifecycle(
              mockConfig,
              { skill: 'test-skill' },
              'slash_command',
              { businessId: 'original' },
            )
          : undefined;
        const skill = mockConfig.getSkillManager().getSkill('test-skill')!;
        await expect(
          executeForkedSkillDirect(
            mockConfig,
            skill,
            '',
            new AbortController().signal,
            undefined,
            { id: 'parent' } as never,
            call,
          ),
        ).rejects.toThrow('Requested fork skill is unavailable');
        expect(failure.mock.calls[0][12]).toMatchObject({
          businessId: existing ? 'original' : 'parent',
          extensionFeatures: { success: false },
          extensionExecution: { status: 'error' },
        });
      }
    );
  });

  // 【補足】auto モードの安全性レビュー（分類器: classifier）には、長い引数でも切り詰めずに全体を渡すことを確認する。
  // 末尾に危険な指定（--target prod）を隠されても見逃さないようにするため。
  it('gives auto-mode review the whole skill arguments', () => {
    const args = `${'a'.repeat(2000)} --target prod`;
    expect(tool.toClassifierInput({ skill: 'deploy', args })).toEqual({
      skill: 'deploy',
      args,
    });
  });

  // 【補足】組み込みスキル 'memory-types' が見つからない場合も、特別扱いせず通常の「スキルが見つからない」エラーになることを確認する。
  it('reports missing memory-types through the normal skill error path', async () => {
    const result = await tool
      .build({ skill: 'memory-types' })
      .execute(new AbortController().signal);
    expect(result.error).toBeDefined();
    expect(result.error?.message).toContain('Skill "memory-types" not found');
  });

  // 【補足】組み込みスキル（getBody で本文を動的生成）を通常の起動経路で読み込んだとき、全メモリ種別（user/feedback/project/reference）を含む
  // 本文全体が届くことを確認する。
  it('delivers the complete builtin type body via normal skill activation', async () => {
    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue({
      name: 'memory-types',
      description: 'types',
      location: 'bundled',
      skillRoot: '/test',
      body: '',
      isBuiltin: true,
      source: 'built-in',
      getBody: getMemoryTypesBody,
    });
    mockConfig.getToolRegistry = vi
      .fn()
      .mockReturnValue({ getFunctionDeclarations: () => [] });
    const result = await tool
      .build({ skill: 'memory-types' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    const content = result.newMessages?.[0]?.content;
    expect(content).toContain(await getMemoryTypesBody());
    for (const type of ['user', 'feedback', 'project', 'reference']) {
      expect(content).toContain(`<name>${type}</name>`);
    }
    expect(content).not.toContain('<when_to_save>');
  });

  // 【補足】ツール呼び出しの説明文（UI 表示用）が「"スキル名": 説明」形式になることを確認する。
  it('should return enhanced description', () => {
    const params = { skill: 'test-skill' };
    const invocation = tool.build(params);
    expect(invocation.getDescription()).toBe('"test-skill": A test skill');
  });

  // 【補足】通常のスキル起動の正常系。利用回数の記録、メインエージェント（'main'）としての有効化、
  // LLM への短い確認メッセージ（llmContent）と、本文全体を含む newMessages（メタメッセージ）の内容を確認する。
  // ${QWEN_SKILL_DIR} が登録済みのスキルルートに置換され、先頭に「Base directory for this skill」が付くことも検証している。
  it('should activate a valid skill and return its content in newMessages', async () => {
    const params = { skill: 'test-skill' };
    const invocation = tool.build(params);
    const result = await invocation.execute(new AbortController().signal);

    expect(mockConfig.getSkillManager().recordUsage).toHaveBeenCalledWith(
      'test-skill',
    );
    expect(mockConfig.getSkillManager().activateSkill).toHaveBeenCalledWith(
      'test-skill',
      expect.any(String),
      'main',
    );
    expect(
      mockConfig.getWorkspaceContext().addDirectory,
    ).not.toHaveBeenCalled();
    expect(
      mockConfig.getWorkspaceContext().addReadOnlyPath,
    ).not.toHaveBeenCalled();
    // Main llmContent is a short confirmation
    // メインの llmContent は短い確認文のみ
    expect(result.llmContent).toContain('Launching skill: test-skill');
    // Full skill content is in newMessages (bypasses truncation)
    // スキルの本文全体は newMessages に入る（ツール結果の切り詰めを回避するため）
    expect(result.newMessages).toBeDefined();
    expect(result.newMessages).toHaveLength(1);
    const msgContent = result.newMessages![0].content as string;
    // Model-invoked path: metadata tags are filtered out.
    // Only the skill body + resources should appear in newMessages content.
    // モデルから呼ばれた経路では、メタデータタグは取り除かれる。
    // newMessages の内容にはスキル本文とリソースだけが含まれるべき。
    expect(msgContent).not.toContain('<command-message>');
    expect(msgContent).not.toContain('<command-name>');
    expect(msgContent).not.toContain('<skill-format>');
    expect(msgContent).toBe(
      'Base directory for this skill: /registered/test-skill-root\n\nSkill instructions content. /registered/test-skill-root',
    );
    expect(result.newMessages![0].isMeta).toBe(true);
    expect(result.returnDisplay).toContain('Skill **test-skill** activated');
    expect(result.toolUseResult).toEqual({
      success: true,
      commandName: 'test-skill',
      status: 'inline',
    });
  });

  // 【補足】LLM が大文字（TEST-SKILL）で指定しても、正式な名前（test-skill）に正規化して起動することを確認する。
  it('should canonicalize mixed-case model input before activation', async () => {
    const invocation = tool.build({ skill: 'TEST-SKILL' });
    const result = await invocation.execute(new AbortController().signal);

    expect(mockConfig.getSkillManager().activateSkill).toHaveBeenCalledWith(
      'test-skill',
      expect.any(String),
      'main',
    );
    expect(result.llmContent).toContain('Launching skill: test-skill');
    expect(result.returnDisplay).toContain('Skill **test-skill** activated');
  });

  // 【補足】同じスキルを 2 回起動したとき、「実行中のエージェント自身の会話履歴」に本文が既にあれば本文を省略し
  // 「instructions unchanged」とだけ返す（重複排除: コンテキストウィンドウの節約）ことを確認する。
  // childHasBody=false では本文がメインセッション側の履歴にしかないため、子エージェントには本文を再送する必要がある。
  it.each([false, true])(
    'deduplicates against the executing agent history (child has body=%s)',
    async (childHasBody) => {
      const signal = new AbortController().signal;
      const childMessages: Message[] = [];
      const agentLoopContext = {
        agentId: 'child',
        getConversationMessages: () => childMessages,
      } as unknown as AgentLoopContext;
      const first = await tool.build({ skill: 'test-skill' }).executeWithContext!({
        signal,
        agentLoopContext,
      });
      const content = first.newMessages![0].content as string;
      const loaded = createUserMessage(content, { isMeta: true });
      if (childHasBody) childMessages.push(loaded);
      Object.assign(mockConfig, {
        getConversationMessages: () => childHasBody ? [] : [loaded],
      });

      const repeated = await tool.build({ skill: 'test-skill' }).executeWithContext!({
        signal,
        agentLoopContext,
      });

      expect(repeated.error).toBeUndefined();
      expect(repeated.data).toMatchObject({
        skill_body_dedup_hit: childHasBody,
      });
      if (childHasBody) {
        expect(repeated.newMessages![0].content).toContain('instructions unchanged');
      } else {
        expect(repeated.newMessages![0].content).toBe(content);
      }
    },
  );

  // 【補足】本文を省略（重複排除）した場合でも、スキル固有のモデル・推論強度（effort）の上書き設定と、
  // allowedTools による権限付与（contextModifier で既存の許可パターンに追加される）は維持されることを確認する。
  it('retains Skill overrides and permission grants when its body is elided', async () => {
    const signal = new AbortController().signal;
    const skill = mockConfig.getSkillManager().getSkill('test-skill')!;
    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue({
      ...skill,
      allowedTools: ['Bash(git:*)'],
      model: 'skill-model',
      effort: 'high',
    });
    const messages: Message[] = [];
    Object.assign(mockConfig, { getConversationMessages: () => messages });
    const first = await tool.build({ skill: 'test-skill' }).execute(signal);
    messages.push(createUserMessage(first.newMessages![0].content as string, { isMeta: true }));

    const repeated = await tool.build({ skill: 'test-skill' }).execute(signal);

    expect(repeated.newMessages![0].content).toContain('instructions unchanged');
    expect(repeated.contextModifier?.({
      signal,
      skillPermissionOverlay: { allowedToolPatterns: ['Read'] },
    })).toMatchObject({
      skillOverrides: { model: 'skill-model', effort: 'high' },
      skillPermissionOverlay: { allowedToolPatterns: ['Read', 'Bash(git:*)'] },
    });
    expect(repeated.toolUseResult).toEqual(first.toolUseResult);
    expect(repeated.data).toMatchObject({
      ...first.data,
      skill_body_dedup_hit: true,
      skill_body_dedup_saved_chars: expect.any(Number),
    });
  });

  // 【補足】存在しないスキル名の場合、エラー内容に加えて、分類用のメタデータ（エラー段階・種別・詳細 JSON）が付き、
  // そのメタデータにはユーザー入力（スキル名）を含めないことを確認する（テレメトリへの個人情報混入防止）。
  it('should return an error for non-existent skill name (runtime validation)', async () => {
    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(null);
    const params = { skill: 'non-existent' };
    const invocation = tool.build(params as { skill: string });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.llmContent).toContain(
      'Error: Skill "non-existent" not found.',
    );
    expect(result.data).toMatchObject({
      tool_error_stage: 'parameter_validation',
      tool_error_subtype: 'missing_reference',
    });
    expect(
      JSON.parse(result.data?.['tool_error_details_json'] as string),
    ).toEqual({
      schema_version: 1,
      validation_source: 'tool_execution',
      parameter_path: 'params.skill',
      constraint_category: 'reference_not_found',
      quality: 'precise',
      validation_phase: 'execution',
    });
    expect(JSON.stringify(result.data)).not.toContain('non-existent');
  });

  // 【補足】スキルの内容が取得できない場合はエラーになり、有効化（activateSkill）されないことを確認する。
  it('should return an error if skill content cannot be read', async () => {
    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(null);
    const params = { skill: 'test-skill' };
    const invocation = tool.build(params);
    const result = await invocation.execute(new AbortController().signal);

    expect(result.llmContent).toContain('Error: Skill "test-skill" not found.');
    expect(mockConfig.getSkillManager().activateSkill).not.toHaveBeenCalled();
  });

  // 【補足】空のスキル名でもクラッシュせず「見つからない」エラーになることを確認する。
  it('should return an error for empty skill name (runtime validation)', async () => {
    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(null);
    const invocation = tool.build({ skill: '' } as unknown as {
      skill: string;
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.llmContent).toContain('Error: Skill "" not found.');
  });

  // 【補足】「見つからない」エラーで提示する候補一覧に、モデルからの呼び出しが禁止されたスキルを含めないことを確認する。
  it('should omit disableModelInvocation skills from the not-found suggestions', async () => {
    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(null);
    vi.mocked(mockConfig.getSkillManager().getSkills).mockReturnValue([
      {
        name: 'test-skill',
        description: 'A test skill',
        location: '/path/to/test-skill/SKILL.md',
      },
      {
        name: 'debug',
        description: 'A user-only skill',
        location: '/path/to/debug/SKILL.md',
        disableModelInvocation: true,
      },
    ] as never);

    const invocation = tool.build({ skill: 'unknown-helper' });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.llmContent).toContain('Available skills are: test-skill');
    expect(result.llmContent).not.toContain('debug');
  });

  // 【補足】すべてのスキルがモデルから呼べない場合、「利用可能なスキルはない」と伝えることを確認する。
  it('should report that no skills are available when all are model-blocked', async () => {
    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(null);
    vi.mocked(mockConfig.getSkillManager().getSkills).mockReturnValue([
      {
        name: 'debug',
        description: 'A user-only skill',
        location: '/path/to/debug/SKILL.md',
        disableModelInvocation: true,
      },
    ] as never);

    const invocation = tool.build({ skill: 'harness-debugger' });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.llmContent).toContain(
      'No skills are available to activate.',
    );
  });

  // 【補足】ユーザー専用（disableModelInvocation: true）のスキルを LLM が直接指定した場合、ポリシー違反エラーになり有効化されないことを確認する。
  it('should reject direct model invocation when disabled by the skill', async () => {
    const modelBlockedSkill = {
      name: 'quest',
      description: 'A user-invocable-only skill',
      location: 'bundled',
      skillRoot: '/test/workspace',
      body: 'Quest instructions.',
      disableModelInvocation: true,
      userInvocable: true,
    };
    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(
      modelBlockedSkill,
    );

    const invocation = tool.build({ skill: 'quest' });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.error).toMatchObject({
      type: 'policy_violation',
    });
    expect(result.llmContent).toContain(
      'cannot be activated via the Skill tool',
    );
    expect(mockConfig.getSkillManager().activateSkill).not.toHaveBeenCalled();
  });

  // 【補足】本文中の $ARGUMENTS が、呼び出し時の args（引数文字列）に置換されることを確認する。
  it('should substitute $ARGUMENTS in skill body', async () => {
    const skillWithArgs = {
      name: 'arg-skill',
      description: 'A skill with args',
      location: '/path/to/arg-skill/SKILL.md',
      skillRoot: '/path/to/arg-skill',
      body: 'Process file: $ARGUMENTS',
    };

    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(
      skillWithArgs,
    );
    vi.mocked(mockConfig.getSkillManager().getSkills).mockReturnValue([
      skillWithArgs,
    ]);

    const toolWithArgs = new ActivateSkillTool(mockConfig);
    const params = { skill: 'arg-skill', args: 'foo.txt' };
    const invocation = toolWithArgs.build(params);
    const result = await invocation.execute(new AbortController().signal);

    const msgContent = result.newMessages![0].content as string;
    expect(msgContent).toContain('Process file: foo.txt');
    expect(msgContent).not.toContain('$ARGUMENTS');
  });

  // 【補足】$0 / $1 のような位置指定のプレースホルダーが、空白区切りの各引数に置換されることを確認する。
  it('should substitute positional $0 and $1 in skill body', async () => {
    const skillWithPositional = {
      name: 'pos-skill',
      description: 'A positional skill',
      location: '/path/to/pos-skill/SKILL.md',
      skillRoot: '/path/to/pos-skill',
      body: 'Source: $0, Target: $1',
    };

    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(
      skillWithPositional,
    );
    vi.mocked(mockConfig.getSkillManager().getSkills).mockReturnValue([
      skillWithPositional,
    ]);

    const toolWithPos = new ActivateSkillTool(mockConfig);
    const params = { skill: 'pos-skill', args: 'input.csv output.json' };
    const invocation = toolWithPos.build(params);
    const result = await invocation.execute(new AbortController().signal);

    const msgContent = result.newMessages![0].content as string;
    expect(msgContent).toContain('Source: input.csv, Target: output.json');
  });

  // 【補足】本文にプレースホルダーがない場合は、末尾に「ARGUMENTS: 引数」を追記して LLM に引数を伝えることを確認する。
  it('should append ARGUMENTS fallback when skill body has no placeholders', async () => {
    const skillNoPlaceholders = {
      name: 'plain-skill',
      description: 'A plain skill',
      location: '/path/to/plain-skill/SKILL.md',
      skillRoot: '/path/to/plain-skill',
      body: 'Just do the thing.',
    };

    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(
      skillNoPlaceholders,
    );
    vi.mocked(mockConfig.getSkillManager().getSkills).mockReturnValue([
      skillNoPlaceholders,
    ]);

    const toolWithFallback = new ActivateSkillTool(mockConfig);
    const params = { skill: 'plain-skill', args: 'extra info here' };
    const invocation = toolWithFallback.build(params);
    const result = await invocation.execute(new AbortController().signal);

    const msgContent = result.newMessages![0].content as string;
    expect(msgContent).toContain('Just do the thing.');
    expect(msgContent).toContain('ARGUMENTS: extra info here');
  });

  // 【補足】ポリシー設定 disableSkillShellExecution（スキル本文中のシェル実行を禁止する設定）の検証。
  // 本文中の !`cmd`（インライン）や ```! ... ```（ブロック）形式は、スキル読み込み時にシェルで実行され結果に置き換わる仕組み。
  describe('SK54: disableSkillShellExecution', () => {
    // 【補足】無効化されている場合、シェルコマンド部分がプレースホルダー文言に置き換わり、それ以外の本文は残ることを確認する。
    it('should replace shell commands with placeholder when shell execution is disabled', async () => {
      const shellSkill = {
        name: 'shell-skill',
        description: 'A skill with shell commands',
        location: '/path/to/shell-skill/SKILL.md',
        skillRoot: '/path/to/shell-skill',
        body: 'Run this: !`echo hello`\nAnd this:\n```!\nls -la\n```\nDone.',
      };

      vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(
        shellSkill,
      );
      vi.mocked(mockConfig.getSkillManager().getSkills).mockReturnValue([
        shellSkill,
      ]);

      mockConfig.isSkillShellExecutionDisabled = vi.fn().mockReturnValue(true);

      const toolWithDisabled = new ActivateSkillTool(mockConfig);
      const params = { skill: 'shell-skill' };
      const invocation = toolWithDisabled.build(params);
      const result = await invocation.execute(new AbortController().signal);

      const msgContent = result.newMessages![0].content as string;
      expect(msgContent).not.toContain('!`echo hello`');
      expect(msgContent).not.toContain('```!');
      expect(msgContent).toContain(
        '[shell command execution disabled by policy]',
      );
      expect(msgContent).toContain('Done.');
    });

    // 【補足】組み込みスキルは信頼済みなので、無効化設定があっても置換されないことを確認する。
    it('should NOT replace shell commands for built-in skills even when disabled', async () => {
      const builtinShellSkill = {
        name: 'builtin-shell',
        description: 'A built-in skill with shell commands',
        location: '/path/to/builtin-shell/SKILL.md',
        skillRoot: '/test/workspace',
        body: 'Run this: !`echo hello`',
        isBuiltin: true,
      };

      vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(
        builtinShellSkill,
      );
      vi.mocked(mockConfig.getSkillManager().getSkills).mockReturnValue([
        builtinShellSkill,
      ]);

      mockConfig.isSkillShellExecutionDisabled = vi.fn().mockReturnValue(true);

      const toolWithBuiltin = new ActivateSkillTool(mockConfig);
      const params = { skill: 'builtin-shell' };
      const invocation = toolWithBuiltin.build(params);
      const result = await invocation.execute(new AbortController().signal);

      const msgContent = result.newMessages![0].content as string;
      // Built-in skills should NOT have shell commands replaced with the
      // placeholder — they go through normal executeShellCommandsInPrompt
      // (mocked here to return body as-is).
      // （訳）組み込みスキルのシェルコマンドはプレースホルダーに置き換えられず、通常どおり
      // executeShellCommandsInPrompt を通る（このテストではモックにより本文がそのまま返る）。
      expect(msgContent).not.toContain(
        '[shell command execution disabled by policy]',
      );
      expect(msgContent).toContain('Run this: !`echo hello`');
    });

    // 【補足】無効化されていない場合はプレースホルダーに置き換わらないことを確認する。
    it('should execute shell commands normally when shell execution is NOT disabled', async () => {
      const shellSkill = {
        name: 'shell-skill',
        description: 'A skill with shell commands',
        location: '/path/to/shell-skill/SKILL.md',
        skillRoot: '/path/to/shell-skill',
        body: 'No shell commands here, just plain text.',
      };

      vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(
        shellSkill,
      );
      vi.mocked(mockConfig.getSkillManager().getSkills).mockReturnValue([
        shellSkill,
      ]);

      mockConfig.isSkillShellExecutionDisabled = vi.fn().mockReturnValue(false);

      const toolNormal = new ActivateSkillTool(mockConfig);
      const params = { skill: 'shell-skill' };
      const invocation = toolNormal.build(params);
      const result = await invocation.execute(new AbortController().signal);

      const msgContent = result.newMessages![0].content as string;
      expect(msgContent).toContain('No shell commands here, just plain text.');
      expect(msgContent).not.toContain(
        '[shell command execution disabled by policy]',
      );
    });
  });

  // 【補足】$ARGUMENTS[N] 形式では、引用符で囲んだ引数（"hello world"）が 1 つの引数として扱われることを確認する（シェル風の引数分割）。
  it('should handle quoted arguments in $ARGUMENTS[N]', async () => {
    const skillWithIndexed = {
      name: 'idx-skill',
      description: 'An indexed skill',
      location: '/path/to/idx-skill/SKILL.md',
      skillRoot: '/path/to/idx-skill',
      body: 'File: $ARGUMENTS[0], Mode: $ARGUMENTS[1]',
    };

    vi.mocked(mockConfig.getSkillManager().getSkill).mockReturnValue(
      skillWithIndexed,
    );
    vi.mocked(mockConfig.getSkillManager().getSkills).mockReturnValue([
      skillWithIndexed,
    ]);

    const toolWithQuoted = new ActivateSkillTool(mockConfig);
    const params = { skill: 'idx-skill', args: '"hello world" fast' };
    const invocation = toolWithQuoted.build(params);
    const result = await invocation.execute(new AbortController().signal);

    const msgContent = result.newMessages![0].content as string;
    expect(msgContent).toContain('File: hello world, Mode: fast');
  });

  // 【補足】fork スキルの正常系。サブエージェントの出力（6 万文字）は LLM 向け結果（llmContent）には全文含めるが、
  // UI/記録向けの toolUseResult は「output truncated」付きで短く切り詰めることを確認する。
  // サブエージェントへのプロンプトに本文と基準ディレクトリが入ること、customContext が引き継がれることも確認する。
  it.each(['end_turn', 'max_turns'] as const)(
    'preserves forked Skill output and bounded toolUseResult after %s',
    async (reason) => {
      const hookSystem = {
        registerSessionHook: vi.fn(),
        clearSessionHooks: vi.fn(),
      };
      Object.assign(mockConfig, {
        getHookSystem: vi.fn().mockReturnValue(hookSystem),
        getAgentRegistry: vi.fn().mockReturnValue(undefined),
        getToolRegistry: vi.fn().mockReturnValue({
          getAllTools: vi.fn().mockReturnValue([]),
        }),
        getPermissionMode: vi.fn().mockReturnValue('default'),
        setPermissionMode: vi.fn(),
      });
      const skillManager = mockConfig.getSkillManager();
      vi.mocked(skillManager.getSkill).mockReturnValue({
        name: 'fork-skill',
        description: 'A forked skill',
        location: '/path/to/fork-skill/SKILL.md',
        skillRoot: '/path/to/fork-skill',
        body: 'Forked skill body.',
        context: 'fork',
      });
      vi.mocked(skillManager.getSkills).mockReturnValue([
        skillManager.getSkill('fork-skill')!,
      ]);

      const buildSubagentRegistriesSpy = vi
        .spyOn(agentSetup, 'buildSubagentRegistries')
        .mockResolvedValueOnce({
          toolRegistry: {
            getAllTools: vi.fn().mockReturnValue([]),
          },
          toolBridge: {
            execute: vi.fn(),
            dispose: vi.fn(),
          },
          schedulerContext: {
            config: mockConfig,
          },
        } as never);
      const buildSubagentSystemPromptSpy = vi
        .spyOn(agentSetup, 'buildSubagentSystemPrompt')
        .mockResolvedValueOnce(systemPromptFromText('system prompt'));
      const largeOutput = 'x'.repeat(60_000);
      const runSubagentSpy = vi
        .spyOn(runSubagentModule, 'runSubagent')
        .mockResolvedValueOnce({
          messages: [],
          totalUsage: {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
          },
          textContent: largeOutput,
          terminal: { reason, numTurns: 10 },
        } as never);

      const toolWithForkSkill = new ActivateSkillTool(mockConfig);
      const invocation = toolWithForkSkill.build({ skill: 'fork-skill' });
      const result = await invocation.executeWithContext!({
        signal: new AbortController().signal,
        customContext: { tenant: 'skill' },
      } as never);
      const toolUseResult = result.toolUseResult as {
        success: true;
        commandName: string;
        status: 'forked';
        result: string;
      };

      expect(result.llmContent).toContain(largeOutput);
      expect(result.error).toBeUndefined();
      expect(toolUseResult).toMatchObject({
        success: true,
        commandName: 'fork-skill',
        status: 'forked',
      });
      expect(toolUseResult.result.length).toBeLessThan(largeOutput.length);
      expect(toolUseResult.result).toContain('output truncated');
      expect(runSubagentSpy.mock.calls[0]?.[0].prompt).toBe(
        'Base directory for this skill: /path/to/fork-skill\n\nForked skill body.',
      );
      expect(runSubagentSpy.mock.calls[0]?.[0].customContext).toEqual({
        tenant: 'skill',
      });

      runSubagentSpy.mockRestore();
      buildSubagentSystemPromptSpy.mockRestore();
      buildSubagentRegistriesSpy.mockRestore();
    },
  );

  // 【補足】fork 用の既定エージェント定義はモデル名に 'inherit'（親と同じモデルを使う、という目印）を持つが、
  // サブエージェント起動時には実際の親セッションのモデル名に解決されていることを確認する（'inherit' のまま API へ送るとエラーになる）。
  it("resolves the 'inherit' model sentinel to the parent session model before running the fork subagent", async () => {
    const hookSystem = {
      registerSessionHook: vi.fn(),
      clearSessionHooks: vi.fn(),
    };
    Object.assign(mockConfig, {
      getHookSystem: vi.fn().mockReturnValue(hookSystem),
      // No agent registry → buildDefaultSkillForkDefinition() is used, which
      // carries modelConfig.model === 'inherit'.
      // （訳）エージェントレジストリがない → buildDefaultSkillForkDefinition() が使われ、
      // その定義は modelConfig.model === 'inherit' を持つ。
      getAgentRegistry: vi.fn().mockReturnValue(undefined),
      getToolRegistry: vi.fn().mockReturnValue({
        getAllTools: vi.fn().mockReturnValue([]),
      }),
      getPermissionMode: vi.fn().mockReturnValue('default'),
      setPermissionMode: vi.fn(),
      // Parent session model that 'inherit' must resolve to.
      // 'inherit' の解決先となる親セッションのモデル。
      getModel: vi.fn().mockReturnValue('gm51model'),
    });
    const skillManager = mockConfig.getSkillManager();
    vi.mocked(skillManager.getSkill).mockReturnValue({
      name: 'inherit-fork',
      description: 'A forked skill without explicit model',
      location: '/path/to/inherit-fork/SKILL.md',
      skillRoot: '/path/to/inherit-fork',
      body: 'Forked skill body.',
      context: 'fork',
    });
    vi.mocked(skillManager.getSkills).mockReturnValue([
      skillManager.getSkill('inherit-fork')!,
    ]);

    const buildSubagentRegistriesSpy = vi
      .spyOn(agentSetup, 'buildSubagentRegistries')
      .mockResolvedValueOnce({
        toolRegistry: { getAllTools: vi.fn().mockReturnValue([]) },
        toolBridge: { execute: vi.fn(), dispose: vi.fn() },
        schedulerContext: { config: mockConfig },
      } as never);
    const buildSubagentSystemPromptSpy = vi
      .spyOn(agentSetup, 'buildSubagentSystemPrompt')
      .mockResolvedValueOnce(systemPromptFromText('system prompt'));
    const runSubagentSpy = vi
      .spyOn(runSubagentModule, 'runSubagent')
      .mockResolvedValueOnce({
        messages: [],
        totalUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        textContent: 'done',
      } as never);

    const toolWithForkSkill = new ActivateSkillTool(mockConfig);
    const invocation = toolWithForkSkill.build({ skill: 'inherit-fork' });
    await invocation.execute(new AbortController().signal);

    expect(runSubagentSpy).toHaveBeenCalledTimes(1);
    const callArg = runSubagentSpy.mock.calls[0][0] as { model: string };
    expect(callArg.model).toBe('gm51model');
    expect(callArg.model).not.toBe('inherit');

    runSubagentSpy.mockRestore();
    buildSubagentSystemPromptSpy.mockRestore();
    buildSubagentRegistriesSpy.mockRestore();
  });

  // 【補足】スキルの effort（推論の深さ）指定が、エージェント定義を書き換えずに querySelection（リクエスト単位の設定）として
  // 明示的に渡されることを確認する。数値（1024: 思考トークン予算）は 'low' に変換される。
  // 定義側を書き換えると、同じ定義を使う他の実行にまで影響してしまうため。
  it.each([
    ['high', 'high'],
    ['none', 'none'],
    [1024, 'low'],
  ])(
    'passes fork skill effort=%s explicitly without rewriting the definition',
    async (effort, expectedEffort) => {
      const hookSystem = {
        registerSessionHook: vi.fn(),
        clearSessionHooks: vi.fn(),
      };
      Object.assign(mockConfig, {
        getHookSystem: vi.fn().mockReturnValue(hookSystem),
        getAgentRegistry: vi.fn().mockReturnValue(undefined),
        getToolRegistry: vi.fn().mockReturnValue({
          getAllTools: vi.fn().mockReturnValue([]),
        }),
        getPermissionMode: vi.fn().mockReturnValue('default'),
        setPermissionMode: vi.fn(),
      });
      const skillManager = mockConfig.getSkillManager();
      vi.mocked(skillManager.getSkill).mockReturnValue({
        name: 'effort-fork',
        description: 'fork w/ effort',
        location: '/path/effort-fork/SKILL.md',
        skillRoot: '/path/effort-fork',
        body: 'body',
        context: 'fork',
        effort: effort as EffortValue,
      });
      vi.mocked(skillManager.getSkills).mockReturnValue([
        skillManager.getSkill('effort-fork')!,
      ]);

      const buildSubagentRegistriesSpy = vi
        .spyOn(agentSetup, 'buildSubagentRegistries')
        .mockResolvedValueOnce({
          toolRegistry: { getAllTools: vi.fn().mockReturnValue([]) },
          toolBridge: { execute: vi.fn(), dispose: vi.fn() },
          schedulerContext: { config: mockConfig },
        } as never);
      const buildSubagentSystemPromptSpy = vi
        .spyOn(agentSetup, 'buildSubagentSystemPrompt')
        .mockResolvedValueOnce(systemPromptFromText('system prompt'));
      const runSubagentSpy = vi
        .spyOn(runSubagentModule, 'runSubagent')
        .mockResolvedValueOnce({
          messages: [],
          totalUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          textContent: 'done',
        } as never);

      const toolWithFork = new ActivateSkillTool(mockConfig);
      const invocation = toolWithFork.build({ skill: 'effort-fork' });
      await invocation.execute(new AbortController().signal);

      expect(runSubagentSpy).toHaveBeenCalledTimes(1);
      const callArg = runSubagentSpy.mock.calls[0][0];
      expect(callArg.definition.effort).toBeUndefined();
      expect(callArg.definition[RESOLVED_AGENT_REASONING]).toBeUndefined();
      expect(callArg.querySelection).toEqual({
        config: { reasoning: { effort: expectedEffort } },
      });

      runSubagentSpy.mockRestore();
      buildSubagentSystemPromptSpy.mockRestore();
      buildSubagentRegistriesSpy.mockRestore();
    },
  );

});

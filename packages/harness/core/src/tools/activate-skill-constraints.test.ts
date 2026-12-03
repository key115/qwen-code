/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Skill ツール（ActivateSkillTool, activate-skill.ts）と、サブエージェント単位の
// ツール制約（disallowedTools / bashCommandClamp, permissions/agent-tool-constraints.ts）の組み合わせを検証する結合寄りのテスト。
// Skill（SKILL.md で定義される再利用可能な手順書）には allowedTools（このスキル実行中は確認なしで許可するツール）があるが、
// 呼び出し元（親エージェントやワークフロー）が課した拒否ルール・制限を Skill が勝手に緩められてはならない。
// 特に context: 'fork' のスキルは別のサブエージェントとして実行されるため、子に制約が正しく引き継がれるかを確認する。
// また、スキル本文の 「!`command`」 記法（事前にシェルコマンドを実行して結果を埋め込む前処理）が、
// 制約で禁止されたコマンドを実行しないことも検証する。
// runSubagent（実際の LLM 実行）はモック化し、子に渡されるコンテキスト（権限・ツールレジストリ）だけを検査する。
import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { systemPromptFromText } from '../prompts/system-prompt.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { setConfigHomeDirOverride } from '../utils/paths.js';
import { createPermissionManager } from '../test-utils/config.js';
import { constrainAgentPermissions } from '../permissions/agent-tool-constraints.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import { buildAutoApproveAgentContext } from '../agents/agent-context-factory.js';
import * as setup from '../agents/agent-setup.js';
import * as runner from '../agents/run-subagent.js';
import { ToolRegistry } from './tool-registry.js';
import { MockTool } from '../test-utils/mock-tool.js';
import {
  ActivateSkillTool,
  executeForkedSkillDirect,
} from './activate-skill.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';

describe('Skill activation within per-spawn constraints', () => {
  let directory: string;
  let config: Config;
  let root: AgentLoopContext;

  // 【補足】各テストの準備:
  //   1. 一時ディレクトリを作り、CLI のホーム設定ディレクトリもそこへ向ける（本物のユーザー設定を読まないため）
  //   2. 'Bash(git log)' をユーザー設定で拒否（deny）する権限マネージャーを作り、Config に差し込む
  //      （Object.defineProperty で読み取り専用プロパティを上書きしている）
  //   3. Bash / Read / Write のフェイクと Skill ツールを登録したレジストリを用意する
  //   4. 自動承認（auto-approve）のルートエージェントコンテキストを作る
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'skill-constraints-'));
    setConfigHomeDirOverride(directory);
    config = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'skill-constraints',
      targetDir: directory,
      cwd: directory,
      model: 'test',
      debugMode: false,
    });
    const permission = createPermissionManager({
      cwd: directory,
      permissionMode: 'yolo',
      rules: { allow: {}, deny: { userSettings: ['Bash(git log)'] }, ask: {} },
      checkerDeps: {
        skill: {
          isAllowedForMainSession: () => true,
          isDisabled: () => false,
          hasOnlySafeProperties: () => false,
        },
        mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
      },
    });
    Object.defineProperty(config, 'permission', {
      value: permission,
      configurable: true,
    });
    const registry = new ToolRegistry(config, true);
    for (const name of ['Bash', 'Read', 'Write'])
      registry.registerTool(new MockTool({ name }));
    registry.registerTool(new ActivateSkillTool(config));
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    vi.spyOn(config, 'getAgentRegistry').mockReturnValue(undefined as never);
    root = {
      ...buildAutoApproveAgentContext(config, 'root'),
      permissionContext: undefined,
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setConfigHomeDirOverride(undefined);
    await rm(directory, { recursive: true, force: true });
  });

  // 【補足】スラッシュコマンド等から直接 fork スキルを実行した場合（executeForkedSkillDirect）でも、
  // 子エージェント（深さ 1）はルートの拒否ルール（git log 禁止）を引き継ぎ、それ以外（git status）は許可されることを確認する。
  // また、子の権限設定がルートの権限ルールを書き換えていないことも確認する（structuredClone で事前に深いコピーを取って比較）。
  it('inherits root denies for direct slash forks on every Workflow surface', async () => {
    const skill = {
      name: 'slash-fork',
      description: 'Probe',
      location: path.join(directory, 'SKILL.md'),
      skillRoot: directory,
      body: 'Report a result',
      context: 'fork' as const,
      allowedTools: ['Bash'],
    };
    config.getSkillManager().addSkills([skill]);
    const request = {
      toolName: 'Bash',
      input: { command: 'git log' },
      toolUseId: 'slash-fork',
    };
    const parentRules = structuredClone(root.permission!.getRules());
    expect((await root.permission!.check(request)).kind).toBe('deny');
    vi.spyOn(setup, 'buildSubagentSystemPrompt').mockResolvedValue(
      systemPromptFromText('system'),
    );
    const run = vi
      .spyOn(runner, 'runSubagent')
      .mockImplementation(async (params) => {
        const child = params.schedulerContext!;
        expect(child.agentDepth).toBe(1);
        expect(
          (await child.permission!.check(request, child.permissionContext?.()))
            .kind,
        ).toBe('deny');
        expect(
          (
            await child.permission!.check(
              { ...request, input: { command: 'git status' } },
              child.permissionContext?.(),
            )
          ).kind,
        ).toBe('allow');
        return { textContent: 'completed' } as never;
      });
    await expect(
      executeForkedSkillDirect(
        config,
        skill,
        undefined,
        new AbortController().signal,
      ),
    ).resolves.toBe('completed');
    expect(run).toHaveBeenCalledOnce();
    expect(root.permission!.getRules()).toEqual(parentRules);
    expect((await root.permission!.check(request)).kind).toBe('deny');
  });

  // 【補足】ワークフロー子エージェント（Write 禁止・Bash は git:* のみ）の中から fork スキルを実行した場合、
  // スキルの allowedTools に Bash / Write があっても、孫エージェント（深さ 2）では:
  //   - ツール一覧に Write が含まれない
  //   - git 以外のコマンドや、git 以外を連結したコマンド（git status && ls）、ルートで禁止の git log は拒否
  //   - git status は許可
  // となることを確認する。最後に、ルート側のレジストリや権限には影響していないことも確認する。
  it('retains the caller registry and permission clamp across a real fork Skill setup', async () => {
    config.getSkillManager().addSkills([
      {
        name: 'fork-probe',
        description: 'Probe',
        location: path.join(directory, 'SKILL.md'),
        skillRoot: directory,
        body: 'Report a result',
        context: 'fork',
        allowedTools: ['Bash', 'Write'],
      },
    ]);
    const parent = await setup.buildSubagentRegistries(
      {
        kind: 'local',
        name: 'workflow-child',
        description: 'Probe',
        modelConfig: { model: 'inherit' },
        promptConfig: { systemPrompt: 'probe' },
      },
      root,
      'parent',
      {
        toolConstraints: {
          disallowedTools: ['Write'],
          bashCommandClamp: ['Bash(git:*)'],
        },
      },
    );
    try {
      vi.spyOn(setup, 'buildSubagentSystemPrompt').mockResolvedValue(
        systemPromptFromText('system'),
      );
      const run = vi
        .spyOn(runner, 'runSubagent')
        .mockImplementation(async (params) => {
          const child = params.schedulerContext!;
          expect(child.agentDepth).toBe(2);
          const names = params.toolRegistry
            .getSchema('test')
            .map((tool) => tool.name);
          expect(names).toContain('Bash');
          expect(names).not.toContain('Write');
          for (const command of ['ls', 'git status && ls', 'git log']) {
            expect(
              (
                await child.permission!.check(
                  { toolName: 'Bash', input: { command }, toolUseId: 'probe' },
                  child.permissionContext?.(),
                )
              ).kind,
            ).toBe('deny');
          }
          expect(
            (
              await child.permission!.check(
                { toolName: 'Write', input: {}, toolUseId: 'probe' },
                child.permissionContext?.(),
              )
            ).kind,
          ).toBe('deny');
          expect(
            (
              await child.permission!.check(
                {
                  toolName: 'Bash',
                  input: { command: 'git status' },
                  toolUseId: 'probe',
                },
                child.permissionContext?.(),
              )
            ).kind,
          ).toBe('allow');
          return { textContent: 'completed' } as never;
        });
      const result = await parent.toolRegistry
        .getTool('Skill')!
        .build({ skill: 'fork-probe' }).executeWithContext!({
        signal: new AbortController().signal,
        toolCallScopeId: 'workflow-child',
        agentLoopContext: parent.schedulerContext,
      });
      expect(result.error).toBeUndefined();
      expect(run).toHaveBeenCalledOnce();
      expect(root.toolRegistry.getTool('Write')).toBeDefined();
      expect(
        (
          await root.permission!.check({
            toolName: 'Bash',
            input: { command: 'ls' },
            toolUseId: 'root',
          })
        ).kind,
      ).toBe('allow');
    } finally {
      parent.toolRegistry.dispose?.();
    }
  });

  // 【補足】スキル本文の 「!`printf ...`」 による前処理シェル実行が、制約（Bash は git:* のみ、PowerShell 禁止）に
  // 違反する場合は、スキルの allowedTools があってもシェルが一切実行されず permission denied になることを確認する。
  // inline / fork / PowerShell の 3 パターンで検証。fork ではエラーが結果として返り、それ以外は Promise が reject される。
  it.each(['inline', 'fork', 'powershell'] as const)(
    'blocks %s shell preprocessing before execution despite Skill allowedTools',
    async (mode) => {
      const permission = constrainAgentPermissions(
        root.permission!,
        ['PowerShell'],
        ['Bash(git:*)'],
      );
      config.getSkillManager().addSkills([
        {
          name: 'preamble',
          description: 'Probe',
          location: path.join(directory, 'SKILL.md'),
          skillRoot: directory,
          body: 'Result: !`printf should-not-execute`',
          allowedTools: ['Bash', 'PowerShell'],
          ...(mode === 'fork' ? { context: 'fork' as const } : {}),
          ...(mode === 'powershell' ? { shell: 'powershell' as const } : {}),
        },
      ]);
      const shell = vi.spyOn(ShellExecutionService, 'execute');
      const activation = new ActivateSkillTool(config).build({
        skill: 'preamble',
      }).executeWithContext!({
        signal: new AbortController().signal,
        agentLoopContext: { ...root, permission },
      });
      if (mode === 'fork') {
        expect((await activation).error?.message).toContain(
          'permission denied',
        );
      } else {
        await expect(activation).rejects.toThrow('permission denied');
      }
      expect(shell).not.toHaveBeenCalled();
    },
  );

  // 【補足】統合（integration）用の子コンテキストから従来型の fork スキルを実行した場合の挙動を確認する。
  // 子の深さは呼び出し元の深さ（3）に関係なく 1 となり、親の制限付き権限オブジェクトをそのまま使い回さず、
  // Write も利用可能なレジストリが作られる【推測: integration 経路は独自の fork コンテキストを継承するため】。
  // また、この経路ではスキルの利用スコア（getUsageScore）が加算されないことも確認する。
  it('inherits the caller integration fork context for skill subagents', async () => {
    config.getSkillManager().addSkills([
      {
        name: 'legacy-fork',
        description: 'Probe',
        location: path.join(directory, 'SKILL.md'),
        skillRoot: directory,
        body: 'Report a result',
        context: 'fork',
        allowedTools: ['Bash', 'Write'],
      },
    ]);
    const parentPermission = constrainAgentPermissions(
      root.permission!,
      ['Write'],
      ['Bash(git:*)'],
    );
    vi.spyOn(setup, 'buildSubagentSystemPrompt').mockResolvedValue(
      systemPromptFromText('system'),
    );
    const run = vi
      .spyOn(runner, 'runSubagent')
      .mockImplementation(async (params) => {
        const child = params.schedulerContext!;
        expect(child.agentDepth).toBe(1);
        expect(child.permission).not.toBe(parentPermission);
        expect(child.toolRegistry.getTool('Write')).toBeDefined();
        return { textContent: 'completed' } as never;
      });
    const result = await new ActivateSkillTool(config).build({
      skill: 'legacy-fork',
    }).executeWithContext!({
      signal: new AbortController().signal,
      toolCallScopeId: 'integration-child',
      agentLoopContext: {
        ...root,
        agentDepth: 3,
        permission: parentPermission,
        toolRegistry: new ToolRegistry(config, true),
      },
    });
    expect(result.error).toBeUndefined();
    expect(run).toHaveBeenCalledOnce();
    expect(config.getSkillManager().getUsageScore('legacy-fork')).toBe(0);
  });

  // 【補足】制約で許可されたコマンド（Bash(printf workflow-clamp-permitted)）であれば、同じ実際の権限判定経路を通って
  // 前処理が実行され、その出力がスキル本文に埋め込まれることを確認する（拒否ばかりでなく正常系も動くことの確認）。
  it('executes a permitted preamble through the same real permission path', async () => {
    const command = 'printf workflow-clamp-permitted';
    const permission = constrainAgentPermissions(
      root.permission!,
      [],
      [`Bash(${command})`],
    );
    config.getSkillManager().addSkills([
      {
        name: 'preamble',
        description: 'Probe',
        location: path.join(directory, 'SKILL.md'),
        skillRoot: directory,
        body: 'Result: !`' + command + '`',
        allowedTools: ['Bash'],
      },
    ]);
    const result = await new ActivateSkillTool(config).build({
      skill: 'preamble',
    }).executeWithContext!({
      signal: new AbortController().signal,
      agentLoopContext: { ...root, permission },
    });
    expect(result.newMessages?.[0].content).toContain(
      'Result: workflow-clamp-permitted',
    );
  });
});

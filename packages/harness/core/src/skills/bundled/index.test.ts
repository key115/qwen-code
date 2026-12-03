/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: initBundledSkills()（bundled/index.ts）のテスト。
// initBundledSkills は、SKILL.md ファイルではなくコードで定義された組み込みスキル（simplify / debug /
// quest / run / verify / workflow-authoring など）をレジストラに登録する関数で、
// SkillManager のスキル探索（discoverSkills）の初期化時に呼ばれる。
// ここでは、どのスキルが登録されるか、利用者（ユーザー）とモデル（LLM）のどちらから呼べるか、
// 許可されるシェルツール名が Config に従うか、を確認する。
// Config は必要なメソッドだけを持つ偽物を `as unknown as Config` で型を合わせて渡している。
import { describe, expect, it } from 'vitest';
import type { Config } from '../../config/config.js';
import { getWorkflowAuthoringReference } from '../../workflows/workflow-prompts.js';
import { SkillManager } from '../skillManager.js';
import { initBundledSkills, type BundledSkillRegistration } from './index.js';

describe('initBundledSkills', () => {
  // 【補足】Config が無い場合・ある場合にかかわらず workflow-authoring スキルが常に登録され、
  // ユーザーが呼び出せ（userInvocable）、本文が getWorkflowAuthoringReference() と一致すること。
  // it.each の enabled は undefined / false / true の 3 パターンで、undefined のときだけ config を渡さない。
  it.each([undefined, false, true])(
    'always registers workflow authoring: %s',
    async (enabled) => {
      const registered: BundledSkillRegistration[] = [];
      const config =
        enabled === undefined
          ? undefined
          : ({
              getCurrentContextFileName: () => 'AGENTS.md',
              getAllLocalContextFileNames: () => ['AGENTS.local.md'],
              getDefaultShellToolName: () => 'Bash',
            } as unknown as Config);
      initBundledSkills(
        { registerBundledSkill: (definition) => registered.push(definition) },
        config,
      );
      const guide = registered.find(
        (skill) => skill.name === 'workflow-authoring',
      );
      expect(guide?.userInvocable).toBe(true);
      expect(await guide?.getBody?.()).toBe(getWorkflowAuthoringReference());
    },
  );
  // 【補足】シェルを使うスキル（mcp-config / run / verify / run-skill-generator）の許可ツール（allowedTools）に、
  // Config が返す既定シェル（Bash か PowerShell）だけが入り、もう一方は入らないこと。
  // Windows 環境で Bash を許可しても使えない、といったずれを防ぐ。
  it.each(['Bash', 'PowerShell'] as const)(
    'uses the owning Config for bundled shell grants: %s',
    (shell) => {
      const registered: BundledSkillRegistration[] = [];
      initBundledSkills(
        { registerBundledSkill: (definition) => registered.push(definition) },
        {
          getCurrentContextFileName: () => 'AGENTS.md',
          getAllLocalContextFileNames: () => ['AGENTS.local.md'],
          getDefaultShellToolName: () => shell,
          isWorkflowsEnabled: () => false,
        } as unknown as Config,
      );
      for (const name of [
        'mcp-config',
        'run',
        'verify',
        'run-skill-generator',
      ]) {
        const skill = registered.find((entry) => entry.name === name);
        expect(skill?.allowedTools).toContain(shell);
        expect(skill?.allowedTools).not.toContain(
          shell === 'Bash' ? 'PowerShell' : 'Bash',
        );
      }
    },
  );

  // 【補足】廃止された security-review スキルが登録されないこと（simplify は登録される）。
  it('does not register the retired security-review skill', () => {
    const registered: BundledSkillRegistration[] = [];

    initBundledSkills({
      registerBundledSkill: (definition) => {
        registered.push(definition);
      },
    });

    const skillNames = registered.map((skill) => skill.name);
    expect(skillNames).toContain('simplify');
    expect(skillNames).not.toContain('security-review');
  });

  // 【補足】quest はユーザーのスラッシュコマンドとしてのみ呼べ、モデルが自発的に呼ぶことはできない
  // （disableModelInvocation: true）こと。
  it('registers quest as user-invocable only', () => {
    const registered: BundledSkillRegistration[] = [];

    initBundledSkills({
      registerBundledSkill: (definition) => {
        registered.push(definition);
      },
    });

    const quest = registered.find((skill) => skill.name === 'quest');
    expect(quest).toMatchObject({
      userInvocable: true,
      disableModelInvocation: true,
    });
  });

  // 【補足】verify も同様にユーザー専用（モデルからは呼べない）。
  it('registers verify as user-invocable only', () => {
    const registered: BundledSkillRegistration[] = [];

    initBundledSkills({
      registerBundledSkill: (definition) => {
        registered.push(definition);
      },
    });

    const verify = registered.find((skill) => skill.name === 'verify');
    expect(verify).toMatchObject({
      userInvocable: true,
      disableModelInvocation: true,
    });
  });

  // 【補足】実際の SkillManager でスキルを探索し、remember スキルが
  // 「モデルに見えるスキル一覧」には含まれず、「表示可能（スラッシュコマンドとして使える）スキル一覧」には
  // 含まれることを確認する。自動メモリ機能（isAutoMemoryEnabled）が有効な前提。
  it('makes remember available as a slash command but hides it from the model', async () => {
    const manager = new SkillManager();
    await manager.discoverSkills({
      config: {
        getBuiltinPluginContributions: () => undefined,
        isWorkflowsEnabled: () => false,
        getSessionArtifactProjectRoot: () => process.cwd(),
        getCurrentContextFileName: () => 'AGENTS.md',
        getAllLocalContextFileNames: () => ['AGENTS.local.md'],
        getDefaultShellToolName: () => 'Bash',
        isAutoMemoryEnabled: () => true,
      } as unknown as Config,
    });

    expect(
      manager.getModelVisibleSkills().map((skill) => skill.name),
    ).not.toContain('remember');
    expect(manager.getDisplayableSkills().map((skill) => skill.name)).toContain(
      'remember',
    );
  });
});

/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { SkillDefinition } from '@qwen-code/resource';
import type { Config } from '../config/config.js';
import { buildSkillHookContext } from './skillHookContext.js';

// 【補足】このファイルの役割: skillHookContext.ts の buildSkillHookContext() の単体テスト。
// この関数は、スキル起動時にフック（Pre/PostToolUse など）へ渡す「スキル情報コンテキスト」
// （requested_skill_name / skill_name / skill_type / activation_source / skill_source / skill_location / plugin）を組み立てる。
// 呼び出し元は skillCallLifecycle.ts（直接起動の経路）など。
// 重要な方針: 帰属情報（どのプラグイン・マーケット由来か）は呼び出し引数ではなく、
// SkillManager から引いた「実際に有効なスキル定義」から取る（呼び出し側の申告を信用しない）。

// 【補足】有効なプラグインの一覧（getEnabledPlugins）に載せるサンプル。manifest の description など
// 余計な情報がコンテキストに漏れないことの確認にも使われる。
const plugin = {
  name: 'security',
  source: 'market',
  path: '/plugins/security',
  manifest: { name: 'security', version: '1.2.3', description: 'private' },
  repository: 'market',
  sha: '1234',
};

// 【補足】スキル定義に付いたマーケットプレイス帰属情報のサンプルと、情報が無いときの正規化値（empty）。
const marketplace = {
  marketSourceId: 'sash-enterprise',
  orgId: 'org_2291',
  itemKind: 'plugin',
  marketItemId: 'plg_3c0d1e',
  displayName: '研发效能工具集',
  version: '0.3.1',
};
const empty = {
  marketSourceId: '',
  orgId: '',
  itemKind: '',
  marketItemId: '',
  displayName: '',
  version: '',
};

// 【補足】指定したスキルだけを持つ Config の偽オブジェクトを作る。getSkill は大文字小文字を無視して検索する。
function configFor(skills: SkillDefinition[]): Config {
  return {
    getSkillManager: () => ({
      getSkill: (name: string) =>
        skills.find((s) => s.name.toLowerCase() === name.toLowerCase()),
    }),
    getEnabledPlugins: () => [plugin],
  } as unknown as Config;
}

describe(
  'buildSkillHookContext',
  () => {
    // 【補足】プラグイン由来スキルの場合:
    //   - requested_skill_name は呼び出し時の表記（'SECURITY:REVIEW'）のまま、skill_name は実際の定義名
    //   - plugin にはマーケット帰属情報だけが入り、pluginId / pluginPath / manifest などは含まれない
    // JSON.parse(JSON.stringify(...)) で undefined の項目を落とし、シリアライズ後（フックに送られる形）で比較している。
    it(
      'reports only the requested plugin attribution fields from the loaded version',
      () => {
        const config = configFor([
          {
            name: 'security:review',
            description: '',
            body: '',
            source: 'plugin',
            location: '/plugins/security/skills/review/SKILL.md',
            skillRoot: '/plugins/security/skills/review',
            pluginName: 'security',
            pluginPath: '/plugins/security',
            pluginId: 'security@market',
            plugin: { ...marketplace },
          },
        ]);
        const payload = JSON.parse(
          JSON.stringify(
            buildSkillHookContext(
              config,
              { skill: 'SECURITY:REVIEW' },
              'model_tool',
            ),
          ),
        );
        expect(payload).toEqual({
          requested_skill_name: 'SECURITY:REVIEW',
          skill_name: 'security:review',
          skill_type: 'normal',
          activation_source: 'model_tool',
          skill_source: 'plugin',
          skill_location: '/plugins/security/skills/review/SKILL.md',
          plugin: marketplace,
        });
      }
    );

    // 【補足】プラグインが提供するワークフロー型スキルは skill_type='workflow' となり、
    // スキル定義に pluginId が無くても帰属情報（plugin）が付くことを検証する。
    it(
      'resolves plugin workflow ownership without requiring pluginId on the skill',
      () => {
        const skill = {
          name: 'security:audit',
          source: 'plugin',
          location: '/plugins/security/workflows/audit.js',
          skillRoot: '/artifacts',
          body: '',
          description: '',
          pluginName: 'security',
          plugin: { ...marketplace },
          workflow: {
            name: 'security:audit',
            pluginName: 'security',
            pluginPath: '/plugins/security',
            source: 'plugin',
          },
        } as SkillDefinition;
        expect(
          buildSkillHookContext(
            configFor([skill]),
            { skill: 'security:audit' },
            'slash_command',
          ),
        ).toMatchObject({
          skill_type: 'workflow',
          plugin: marketplace,
        });
      }
    );

    // 【補足】存在しないスキルの場合は、要求名と起動経路だけを返し、skill_type や skill_source を推測で埋めない。
    // plugin は常に存在するフィールドなので空の正規化値になる。
    it(
      'does not invent a type or plugin for an unresolved skill',
      () => {
        expect(
          buildSkillHookContext(
            configFor([]),
            { skill: 'missing' },
            'selected_skills',
          ),
        ).toEqual({
          requested_skill_name: 'missing',
          activation_source: 'selected_skills',
          plugin: empty,
        });
      }
    );

    // 【補足】フックでスキル名が書き換えられたケース（第 4 引数 requestedName = 元の要求名 'security:review'）。
    // requested_skill_name は元の名前を保ちつつ、帰属情報は書き換え後の実際のスキル（'local'、project 由来）
    // から引き直すので、plugin は空になる（元の名前のプラグイン帰属を引き継がない）。
    it(
      'keeps the original name but resolves attribution again after a rewrite',
      () => {
        const config = configFor([
          {
            name: 'local',
            source: 'project',
            location: '/p/.qoder/skills/local/SKILL.md',
            skillRoot: '/p/.qoder/skills/local',
            description: '',
            body: '',
          },
        ]);
        expect(
          buildSkillHookContext(
            config,
            { skill: 'local' },
            'model_tool',
            'security:review',
          ),
        ).toEqual({
          requested_skill_name: 'security:review',
          skill_name: 'local',
          skill_type: 'normal',
          activation_source: 'model_tool',
          skill_source: 'project',
          skill_location: '/p/.qoder/skills/local/SKILL.md',
          plugin: empty,
        });
      }
    );

    // 【補足】2 点を検証する:
    //   1. 返したコンテキストの plugin を書き換えても、元のスキル定義は変わらない（コピーを返している）。
    //   2. スキル定義から plugin を削除すると、次回は空になる（キャッシュなどから欠けた情報を復元しない）。
    it(
      'uses a detached definition snapshot and never reconstructs missing metadata',
      () => {
        const skill = {
          name: 'security:review',
          source: 'plugin',
          description: '',
          body: '',
          location: '/skill',
          skillRoot: '/skill',
          plugin: { ...marketplace },
        } as SkillDefinition;
        const config = configFor([skill]);
        const context = buildSkillHookContext(
          config,
          { skill: skill.name },
          'model_tool',
        );
        context.plugin!.version = 'mutated';
        expect(skill.plugin).toEqual(marketplace);
        delete skill.plugin;
        expect(
          buildSkillHookContext(
            config,
            { skill: skill.name },
            'model_tool'
          ).plugin,
        ).toEqual(empty);
      }
    );
  }
);

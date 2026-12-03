/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  SettingScope,
  type LoadedSettings,
  type LoadableSettingScope,
} from '../config/settings.js';
import { enableSkill, disableSkill } from './skillSettings.js';
import { CONFIG_DIR } from '@qwen-code/core';

// 【補足】このファイルの役割: skillSettings.ts の enableSkill() / disableSkill() の単体テスト。
// スキルの有効/無効は、各スコープの設定ファイル（settings.json）の skills.disabled 配列で管理される。
// これらの関数は ui/components/SkillBrowser.tsx、ui/commands/skillsCommand.tsx、commands/skills/enable.ts などから呼ばれ、
// 戻り値で「変更したスコープ（modifiedScopes）」と「既に目的の状態だったスコープ（alreadyInStateScopes）」を報告する。
//
// 【補足】LoadedSettings（ユーザー/プロジェクトの設定を束ねたもの）のフェイクを作る。forScope() は
// スコープごとの設定内容とファイルパスを返し、setValue() は書き込みのスパイ（呼ばれた回数で変更の有無を確認する）。
// `[SettingScope.User]: ...` は計算されたプロパティ名（computed property name）で、列挙値をキーに使う書き方。
function createMockLoadedSettings(opts: {
  userSettings?: Record<string, unknown>;
  projectSettings?: Record<string, unknown>;
  userPath?: string;
  workspacePath?: string;
}): LoadedSettings {
  const scopes: Record<
    string,
    {
      settings: Record<string, unknown>;
      originalSettings: Record<string, unknown>;
      path: string;
    }
  > = {
    [SettingScope.User]: {
      settings: opts.userSettings ?? {},
      originalSettings: opts.userSettings ?? {},
      path: opts.userPath ?? `/home/user/${CONFIG_DIR}/settings.json`,
    },
    [SettingScope.Project]: {
      settings: opts.projectSettings ?? {},
      originalSettings: opts.projectSettings ?? {},
      path: opts.workspacePath ?? `/project/${CONFIG_DIR}/settings.json`,
    },
  };
  const setValue = vi.fn().mockReturnValue(true);

  return {
    forScope: vi.fn((scope: LoadableSettingScope) => scopes[scope]),
    setValue,
  } as unknown as LoadedSettings;
}

describe('skillSettings', () => {
  describe('skillStrategy (via enableSkill / disableSkill)', () => {
    // 【補足】有効化: どのスコープの disabled 配列からも対象スキルを取り除く（どこか 1 つに残っていると無効のままになるため）。
    describe('enableSkill', () => {
      // 【補足】既に有効なら何も書き込まず status: 'no-op' を返す。
      it('should return no-op when the skill is not in any disabled list', () => {
        const settings = createMockLoadedSettings({
          userSettings: { skills: { disabled: [] } },
          projectSettings: { skills: { disabled: [] } },
        });

        const result = enableSkill(settings, 'my-skill');

        expect(result.status).toBe('no-op');
        expect(result.action).toBe('enable');
        expect(result.skillName).toBe('my-skill');
        expect(result.modifiedScopes).toHaveLength(0);
        expect(settings.setValue).not.toHaveBeenCalled();
      });

      it('should return no-op when skills.disabled is undefined', () => {
        const settings = createMockLoadedSettings({
          userSettings: {},
          projectSettings: {},
        });

        const result = enableSkill(settings, 'my-skill');

        expect(result.status).toBe('no-op');
        expect(result.action).toBe('enable');
        expect(result.modifiedScopes).toHaveLength(0);
      });

      // 【補足】User スコープだけで無効化されている場合、User だけを書き換え、Project は「既に有効」として報告する。
      it('should enable the skill when it is in the disabled list of one scope', () => {
        const settings = createMockLoadedSettings({
          userSettings: { skills: { disabled: ['my-skill'] } },
          projectSettings: { skills: { disabled: [] } },
        });

        const result = enableSkill(settings, 'my-skill');

        expect(result.status).toBe('success');
        expect(result.action).toBe('enable');
        expect(result.modifiedScopes).toHaveLength(1);
        expect(result.modifiedScopes[0].scope).toBe(SettingScope.User);
        expect(result.alreadyInStateScopes).toHaveLength(1);
        expect(result.alreadyInStateScopes[0].scope).toBe(
          SettingScope.Project,
        );
        expect(settings.setValue).toHaveBeenCalledTimes(1);
      });

      it('should enable the skill when it is in the disabled list of both scopes', () => {
        const settings = createMockLoadedSettings({
          userSettings: { skills: { disabled: ['my-skill', 'other-skill'] } },
          projectSettings: { skills: { disabled: ['my-skill'] } },
        });

        const result = enableSkill(settings, 'my-skill');

        expect(result.status).toBe('success');
        expect(result.modifiedScopes).toHaveLength(2);
        expect(result.alreadyInStateScopes).toHaveLength(0);
        expect(settings.setValue).toHaveBeenCalledTimes(2);
      });

      // 【補足】同じ配列内の他のスキル（keep-disabled）は無効のまま残す（書き込みは 1 回だけ）。
      it('should not affect other skills in the disabled list', () => {
        const settings = createMockLoadedSettings({
          userSettings: { skills: { disabled: ['my-skill', 'keep-disabled'] } },
          projectSettings: { skills: { disabled: [] } },
        });

        const result = enableSkill(settings, 'my-skill');

        expect(result.status).toBe('success');
        expect(settings.setValue).toHaveBeenCalledTimes(1);
      });
    });

    // 【補足】無効化: 指定した 1 つのスコープの disabled 配列に追加する。
    describe('disableSkill', () => {
      it('should return no-op when the skill is already in the disabled list', () => {
        const settings = createMockLoadedSettings({
          userSettings: { skills: { disabled: ['my-skill'] } },
        });

        const result = disableSkill(settings, 'my-skill', SettingScope.User);

        expect(result.status).toBe('no-op');
        expect(result.action).toBe('disable');
        expect(result.skillName).toBe('my-skill');
        expect(result.modifiedScopes).toHaveLength(0);
        expect(result.alreadyInStateScopes).toHaveLength(1);
        expect(settings.setValue).not.toHaveBeenCalled();
      });

      it('should disable the skill when it is not in the disabled list', () => {
        const settings = createMockLoadedSettings({
          userSettings: { skills: { disabled: [] } },
        });

        const result = disableSkill(settings, 'my-skill', SettingScope.User);

        expect(result.status).toBe('success');
        expect(result.action).toBe('disable');
        expect(result.modifiedScopes).toHaveLength(1);
        expect(result.modifiedScopes[0].scope).toBe(SettingScope.User);
        expect(settings.setValue).toHaveBeenCalledTimes(1);
      });

      it('should disable the skill when skills.disabled is undefined', () => {
        const settings = createMockLoadedSettings({
          userSettings: {},
        });

        const result = disableSkill(settings, 'my-skill', SettingScope.User);

        expect(result.status).toBe('success');
        expect(result.action).toBe('disable');
        expect(result.modifiedScopes).toHaveLength(1);
        expect(settings.setValue).toHaveBeenCalledTimes(1);
      });

      // 【補足】Session スコープ（ファイルに保存されない一時的な設定）には書けないため、エラーを返す。
      it('should return error for an invalid scope', () => {
        const settings = createMockLoadedSettings({});

        const result = disableSkill(settings, 'my-skill', SettingScope.Session);

        expect(result.status).toBe('error');
        expect(result.error).toContain('Invalid settings scope');
      });

      // 【補足】Project スコープを無効化し、User スコープでは既に無効だったことも報告に含める。
      it('should disable in workspace and report user as already disabled', () => {
        const settings = createMockLoadedSettings({
          userSettings: { skills: { disabled: ['my-skill'] } },
          projectSettings: { skills: { disabled: [] } },
        });

        const result = disableSkill(
          settings,
          'my-skill',
          SettingScope.Project,
        );

        expect(result.status).toBe('success');
        expect(result.modifiedScopes).toHaveLength(1);
        expect(result.modifiedScopes[0].scope).toBe(SettingScope.Project);
        expect(result.alreadyInStateScopes).toHaveLength(1);
        expect(result.alreadyInStateScopes[0].scope).toBe(SettingScope.User);
      });
    });
  });
});

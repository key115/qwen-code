/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  enableFeature,
  disableFeature,
  type FeatureToggleStrategy,
} from './featureToggleUtils.js';
import {
  SettingScope,
  type LoadedSettings,
  type LoadableSettingScope,
} from '../config/settings.js';
import { CONFIG_DIR } from '@qwen-code/core';

// 【補足】このファイルの役割: featureToggleUtils.ts の enableFeature() / disableFeature() のテスト。
// 「ある機能（エージェント、スキル等）を設定ファイル上で有効/無効にする」共通処理で、
// 機能ごとの差分（どのキーを読むか・書くか）は FeatureToggleStrategy として外から渡す
// （Java の Strategy パターンそのもの）。agentSettings.ts などがこの共通処理を使う。
// 共通処理の仕様:
//   - enable: スコープ未指定なら User / Project の全スコープを調べ、有効化が必要なスコープだけに書く
//   - disable: 指定した 1 スコープだけを無効にする（Session のような保存先のないスコープはエラー）
//   - 書き込み不要なら status 'no-op'、書いたら 'success'
// ここでは Strategy をモックにして、共通処理の振る舞いだけを検証する。

// 【補足】User / Project の 2 スコープ（設定内容と settings.json のパス）を持つ偽の LoadedSettings を作る。

function createMockLoadedSettings(opts: {
  userSettings?: Record<string, unknown>;
  projectSettings?: Record<string, unknown>;
  userPath?: string;
  workspacePath?: string;
}): LoadedSettings {
  const scopes: Record<
    string,
    { settings: Record<string, unknown>; path: string }
  > = {
    [SettingScope.User]: {
      settings: opts.userSettings ?? {},
      path: opts.userPath ?? `/home/user/${CONFIG_DIR}/settings.json`,
    },
    [SettingScope.Project]: {
      settings: opts.projectSettings ?? {},
      path: opts.workspacePath ?? `/project/${CONFIG_DIR}/settings.json`,
    },
  };

  const mockSettings = {
    forScope: vi.fn((scope: LoadableSettingScope) => scopes[scope]),
    setValue: vi.fn(),
  } as unknown as LoadedSettings;

  return mockSettings;
}

// 【補足】判定関数（needsEnabling / isExplicitlyDisabled）をテストごとに差し替えられる偽の Strategy。
// 既定は「どのスコープも変更不要」。enable / disable は呼び出し回数の確認用。
function createMockStrategy(overrides?: {
  needsEnabling?: (
    settings: LoadedSettings,
    scope: LoadableSettingScope,
    featureName: string,
  ) => boolean;
  isExplicitlyDisabled?: (
    settings: LoadedSettings,
    scope: LoadableSettingScope,
    featureName: string,
  ) => boolean;
}): FeatureToggleStrategy {
  return {
    needsEnabling: vi.fn(overrides?.needsEnabling ?? (() => false)),
    enable: vi.fn().mockReturnValue(true),
    isExplicitlyDisabled: vi.fn(
      overrides?.isExplicitlyDisabled ?? (() => false),
    ),
    disable: vi.fn().mockReturnValue(true),
  };
}

describe('featureToggleUtils', () => {
  describe('enableFeature', () => {
    it('should return no-op when the feature is already enabled in all scopes', () => {
      const settings = createMockLoadedSettings({});
      const strategy = createMockStrategy({
        needsEnabling: () => false,
      });

      const result = enableFeature(settings, 'my-feature', strategy);

      expect(result.status).toBe('no-op');
      expect(result.action).toBe('enable');
      expect(result.featureName).toBe('my-feature');
      expect(result.modifiedScopes).toHaveLength(0);
      expect(result.alreadyInStateScopes).toHaveLength(2);
      expect(strategy.enable).not.toHaveBeenCalled();
    });

    it('should enable the feature when disabled in one scope', () => {
      const settings = createMockLoadedSettings({});
      const strategy = createMockStrategy({
        needsEnabling: (_s, scope) => scope === SettingScope.Project,
      });

      const result = enableFeature(settings, 'my-feature', strategy);

      expect(result.status).toBe('success');
      expect(result.action).toBe('enable');
      expect(result.modifiedScopes).toHaveLength(1);
      expect(result.modifiedScopes[0].scope).toBe(SettingScope.Project);
      expect(result.alreadyInStateScopes).toHaveLength(1);
      expect(result.alreadyInStateScopes[0].scope).toBe(SettingScope.User);
      expect(strategy.enable).toHaveBeenCalledTimes(1);
    });

    it('should enable the feature when disabled in both scopes', () => {
      const settings = createMockLoadedSettings({});
      const strategy = createMockStrategy({
        needsEnabling: () => true,
      });

      const result = enableFeature(settings, 'my-feature', strategy);

      expect(result.status).toBe('success');
      expect(result.action).toBe('enable');
      expect(result.modifiedScopes).toHaveLength(2);
      expect(result.alreadyInStateScopes).toHaveLength(0);
      expect(strategy.enable).toHaveBeenCalledTimes(2);
    });

    it('should include correct scope paths in the result', () => {
      // 【補足】結果に各スコープの settings.json のパスが入ること。UI の完了メッセージ
      // （例: agentUtils.ts の renderAgentActionFeedback）でどのファイルを変えたか表示するのに使う。
      const settings = createMockLoadedSettings({
        userPath: '/custom/user/path',
        workspacePath: '/custom/workspace/path',
      });
      const strategy = createMockStrategy({
        needsEnabling: () => true,
      });

      const result = enableFeature(settings, 'my-feature', strategy);

      const paths = result.modifiedScopes.map((s) => s.path);
      expect(paths).toContain('/custom/workspace/path');
      expect(paths).toContain('/custom/user/path');
    });
  });

  describe('disableFeature', () => {
    it('should return no-op when the feature is already disabled in the target scope', () => {
      const settings = createMockLoadedSettings({});
      const strategy = createMockStrategy({
        isExplicitlyDisabled: () => true,
      });

      const result = disableFeature(
        settings,
        'my-feature',
        SettingScope.User,
        strategy,
      );

      expect(result.status).toBe('no-op');
      expect(result.action).toBe('disable');
      expect(result.featureName).toBe('my-feature');
      expect(result.modifiedScopes).toHaveLength(0);
      expect(result.alreadyInStateScopes).toHaveLength(1);
      expect(strategy.disable).not.toHaveBeenCalled();
    });

    it('should disable the feature when it is enabled', () => {
      const settings = createMockLoadedSettings({});
      const strategy = createMockStrategy({
        isExplicitlyDisabled: () => false,
      });

      const result = disableFeature(
        settings,
        'my-feature',
        SettingScope.User,
        strategy,
      );

      expect(result.status).toBe('success');
      expect(result.action).toBe('disable');
      expect(result.modifiedScopes).toHaveLength(1);
      expect(result.modifiedScopes[0].scope).toBe(SettingScope.User);
      expect(strategy.disable).toHaveBeenCalledOnce();
    });

    it('should return error for an invalid  scope', () => {
      // 【補足】Session スコープはファイルに保存されないため無効化の書き込み先にできず、エラーになる。
      const settings = createMockLoadedSettings({});
      const strategy = createMockStrategy();

      const result = disableFeature(
        settings,
        'my-feature',
        SettingScope.Session,
        strategy,
      );

      expect(result.status).toBe('error');
      expect(result.action).toBe('disable');
      expect(result.error).toContain('Invalid settings scope');
      expect(strategy.disable).not.toHaveBeenCalled();
    });
  });
});

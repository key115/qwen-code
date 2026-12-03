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
import { enableAgent, disableAgent } from './agentSettings.js';
import { CONFIG_DIR } from '@qwen-code/core';

// 【補足】このファイルの役割: agentSettings.ts の enableAgent() / disableAgent() のテスト。
// サブエージェント（agent）の有効/無効は settings.json の `agents.overrides.<名前>.enabled` に保存され、
// UI の ui/components/AgentBrowser.tsx などから切り替えられる。実際のスコープ横断の処理は
// featureToggleUtils.ts の enableFeature / disableFeature に共通化されており、ここでは
// agent 用の戦略（agentStrategy: 「有効化が必要か」「明示的に無効か」の判定と書き込み先）を検証する。

// 【補足】User / Project の 2 スコープ分の設定を持つ LoadedSettings の偽物を作るヘルパー。
// setValue は書き込みが何回・どのスコープに行われたかを数えるための vi.fn()。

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

  return {
    forScope: vi.fn((scope: LoadableSettingScope) => scopes[scope]),
    setValue: vi.fn().mockReturnValue(true),
  } as unknown as LoadedSettings;
}

describe('agentSettings', () => {
  describe('agentStrategy (via enableAgent / disableAgent)', () => {
    describe('enableAgent', () => {
      it('should return no-op when the agent is already enabled in both scopes', () => {
        // 【補足】両スコープですでに enabled: true なら何も書き込まず 'no-op'（変更なし）を返す。
        const settings = createMockLoadedSettings({
          userSettings: {
            agents: { overrides: { 'my-agent': { enabled: true } } },
          },
          projectSettings: {
            agents: { overrides: { 'my-agent': { enabled: true } } },
          },
        });

        const result = enableAgent(settings, 'my-agent');

        expect(result.status).toBe('no-op');
        expect(result.action).toBe('enable');
        expect(result.agentName).toBe('my-agent');
        expect(result.modifiedScopes).toHaveLength(0);
        expect(settings.setValue).not.toHaveBeenCalled();
      });

      it('should enable the agent when not present in any scope', () => {
        // 【補足】スコープ未指定の enableAgent は、有効になっていない全スコープ（ここでは 2 つ）に書き込む。
        // Project が User を上書きするので、片方だけ有効にしても効かない場合があるため。
        const settings = createMockLoadedSettings({
          userSettings: {},
          projectSettings: {},
        });

        const result = enableAgent(settings, 'my-agent');

        expect(result.status).toBe('success');
        expect(result.action).toBe('enable');
        expect(result.agentName).toBe('my-agent');
        expect(result.modifiedScopes).toHaveLength(2);
        expect(settings.setValue).toHaveBeenCalledTimes(2);
      });

      it('should enable the agent only in the scope where it is not enabled', () => {
        // 【補足】User は有効済み、Project は無効 → Project だけに書き込み、User は
        // alreadyInStateScopes（すでに目的の状態だったスコープ）として報告される。
        const settings = createMockLoadedSettings({
          userSettings: {
            agents: { overrides: { 'my-agent': { enabled: true } } },
          },
          projectSettings: {
            agents: { overrides: { 'my-agent': { enabled: false } } },
          },
        });

        const result = enableAgent(settings, 'my-agent');

        expect(result.status).toBe('success');
        expect(result.modifiedScopes).toHaveLength(1);
        expect(result.modifiedScopes[0].scope).toBe(SettingScope.Project);
        expect(result.alreadyInStateScopes).toHaveLength(1);
        expect(result.alreadyInStateScopes[0].scope).toBe(SettingScope.User);
        expect(settings.setValue).toHaveBeenCalledTimes(1);
      });
    });

    describe('disableAgent', () => {
      it('should return no-op when agent is already explicitly disabled', () => {
        // 【補足】disableAgent はスコープ指定が必須。指定スコープですでに enabled: false なら 'no-op'。
        const settings = createMockLoadedSettings({
          userSettings: {
            agents: { overrides: { 'my-agent': { enabled: false } } },
          },
        });

        const result = disableAgent(settings, 'my-agent', SettingScope.User);

        expect(result.status).toBe('no-op');
        expect(result.action).toBe('disable');
        expect(result.agentName).toBe('my-agent');
        expect(settings.setValue).not.toHaveBeenCalled();
      });

      it('should disable the agent when it is currently enabled', () => {
        const settings = createMockLoadedSettings({
          userSettings: {
            agents: { overrides: { 'my-agent': { enabled: true } } },
          },
        });

        const result = disableAgent(settings, 'my-agent', SettingScope.User);

        expect(result.status).toBe('success');
        expect(result.action).toBe('disable');
        expect(result.modifiedScopes).toHaveLength(1);
        expect(result.modifiedScopes[0].scope).toBe(SettingScope.User);
        expect(settings.setValue).toHaveBeenCalledTimes(1);
      });

      it('should return error for an invalid scope', () => {
        // 【補足】Session スコープ（実行中だけの一時設定でファイルに保存されない）は書き込み先として
        // 不正なので、例外ではなく status: 'error' の結果を返す。
        const settings = createMockLoadedSettings({});

        const result = disableAgent(settings, 'my-agent', SettingScope.Session);

        expect(result.status).toBe('error');
        expect(result.error).toContain('Invalid settings scope');
      });
    });
  });
});

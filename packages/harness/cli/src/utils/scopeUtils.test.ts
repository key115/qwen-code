/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { ConfigSource } from '@qwen-code/core';
import { SettingScope } from '../config/settings.js';
import { getScopeForAgentSource, getScopeForHookSource } from './scopeUtils.js';

// 【補足】このファイルの役割: scopeUtils.ts の単体テスト。エージェント・スキル・フックの取得元（source）から、
// 有効/無効などの変更を保存する設定スコープ（SettingScope）を決める関数を検証する。
// 呼び出し元: ui/components/AgentBrowser.tsx、SkillBrowser.tsx、HookDetailView.tsx など。
// 方針: プロジェクト由来なら Project（フックは Local もそのまま Local）、それ以外はすべて User（グローバル設定）。
// 誤ったスコープに書くと、例えばプロジェクト固有のスキルの無効化が全プロジェクトに波及してしまう。

// 【補足】エージェント/スキルの取得元（文字列）ごとの対応を網羅的に確認する。取得元不明（undefined）も User。
describe('getScopeForAgentSource', () => {
  it('returns Project for project source', () => {
    expect(getScopeForAgentSource('project')).toBe(SettingScope.Project);
  });

  it('returns User for built-in source', () => {
    expect(getScopeForAgentSource('built-in')).toBe(SettingScope.User);
  });

  it('returns User for user source', () => {
    expect(getScopeForAgentSource('user')).toBe(SettingScope.User);
  });

  it('returns User for plugin source', () => {
    expect(getScopeForAgentSource('plugin')).toBe(SettingScope.User);
  });

  it('returns User for flag source', () => {
    expect(getScopeForAgentSource('flag')).toBe(SettingScope.User);
  });

  it('returns User for undefined source', () => {
    expect(getScopeForAgentSource(undefined)).toBe(SettingScope.User);
  });
});

// 【補足】フックの取得元（ConfigSource 列挙型）ごとの対応。System や Runtime など
// ユーザーが直接編集する設定ファイルを持たない取得元も、変更は User スコープに保存する。
describe('getScopeForHookSource', () => {
  it('returns Project for Project source', () => {
    expect(getScopeForHookSource(ConfigSource.Project)).toBe(
      SettingScope.Project,
    );
  });

  it('returns Local for Local source', () => {
    expect(getScopeForHookSource(ConfigSource.Local)).toBe(
      SettingScope.Local,
    );
  });

  it('returns User for User source', () => {
    expect(getScopeForHookSource(ConfigSource.User)).toBe(SettingScope.User);
  });

  it('returns User for Plugins source', () => {
    expect(getScopeForHookSource(ConfigSource.Plugins)).toBe(SettingScope.User);
  });

  it('returns User for Flag source', () => {
    expect(getScopeForHookSource(ConfigSource.Flag)).toBe(SettingScope.User);
  });

  it('returns User for System source', () => {
    expect(getScopeForHookSource(ConfigSource.System)).toBe(SettingScope.User);
  });

  it('returns User for Runtime source', () => {
    expect(getScopeForHookSource(ConfigSource.Runtime)).toBe(SettingScope.User);
  });
});

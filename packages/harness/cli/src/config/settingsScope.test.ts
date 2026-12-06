/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createLoadedSettings } from './settings.js';
import { describe, expect, it } from 'vitest';
import {
  getLoadableSettingScopes,
  isLoadableSettingScope,
  SettingScope,
  type SettingsFile,
} from './settings.js';

// 【補足】このファイルの役割: 設定のスコープ（SettingScope: どの設定ファイルに属するかの区分）の定義と、
// ./settings.ts の createLoadedSettings() が返す LoadedSettings でのスコープ別の書き込み先・優先順位を検証するテスト。
// スコープは User（~/.qwen/settings.json）、Project（<project>/.qwen/settings.json）、
// Local（<project>/.qwen/settings.local.json）、Session（実行中のみ・ファイルなし）の 4 種類。
// 旧名の workspace が残っていないことも確認している。
function emptyFile(): SettingsFile {
  return { path: '', settings: {}, originalSettings: {} };
}

describe('Settings scope names', () => {
  // 【補足】SettingScope の値が正式な 4 種類だけであること、ファイルから読み込めるスコープ（loadable）は
  // User / Project / Local の 3 つで重複がないこと、Session は読み込み対象外であることを確認する。
  // SettingScope は TypeScript の enum ではなく定数オブジェクトのため、toEqual でオブジェクト全体を比較できる【推測】。
  it('exposes only the canonical scope names and values', () => {
    expect(SettingScope).toEqual({
      User: 'User',
      Project: 'Project',
      Local: 'Local',
      Session: 'Session',
    });
    const scopes = getLoadableSettingScopes();
    expect(scopes).toEqual([
      SettingScope.User,
      SettingScope.Project,
      SettingScope.Local,
    ]);
    expect(new Set(scopes).size).toBe(scopes.length);
    expect(scopes.every(isLoadableSettingScope)).toBe(true);
    expect(isLoadableSettingScope(SettingScope.Session)).toBe(false);
  });

  // 【補足】Project と Local への書き込みがそれぞれのファイルへ振り分けられ、マージ結果では Local が Project より
  // 優先される（同じ ui.theme なら light が勝つ）ことを確認する。スナップショット（getSnapshot）にも
  // project が正しく入り、旧名 workspace のプロパティは存在しない。
  it('routes project and local writes to their settings files and preserves precedence', () => {
    const settings = createLoadedSettings(
      emptyFile(),
      emptyFile(),
      emptyFile(),
      true,
    );
    expect(settings.forScope(SettingScope.Project)).toBe(settings.project);
    expect(settings.forScope(SettingScope.Local)).toBe(settings.local);
    expect(settings.setValue(SettingScope.Project, 'ui.theme', 'dark')).toBe(
      true,
    );
    expect(settings.setValue(SettingScope.Local, 'ui.theme', 'light')).toBe(
      true,
    );
    expect(settings.project.settings.ui?.theme).toBe('dark');
    expect(settings.local.settings.ui?.theme).toBe('light');
    expect(settings.merged.ui.theme).toBe('light');
    expect(settings.getSnapshot().project.settings).toEqual(
      settings.project.settings,
    );
    expect(settings.getSnapshot()).not.toHaveProperty('workspace');
    expect(settings).not.toHaveProperty('workspace');
  });

  // 【補足】ワークスペースを未信頼（setTrusted(false)）にすると、プロジェクト設定は空として扱われ、
  // マージ結果は User の値にフォールバックする。ただし裏で保持している元のプロジェクト設定は捨てずに残しておき、
  // 再び信頼されたら復元される。未信頼のリポジトリの設定で危険なコマンド等が有効にならないようにするための仕組み。
  it('keeps project snapshots filtered by trust and restores the backing settings', () => {
    const settings = createLoadedSettings(
      emptyFile(),
      emptyFile(),
      emptyFile(),
      true,
    );
    settings.setValue(SettingScope.User, 'ui.theme', 'user');
    settings.setValue(SettingScope.Project, 'ui.theme', 'project');
    settings.setTrusted(false);
    expect(settings.project.settings).toEqual({});
    expect(settings.getSnapshot().project.settings).toEqual({});
    expect(settings.merged.ui.theme).toBe('user');
    settings.setTrusted(true);
    expect(settings.project.settings.ui?.theme).toBe('project');
    expect(settings.getSnapshot().project.settings.ui?.theme).toBe('project');
    expect(settings.merged.ui.theme).toBe('project');
  });
});

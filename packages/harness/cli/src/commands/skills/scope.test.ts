/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/skills/scope.ts のスコープ関連ユーティリティを検証するユニットテスト。
// skills の install / link / disable などが共通で使う --scope（-s）オプションについて:
//   - SKILL_SCOPE_CHOICES: 受け付ける値（user / workspace / project）
//   - normalizeSkillScope(): project を内部名 workspace に寄せ、未指定は user にする正規化
//   - createSkillScopeOption(): -s / --scope の commander Option を既定値付きで作る
// を確認する。project は他コマンド（mcp など）のスコープ名に合わせた別名。
import { describe, it, expect } from 'vitest';
import {
  SKILL_SCOPE_CHOICES,
  createSkillScopeOption,
  normalizeSkillScope,
} from './scope.js';

describe('skills scope option', () => {
  it('accepts user, workspace and the project alias', () => {
    expect(SKILL_SCOPE_CHOICES).toEqual(['user', 'workspace', 'project']);
  });

  it('maps project onto workspace', () => {
    expect(normalizeSkillScope('project')).toBe('workspace');
  });

  it('keeps workspace as workspace', () => {
    expect(normalizeSkillScope('workspace')).toBe('workspace');
  });

  // 【補足】undefined（オプション未指定）は user として扱うこと。
  it('falls back to user for user and for missing values', () => {
    expect(normalizeSkillScope('user')).toBe('user');
    expect(normalizeSkillScope(undefined)).toBe('user');
  });

  // 【補足】第 2 引数を省略すると既定値は user、'workspace' を渡せば既定値が workspace になること
  // （disable のように「既定は workspace」のコマンドがあるため）。
  it('builds a -s / --scope option with the requested default', () => {
    const option = createSkillScopeOption('desc');
    expect(option.short).toBe('-s');
    expect(option.long).toBe('--scope');
    expect(option.defaultValue).toBe('user');

    const workspaceDefault = createSkillScopeOption('desc', 'workspace');
    expect(workspaceDefault.defaultValue).toBe('workspace');
  });
});

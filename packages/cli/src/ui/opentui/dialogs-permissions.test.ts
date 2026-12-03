/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI permissions dialog reproduces the original ink
 * PermissionsDialog content: the four tabs, rule descriptions, scope
 * labels, the rule-save scope items, and the workspace directory input
 * validation (same fs checks, same error strings).
 *
 * 日本語
 * OpenTUI 版の権限（permissions）ダイアログが、元の Ink 版 PermissionsDialog と同じ内容を
 * 再現しているかを検証する: 4 つのタブ、ルールの説明文、スコープのラベル、ルール保存先の選択肢、
 * ワークスペースディレクトリ入力の検証（同じファイルシステムのチェック、同じエラーメッセージ）。
 */

// 【補足】このファイルの役割: dialogs-permissions.tsx が export する「描画に依存しない純粋なヘルパー関数」
// （タブ定義・ルール説明・スコープラベル・保存先選択肢・ディレクトリ検証）を単体テストする。
// UI を描画するテストは dialogs-permissions.test.tsx / dialogs-permissions.burst.test.tsx 側にある。
// Ink 版から OpenTUI 版へ移植（port）した際に、ユーザーに見える文言や挙動が変わっていないことを固定する目的。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

// 【補足】@opentui/core はネイティブモジュールを読み込むため、import 時に参照される定数だけを持つ空実装に差し替える。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import {
  describePermissionRule,
  getPermissionsTabs,
  getPermissionScopeItems,
  permissionScopeLabel,
  validateWorkspaceDirectory,
} from './dialogs-permissions.js';
import { SettingScope } from '../../config/settings.js';

// 【補足】タブの id・順序・ラベル・説明文が Ink 版と同一であること（Allow / Ask / Deny / Workspace）。
describe('getPermissionsTabs', () => {
  it('keeps the original four tabs, order, and copy', () => {
    const tabs = getPermissionsTabs();
    expect(tabs.map((tab) => tab.id)).toEqual([
      'allow',
      'ask',
      'deny',
      'workspace',
    ]);
    expect(tabs[0]).toEqual({
      id: 'allow',
      label: 'Allow',
      description: "Qwen Code won't ask before using allowed tools.",
    });
    expect(tabs[3]).toEqual({
      id: 'workspace',
      label: 'Workspace',
      description: 'Manage trusted directories for this workspace.',
    });
  });
});

// 【補足】権限ルール文字列（例: `Bash`、`Bash(ls:*)`）を人が読める説明文に変換する関数の検証。
// 括弧内の指定子（specifier）があればパターン一致、なければツール全体、解析できなければ原文をそのまま返す。
describe('describePermissionRule', () => {
  it('describes a bare tool as any use', () => {
    expect(describePermissionRule('Bash')).toBe('Any use of the Bash tool');
  });

  it('describes a specifier rule as a pattern match', () => {
    expect(describePermissionRule('Bash(ls:*)')).toBe(
      "Bash commands matching 'ls:*'",
    );
  });

  it('returns the raw text when it cannot be parsed', () => {
    expect(describePermissionRule('(weird)')).toBe('(weird)');
  });
});

// 【補足】ルールの出所（user / workspace / session）を表示用ラベルに変換する。未知の値はそのまま表示する。
describe('permissionScopeLabel', () => {
  it('maps rule sources to the original labels', () => {
    expect(permissionScopeLabel('user')).toBe('From user settings');
    expect(permissionScopeLabel('workspace')).toBe('From project settings');
    expect(permissionScopeLabel('session')).toBe('From session');
    expect(permissionScopeLabel('elsewhere')).toBe('elsewhere');
  });
});

// 【補足】新しいルールの保存先の選択肢。プロジェクト設定（.qwen/settings.json）が先、ユーザー設定（~/.qwen/settings.json）が後。
describe('getPermissionScopeItems', () => {
  it('lists project first, then user, with the save locations', () => {
    const items = getPermissionScopeItems();
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      label: 'Project settings',
      description: 'Checked in at .qwen/settings.json',
      value: SettingScope.Workspace,
      key: 'project',
    });
    expect(items[1]).toEqual({
      label: 'User settings',
      description: 'Saved in at ~/.qwen/settings.json',
      value: SettingScope.User,
      key: 'user',
    });
  });
});

// 【補足】ワークスペースへ追加するディレクトリの検証。実際の一時ディレクトリを作って fs のチェックを通す。
// 空入力・存在しない・ファイル・重複・既存ディレクトリの配下、の各ケースでエラー文言を確認する。
describe('validateWorkspaceDirectory', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'perm-dialog-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns the falsy empty-input sentinel (handler must short-circuit)', () => {
    // ink short-circuits empty input in the submit handler before calling
    // the validator — the sentinel keeps that contract visible here.
    // 日本語
    // Ink 版では、検証関数を呼ぶ前に送信ハンドラー側で空入力を打ち切っている。
    // ここで返る「偽値（空文字の error）」という目印（sentinel）は、その約束事をテストで明示するためのもの。
    expect(validateWorkspaceDirectory('   ', [])).toEqual({ error: '' });
  });

  it('rejects paths that do not exist', () => {
    const result = validateWorkspaceDirectory(
      nodePath.join(tmpRoot, 'missing'),
      [],
    );
    expect(result.error).toBe('Directory does not exist.');
  });

  it('rejects file paths', () => {
    const file = nodePath.join(tmpRoot, 'file.txt');
    fs.writeFileSync(file, 'x');
    const result = validateWorkspaceDirectory(file, []);
    expect(result.error).toBe('Path is not a directory.');
  });

  it('resolves an existing directory', () => {
    const dir = nodePath.join(tmpRoot, 'dir');
    fs.mkdirSync(dir);
    const result = validateWorkspaceDirectory(dir, []);
    expect(result.error).toBeUndefined();
    expect(result.resolved).toBe(fs.realpathSync(dir));
  });

  it('rejects duplicates of an existing workspace directory', () => {
    const result = validateWorkspaceDirectory(tmpRoot, [
      fs.realpathSync(tmpRoot),
    ]);
    expect(result.error).toBe('This directory is already in the workspace.');
  });

  it('rejects subdirectories of an existing workspace directory', () => {
    const child = nodePath.join(tmpRoot, 'child');
    fs.mkdirSync(child);
    const result = validateWorkspaceDirectory(child, [
      fs.realpathSync(tmpRoot),
    ]);
    expect(result.error).toContain('Already covered by existing directory');
  });
});

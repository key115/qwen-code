/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commandNamespace.ts の単体テスト。
// カスタムコマンド（commands/ 配下の .md）やスキル（SKILL.md）のファイルパスから、
// スラッシュコマンド名（例: commands/foo/bar.md → "foo:bar"）を導出する処理を検証する。
// - pathToNamespace: ベースディレクトリからの相対ディレクトリを ":" で連結した名前空間にする
// - deriveCommandName: identity（完全名）/ displayBase（表示名）/ namespace / leaf（末端名）を返す
// 呼び出し元: plugins/loadPluginCommands.ts、resource パッケージの skillLoader.ts。
// path 実装（path.posix / path.win32）を引数で注入できるので、ホスト OS に関係なく両方の挙動をテストしている。
import { describe, expect, it } from 'vitest';
import nodePath from 'node:path';
import {
  deriveCommandName,
  pathToNamespace,
} from './commandNamespace.js';

// 【補足】POSIX 形式のパスでの名前空間導出。セグメントは空白や非 ASCII も加工せずそのまま使い、
// ベースの外を指すパスや末尾の区切り文字も正しく扱うことを確認する。
describe('pathToNamespace (posix)', () => {
  const p = nodePath.posix;
  const base = '/root/commands';

  it('returns empty when target equals base', () => {
    expect(pathToNamespace(base, base, p)).toBe('');
  });

  it('joins single-segment subpath', () => {
    expect(pathToNamespace('/root/commands/foo', base, p)).toBe('foo');
  });

  it('joins multi-segment subpath with :', () => {
    expect(pathToNamespace('/root/commands/foo/bar', base, p)).toBe('foo:bar');
    expect(pathToNamespace('/root/commands/a/b/c', base, p)).toBe('a:b:c');
  });

  it('preserves segments verbatim (no sanitization)', () => {
    expect(pathToNamespace('/root/commands/foo bar/baz', base, p)).toBe(
      'foo bar:baz',
    );
    expect(pathToNamespace('/root/commands/中文/cmd', base, p)).toBe(
      '中文:cmd',
    );
  });

  // 【補足】ベースディレクトリの外（../ で抜ける）を指すパスからは名前空間を作らない（空文字）。
  it('returns empty when target escapes base', () => {
    expect(pathToNamespace('/root/escape', base, p)).toBe('');
    expect(pathToNamespace('/elsewhere', base, p)).toBe('');
  });

  it('normalizes trailing separators', () => {
    expect(pathToNamespace('/root/commands/foo/', '/root/commands/', p)).toBe(
      'foo',
    );
  });
});

// 【補足】Windows 形式: バックスラッシュ区切りでも ":" で連結され、ドライブ違いや UNC パス（\\server\share）は
// ベースの外とみなして空文字になることを確認する。
describe('pathToNamespace (win32)', () => {
  const p = nodePath.win32;
  const base = 'C:\\root\\commands';

  it('joins backslash subpath with :', () => {
    expect(pathToNamespace('C:\\root\\commands\\foo\\bar', base, p)).toBe(
      'foo:bar',
    );
  });

  it('returns empty when different drive letters', () => {
    expect(pathToNamespace('D:\\root\\commands\\foo', base, p)).toBe('');
  });

  it('returns empty for UNC vs local drive', () => {
    expect(
      pathToNamespace('\\\\server\\share\\commands\\foo', base, p),
    ).toBe('');
  });
});

// 【補足】deriveCommandName（POSIX）の検証:
// - 通常の .md はファイル名（拡張子除く）が leaf、親ディレクトリが namespace
// - SKILL.md はファイル名ではなく「入っているディレクトリ名」が leaf になる（スキルはディレクトリ単位のため）
// - ルート直下の SKILL.md はディレクトリ名が無いので null（コマンドにしない）
// - プラグイン由来ならプラグイン名を先頭に付ける（表示名 displayBase には付けない）。空のプラグイン名は不正として null
describe('deriveCommandName (posix)', () => {
  const p = nodePath.posix;
  const base = '/root/commands';

  it('handles top-level command', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/cmd.md',
      baseDir: base,
      isSkillFile: false,
      path: p,
    });
    expect(r).toEqual({
      identity: 'cmd',
      displayBase: 'cmd',
      namespace: '',
      leaf: 'cmd',
    });
  });

  it('handles one-level nested command', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/foo/bar.md',
      baseDir: base,
      isSkillFile: false,
      path: p,
    });
    expect(r?.identity).toBe('foo:bar');
    expect(r?.namespace).toBe('foo');
    expect(r?.leaf).toBe('bar');
  });

  it('handles multi-level nesting', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/a/b/c.md',
      baseDir: base,
      isSkillFile: false,
      path: p,
    });
    expect(r?.identity).toBe('a:b:c');
  });

  it('handles SKILL.md in a subdirectory', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/foo/SKILL.md',
      baseDir: base,
      isSkillFile: true,
      path: p,
    });
    expect(r?.identity).toBe('foo');
    expect(r?.namespace).toBe('');
    expect(r?.leaf).toBe('foo');
  });

  it('handles SKILL.md in a nested subdirectory', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/foo/bar/SKILL.md',
      baseDir: base,
      isSkillFile: true,
      path: p,
    });
    expect(r?.identity).toBe('foo:bar');
    expect(r?.namespace).toBe('foo');
    expect(r?.leaf).toBe('bar');
  });

  it('returns null for root-level SKILL.md', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/SKILL.md',
      baseDir: base,
      isSkillFile: true,
      path: p,
    });
    expect(r).toBeNull();
  });

  it('prefixes with plugin name verbatim', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/foo/bar.md',
      baseDir: base,
      isSkillFile: false,
      pluginName: 'my-plugin',
      path: p,
    });
    expect(r?.identity).toBe('my-plugin:foo:bar');
    expect(r?.displayBase).toBe('foo:bar');
  });

  it('preserves whitespace and non-ASCII in plugin name', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/cmd.md',
      baseDir: base,
      isSkillFile: false,
      pluginName: 'foo bar',
      path: p,
    });
    expect(r?.identity).toBe('foo bar:cmd');
  });

  it('rejects empty plugin name', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/cmd.md',
      baseDir: base,
      isSkillFile: false,
      pluginName: '',
      path: p,
    });
    expect(r).toBeNull();
  });

  it('preserves non-ASCII leaf characters', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/中文.md',
      baseDir: base,
      isSkillFile: false,
      path: p,
    });
    expect(r?.identity).toBe('中文');
    expect(r?.leaf).toBe('中文');
  });

  it('preserves whitespace in intermediate segments', () => {
    const r = deriveCommandName({
      filePath: '/root/commands/foo bar/baz.md',
      baseDir: base,
      isSkillFile: false,
      path: p,
    });
    expect(r?.identity).toBe('foo bar:baz');
  });
});

// 【補足】Windows 形式での deriveCommandName。区切り文字の違いに関係なく同じ命名規則になることを確認する。
describe('deriveCommandName (win32)', () => {
  const p = nodePath.win32;
  const base = 'C:\\root\\commands';

  it('joins backslash subpath', () => {
    const r = deriveCommandName({
      filePath: 'C:\\root\\commands\\foo\\bar.md',
      baseDir: base,
      isSkillFile: false,
      path: p,
    });
    expect(r?.identity).toBe('foo:bar');
  });

  it('handles SKILL.md across backslash separators', () => {
    const r = deriveCommandName({
      filePath: 'C:\\root\\commands\\foo\\SKILL.md',
      baseDir: base,
      isSkillFile: true,
      path: p,
    });
    expect(r?.identity).toBe('foo');
  });

  it('returns null for root-level SKILL.md', () => {
    const r = deriveCommandName({
      filePath: 'C:\\root\\commands\\SKILL.md',
      baseDir: base,
      isSkillFile: true,
      path: p,
    });
    expect(r).toBeNull();
  });

  it('returns empty namespace when on a different drive', () => {
    const r = deriveCommandName({
      filePath: 'D:\\root\\commands\\foo\\bar.md',
      baseDir: base,
      isSkillFile: false,
      path: p,
    });
    // Different drive means relative path becomes absolute → namespace = ''
    // （日本語）ドライブが異なると相対パスが絶対パスになってしまうため → 名前空間は '' になる
    expect(r?.namespace).toBe('');
    expect(r?.leaf).toBe('bar');
    expect(r?.identity).toBe('bar');
  });
});

describe('deriveCommandName (default path)', () => {
  // 【補足】path 実装を渡さない場合は node:path（ホスト OS 用）が自動で使われることを確認する。
  it('uses node:path automatically when no impl is provided', () => {
    // Use a path that works on the host OS to verify default wiring.
    // （日本語）既定の配線を検証するため、ホスト OS で有効なパスを使う
    const cwd = nodePath.resolve('/');
    const baseDir = nodePath.join(cwd, 'root', 'commands');
    const filePath = nodePath.join(baseDir, 'foo', 'bar.md');
    const r = deriveCommandName({
      filePath,
      baseDir,
      isSkillFile: false,
    });
    expect(r?.identity).toBe('foo:bar');
  });
});

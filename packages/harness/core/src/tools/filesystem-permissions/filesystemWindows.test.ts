/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as fs from 'node:fs';
import type * as path from 'node:path';
import { checkWritePermissionForPath } from './filesystem.js';
import type { PathPermissionContext } from '../tool-checkers/checker-reasons.js';

// 【補足】このファイルの役割: filesystem.ts の checkWritePermissionForPath が Windows 上で
// 作業ディレクトリ外への書き込みを ask にする際、「このディレクトリを作業ディレクトリに追加する」
// 提案（addDirectories）として正しい Windows ネイティブ形式のパス（D:\output など）を返すかを検証する。
// Linux/macOS の CI でも Windows の分岐を通せるよう、node:path を win32 実装に、node:fs を
// メモリ上のフィクスチャ（fixture）に差し替えている。実ディスクには一切触れない。
// 提案の値はそのままユーザーの設定に保存されるため、形式を誤ると許可が効かなくなる。

// 【補足】vi.hoisted の中身は vi.mock と同様にファイル先頭へ巻き上げられて実行される。
// vi.mock のファクトリ（モック生成関数）から参照する変数は、通常の const だと初期化前になるため
// この方法で先に用意する。directories = 「存在するディレクトリ」の集合、
// realPaths = realpathSync の戻り値（symlink の解決先）を表す。
const fixture = vi.hoisted(() => ({
  directories: new Set<string>(),
  realPaths: new Map<string, string>(),
}));

// 公共测试初始化会预先加载路径工具，需要清除缓存以应用 Windows 模拟。
// （中国語コメントの訳）共通のテスト初期化処理（setup ファイル）がパス関連ユーティリティを
// 先に読み込んでしまうため、モジュールキャッシュをクリアしてから Windows 用モックを適用させる。
// 【補足】vi.resetModules() しないと、モック適用前に読み込まれた本物の node:path を使う
// モジュールがキャッシュから再利用され、Windows の分岐が実行されない。
vi.hoisted(() => vi.resetModules());

// 在任意测试宿主上执行真实的 Windows 路径分支，不依赖本机盘符和目录。
// （中国語コメントの訳）どのテスト実行環境（ホスト OS）でも本物の Windows 用パス処理の分岐を通す。
// 実行マシンのドライブ文字やディレクトリ構成には依存しない。
// 【補足】node:path の既定エクスポートと名前付きエクスポートの両方を path.win32 に差し替える。
// getPlatform も 'windows' を返すようにし、本番コードの OS 判定を Windows 側に倒す。
// node:fs は statSync/lstatSync/realpathSync だけをフィクスチャ参照に置き換え、
// 未登録パスは ENOENT（存在しない）エラーを投げる。
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof path>();
  return { ...actual.win32, default: actual.win32 };
});
vi.mock('../../utils/platform.js', () => ({ getPlatform: () => 'windows' }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  const statSync = (value: string) => {
    if (fixture.directories.has(value.replace(/\\$/, ''))) {
      return { isDirectory: () => true, isSymbolicLink: () => false };
    }
    throw Object.assign(new Error('Fixture path does not exist'), {
      code: 'ENOENT',
    });
  };
  const overrides = {
    statSync,
    lstatSync: statSync,
    realpathSync: (value: string) => fixture.realPaths.get(value) ?? value,
  };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

const cwd = 'C:\\workspace';
const context: PathPermissionContext = {
  rules: { allow: {}, deny: {}, ask: {} },
  additionalDirectories: [],
};

// 【補足】input への書き込み判定を行い、ask であることを確かめたうえで、提案のうち
// type が 'addDirectories' のもののディレクトリだけを平坦化（flatMap）して返すヘルパー。
function suggestedDirectories(input: string): readonly string[] {
  const result = checkWritePermissionForPath(input, context, cwd);
  expect(result.kind).toBe('ask');
  if (result.kind !== 'ask') throw new Error('Expected a permission request');
  return (result.suggestions ?? []).flatMap((update) =>
    update.type === 'addDirectories' ? update.directories : [],
  );
}

describe('Windows write permission directory suggestions', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'process',
      Object.create(process, { platform: { get: () => 'win32' } }),
    );
    fixture.directories.clear();
    fixture.directories.add(cwd);
    fixture.directories.add('D:\\output');
    fixture.realPaths.clear();
  });

  afterEach(() => vi.unstubAllGlobals());

  // 【補足】ネイティブ形式（D:\...）でも MSYS/Git Bash 形式（/d/...）でも、提案は
  // ネイティブ形式の親ディレクトリ D:\output に揃うこと。
  it.each(['D:\\output\\result.txt', '/d/output/result.txt'])(
    'returns a native containing directory for %s',
    (input) => {
      expect(suggestedDirectories(input)).toEqual(['D:\\output']);
    },
  );

  // 【補足】対象が既存ディレクトリなら、その親（D:\）ではなくディレクトリ自身を提案する
  // （親を許可すると範囲が広すぎる）。
  it('authorizes an existing target directory rather than its parent', () => {
    expect(suggestedDirectories('/d/output')).toEqual(['D:\\output']);
  });

  it('resolves a relative write target against the session working directory', () => {
    expect(suggestedDirectories('..\\outside\\result.txt')).toEqual([
      'C:\\outside',
    ]);
  });

  // 【補足】D:\output が E:\shared への symlink の場合、両方を提案に含める。
  // 片方だけだと、判定時に使われるパス（解決前/解決後）によって許可が効かないことがあるため。
  it('keeps both the native directory and its resolved symlink target', () => {
    fixture.realPaths.set('D:\\output', 'E:\\shared');
    expect(suggestedDirectories('/d/output/result.txt')).toEqual(
      expect.arrayContaining(['D:\\output', 'E:\\shared']),
    );
  });
});

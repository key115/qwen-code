/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { Ignore, loadIgnoreRules } from './ignore.js';
import {
  createTmpDir,
  cleanupTmpDir,
} from '../../test-utils/file-system-test-helpers.js';

// 【補足】このファイルの役割: ignore.ts の Ignore クラスと loadIgnoreRules() の単体テスト。
// これらは crawler.ts（クロール時のディレクトリ枝刈り・ファイル除外）と fileSearch.ts（@ 補完などの
// ファイル検索）から使われ、.gitignore / .qwenignore / .agentignore / .aiignore / 設定 customIgnoreFiles の
// 内容に従って「エージェントに見せない・検索させない」ファイルを決める。
// ここが壊れると、秘密ファイルが検索候補に出たり、逆に必要なファイルが見えなくなったりする。
// 前半（describe('Ignore')）はパターン判定そのもの、後半（describe('loadIgnoreRules')）は
// createTmpDir で作った一時ディレクトリに実ファイルを置いて読み込み経路を検証する。

// 【補足】読み込み失敗時の警告ログ（debugLogger.warn）が出たかを検証するため、ロガーをモックに差し替える。
// vi.mock のファクトリはファイル先頭へ巻き上げ（hoisting）られて import より先に実行されるので、
// そこで参照する変数は vi.hoisted() で同じく先に初期化しておく必要がある。
const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  isEnabled: vi.fn(() => false),
}));

vi.mock('../debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

describe('Ignore', () => {
  // 【補足】getDirectoryFilter はクロール時に「このディレクトリに降りるか」を決める枝刈り用の判定関数。
  // 'foo/' のような末尾スラッシュ付きパターンだけが対象で、'*.log' などのファイルパターンでは
  // ディレクトリを除外しない（除外しすぎると配下の必要なファイルまで見えなくなるため）。
  describe('getDirectoryFilter', () => {
    it('should return a fresh predicate for each call', () => {
      const ig = new Ignore();
      expect(ig.getDirectoryFilter()).not.toBe(ig.getDirectoryFilter());
    });

    it('should ignore directories matching directory patterns', () => {
      const ig = new Ignore().add(['foo/', 'bar/']);
      const dirFilter = ig.getDirectoryFilter();
      expect(dirFilter('foo/')).toBe(true);
      expect(dirFilter('bar/')).toBe(true);
      expect(dirFilter('baz/')).toBe(false);
    });

    it('should not ignore directories with file patterns', () => {
      const ig = new Ignore().add(['foo.js', '*.log']);
      const dirFilter = ig.getDirectoryFilter();
      expect(dirFilter('foo.js')).toBe(false);
      expect(dirFilter('foo.log')).toBe(false);
    });
  });

  // 【補足】getFileFilter はファイル単位の最終判定。ディレクトリパターン（'foo/'）はここでは効かない
  // （ディレクトリはクロール時に getDirectoryFilter 側で枝刈り済みという役割分担）。
  describe('getFileFilter', () => {
    it('should not ignore files with directory patterns', () => {
      const ig = new Ignore().add(['foo/', 'bar/']);
      const fileFilter = ig.getFileFilter();
      expect(fileFilter('foo')).toBe(false);
      expect(fileFilter('foo/file.txt')).toBe(false);
    });

    it('should ignore files matching file patterns', () => {
      const ig = new Ignore().add(['*.log', 'foo.js']);
      const fileFilter = ig.getFileFilter();
      expect(fileFilter('foo.log')).toBe(true);
      expect(fileFilter('foo.js')).toBe(true);
      expect(fileFilter('bar.txt')).toBe(false);
    });
  });

  it('should accumulate patterns across multiple add() calls', () => {
    const ig = new Ignore().add('foo.js');
    ig.add('bar.js');
    const fileFilter = ig.getFileFilter();
    expect(fileFilter('foo.js')).toBe(true);
    expect(fileFilter('bar.js')).toBe(true);
    expect(fileFilter('baz.js')).toBe(false);
  });

  it('should return a stable and consistent fingerprint', () => {
    const ig1 = new Ignore().add(['foo', '!bar']);
    const ig2 = new Ignore().add('foo\n!bar');

    // 【補足】フィンガープリント（fingerprint）は crawler.ts のクロール結果キャッシュのキーに使われる。
    // 配列で渡しても改行区切りの文字列で渡しても、同じルールなら同じ値になることを確認する。
    // Fingerprints should be identical for the same rules.
    // 同じルールならフィンガープリントは同一になるべき。
    expect(ig1.getFingerprint()).toBe(ig2.getFingerprint());

    // Adding a new rule should change the fingerprint.
    // ルールを追加したらフィンガープリントは変わるべき（変わらないと古いキャッシュが使われてしまう）。
    ig2.add('baz');
    expect(ig1.getFingerprint()).not.toBe(ig2.getFingerprint());
  });

  // 【補足】addSource()（除外ファイル単位で独立させて登録する API）のパターンも
  // フィンガープリントに含まれないと、.qwenignore を編集してもクロールキャッシュが更新されない。
  it('should include addSource patterns in the fingerprint', () => {
    const ig1 = new Ignore().addSource('build/');
    const ig2 = new Ignore().addSource('dist/');

    expect(ig1.getFingerprint()).not.toBe(ig2.getFingerprint());
  });
});

// 【補足】loadIgnoreRules() は設定（useGitignore / useQwenignore / customIgnoreFiles / ignoreDirs）に従って
// プロジェクトルートの除外ファイルを読み、Ignore を組み立てる。各テストは一時ディレクトリに実ファイルを作って検証する。
describe('loadIgnoreRules', () => {
  let tmpDir: string;

  afterEach(async () => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    if (tmpDir) {
      await cleanupTmpDir(tmpDir);
    }
  });

  it('should load rules from .gitignore', async () => {
    tmpDir = await createTmpDir({
      '.gitignore': '*.log',
    });
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: true,
      useQwenignore: false,
      ignoreDirs: [],
    });
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('test.log')).toBe(true);
    expect(fileFilter('test.txt')).toBe(false);
  });

  it('should load rules from .qwenignore', async () => {
    tmpDir = await createTmpDir({
      '.qwenignore': '*.log',
    });
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: false,
      useQwenignore: true,
      ignoreDirs: [],
    });
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('test.log')).toBe(true);
    expect(fileFilter('test.txt')).toBe(false);
  });

  // 【補足】.agentignore / .aiignore は customIgnoreFiles を指定しない場合の既定の追加除外ファイル
  // （qwenIgnoreParser.ts の getQwenIgnoreFileNames() 参照）。useQwenignore=true なら一緒に読まれる。
  it('should load rules from .agentignore and .aiignore with qwenignore enabled', async () => {
    tmpDir = await createTmpDir({
      '.agentignore': 'agent-secret.txt',
      '.aiignore': 'ai-secret.txt',
    });
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: false,
      useQwenignore: true,
      ignoreDirs: [],
    });
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('agent-secret.txt')).toBe(true);
    expect(fileFilter('ai-secret.txt')).toBe(true);
    expect(fileFilter('visible.txt')).toBe(false);
  });

  it('should apply .agentignore directory patterns to directory filtering', async () => {
    tmpDir = await createTmpDir({
      '.agentignore': 'build/',
    });
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: false,
      useQwenignore: true,
      ignoreDirs: [],
    });
    const dirFilter = ignore.getDirectoryFilter();
    expect(dirFilter('build/')).toBe(true);
    expect(dirFilter('src/')).toBe(false);
  });

  // 【補足】セキュリティ上重要なケース。除外ファイルはそれぞれ独立したソース（addSource）として登録されるので、
  // .agentignore の否定パターン '!secrets/**' が .qwenignore の 'secrets/**' を打ち消してはいけない。
  // 打ち消せてしまうと、別ツール向けの設定ファイル 1 つで秘密ファイルがエージェントに見えてしまう。
  it('should not let custom ignore negations unignore .qwenignore matches', async () => {
    tmpDir = await createTmpDir({
      '.qwenignore': 'secrets/**',
      '.agentignore': '!secrets/**',
    });
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: false,
      useQwenignore: true,
      ignoreDirs: [],
    });
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('secrets/token.txt')).toBe(true);
  });

  // 【補足】一方、同じファイル内の否定パターンは通常の gitignore 構文どおり効く（public.txt だけ除外を解除）。
  it('should keep negations scoped to the same ignore file', async () => {
    tmpDir = await createTmpDir({
      '.qwenignore': 'secrets/**\n!secrets/public.txt',
    });
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: false,
      useQwenignore: true,
      ignoreDirs: [],
    });
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('secrets/token.txt')).toBe(true);
    expect(fileFilter('secrets/public.txt')).toBe(false);
  });

  // 【補足】customIgnoreFiles を指定すると既定の .agentignore / .aiignore を置き換える
  // （追加ではない）ので、.cursorignore は効き、.agentignore は読まれないことを確認する。
  it('should load rules from configured custom ignore files with qwenignore enabled', async () => {
    tmpDir = await createTmpDir({
      '.cursorignore': 'cursor-secret.txt',
      '.agentignore': 'agent-secret.txt',
    });
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: false,
      useQwenignore: true,
      customIgnoreFiles: ['.cursorignore'],
      ignoreDirs: [],
    });
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('cursor-secret.txt')).toBe(true);
    expect(fileFilter('agent-secret.txt')).toBe(false);
    expect(fileFilter('visible.txt')).toBe(false);
  });

  it('should combine rules from .gitignore and .qwenignore', async () => {
    tmpDir = await createTmpDir({
      '.gitignore': '*.log',
      '.qwenignore': '*.txt',
    });
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: true,
      useQwenignore: true,
      ignoreDirs: [],
    });
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('test.log')).toBe(true);
    expect(fileFilter('test.txt')).toBe(true);
    expect(fileFilter('test.md')).toBe(false);
  });

  it('should add ignoreDirs', async () => {
    tmpDir = await createTmpDir({});
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: false,
      useQwenignore: false,
      ignoreDirs: ['logs/'],
    });
    const dirFilter = ignore.getDirectoryFilter();
    expect(dirFilter('logs/')).toBe(true);
    expect(dirFilter('src/')).toBe(false);
  });

  it('should handle missing ignore files gracefully', async () => {
    tmpDir = await createTmpDir({});
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: true,
      useQwenignore: true,
      ignoreDirs: [],
    });
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('anyfile.txt')).toBe(false);
  });

  // 【補足】exists チェック後に読もうとしたら消えていた、などで読み込みが失敗しても例外を投げないこと
  // （除外ファイル 1 つの問題でファイル検索全体を止めない）を確認する。
  // vi.spyOn で fs.readFileSync を差し替え、.qwenignore のときだけ例外を投げ、それ以外は本物を呼ぶ。
  it('should handle ignore files that cannot be read gracefully', async () => {
    tmpDir = await createTmpDir({
      '.qwenignore': '*.log',
    });
    const originalReadFileSync = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((
      filePath: fs.PathOrFileDescriptor,
      options?: BufferEncoding | null,
    ) => {
      if (String(filePath).endsWith('.qwenignore')) {
        throw new Error('ignore file disappeared');
      }
      return originalReadFileSync(filePath, options);
    }) as typeof fs.readFileSync);

    expect(() =>
      loadIgnoreRules({
        projectRoot: tmpDir,
        useGitignore: false,
        useQwenignore: true,
        ignoreDirs: [],
      }),
    ).not.toThrow();
  });

  // 【補足】ENOENT（ファイルが無い）以外のエラー（ここでは EACCES = 権限不足）は黙って無視せず、
  // ユーザーが原因に気づけるよう警告ログを出すことを確認する（ignore.ts の readIgnoreFile）。
  it('should warn when an existing ignore file cannot be read', async () => {
    tmpDir = await createTmpDir({
      '.agentignore': '*.log',
    });
    const originalReadFileSync = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((
      filePath: fs.PathOrFileDescriptor,
      options?: BufferEncoding | null,
    ) => {
      if (String(filePath).endsWith('.agentignore')) {
        const error = new Error('permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      }
      return originalReadFileSync(filePath, options);
    }) as typeof fs.readFileSync);

    expect(() =>
      loadIgnoreRules({
        projectRoot: tmpDir,
        useGitignore: false,
        useQwenignore: true,
        ignoreDirs: [],
      }),
    ).not.toThrow();
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to read'),
    );
  });

  // 【補足】設定に関わらず .git ディレクトリは常に除外される（巨大な内部オブジェクト群を検索対象にしないため）。
  it('should always add .git to the ignore list', async () => {
    tmpDir = await createTmpDir({});
    const ignore = loadIgnoreRules({
      projectRoot: tmpDir,
      useGitignore: false,
      useQwenignore: false,
      ignoreDirs: [],
    });
    const dirFilter = ignore.getDirectoryFilter();
    expect(dirFilter('.git/')).toBe(true);
  });
});

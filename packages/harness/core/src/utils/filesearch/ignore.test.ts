/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import path from 'node:path';
import { Ignore, loadIgnoreRules } from './ignore.js';
import {
  createTmpDir,
  cleanupTmpDir,
} from '../../test-utils/file-system-test-helpers.js';
import { BRAND_IGNORE_FILE_NAME } from '../../config/constants.js';
import { FileDiscoveryService } from '../../services/fileDiscoveryService.js';

// 【補足】このファイルの役割: ignore.ts の Ignore クラスと loadIgnoreRules() の単体テスト。
// Ignore は .gitignore 形式のパターンを 3 種類のフィルタに振り分けて保持する:
//   - getDirectoryFilter(): ディレクトリ除外用（crawler.ts の crawl() が走査中の枝刈りに使う）
//   - getFileFilter(): ファイルパターン用
//   - getPathFilter(): 最終判定用。ディレクトリパターンをその配下のファイルにも適用する
//     （fileSearch.ts の FileSearch.search() が結果を返す直前に使う）
// loadIgnoreRules() は FileDiscoveryService から .gitignore / ブランド ignore ファイルの場所を受け取り、
// さらに .ignore / .rgignore（ripgrep 互換）と常に除外する '.git/' を加えて Ignore を組み立てる。

describe('Ignore', () => {
  // 【補足】'foo/' のように末尾 '/' のパターンはディレクトリ除外に入り、'*.log' や 'foo.js' のように
  // 拡張子（ドット）を含むパターンはディレクトリ除外に入らないことを確認する。
  describe('getDirectoryFilter', () => {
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

  // 【補足】getFileFilter はファイルパターンだけを見るので、'foo/' のようなディレクトリパターンでは
  // 'foo/file.txt' も除外されない（配下まで含めた判定は getPathFilter の役割）。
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

  // 【補足】getPathFilter は全パターンで判定するため、'dist/' が 'dist/index.js' にも効く。
  describe('getPathFilter', () => {
    it('should apply directory patterns to contained files', () => {
      const pathFilter = new Ignore().add('dist/').getPathFilter();

      expect(pathFilter('dist/index.js')).toBe(true);
      expect(pathFilter('src/index.js')).toBe(false);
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

  // 【補足】getFingerprint() は crawlCache のキャッシュキーの材料。配列で渡しても改行区切り文字列で
  // 渡しても同じルールなら同じ値になり、ルールが増えれば変わること（＝キャッシュの誤ヒットを防ぐ）を確認する。
  it('should return a stable and consistent fingerprint', () => {
    const ig1 = new Ignore().add(['foo', '!bar']);
    const ig2 = new Ignore().add('foo\n!bar');

    // Fingerprints should be identical for the same rules.
    // 同じルールならフィンガープリントは同一になるはず
    expect(ig1.getFingerprint()).toBe(ig2.getFingerprint());

    // Adding a new rule should change the fingerprint.
    // ルールを追加するとフィンガープリントは変わるはず
    ig2.add('baz');
    expect(ig1.getFingerprint()).not.toBe(ig2.getFingerprint());
  });
});

// 【補足】loadIgnoreRules() の検証。一時ディレクトリに実際の ignore ファイルを作り、
// FileDiscoveryService の respectGitIgnore / respectBrandIgnore 設定に応じて読み込まれるかを見る。
// '.git': {} を作るのは、.gitignore を読む条件（Git リポジトリであること）を満たすため。
describe('loadIgnoreRules', () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) {
      await cleanupTmpDir(tmpDir);
    }
  });

  it('should load rules from .gitignore', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': '*.log',
    });
    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, []);
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('test.log')).toBe(true);
    expect(fileFilter('test.txt')).toBe(false);
  });

  it('should load rules from .geminiignore', async () => {
    tmpDir = await createTmpDir({
      [BRAND_IGNORE_FILE_NAME]: '*.log',
    });
    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: false,
      respectBrandIgnore: true,
    });
    const ignore = loadIgnoreRules(service, []);
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('test.log')).toBe(true);
    expect(fileFilter('test.txt')).toBe(false);
  });

  it('should combine rules from .gitignore and .geminiignore', async () => {
    tmpDir = await createTmpDir({
      '.git': {},
      '.gitignore': '*.log',
      [BRAND_IGNORE_FILE_NAME]: '*.txt',
    });
    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: true,
    });
    const ignore = loadIgnoreRules(service, []);
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('test.log')).toBe(true);
    expect(fileFilter('test.txt')).toBe(true);
    expect(fileFilter('test.md')).toBe(false);
  });

  it('should add ignoreDirs', async () => {
    tmpDir = await createTmpDir({});
    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: false,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, ['logs/']);
    const dirFilter = ignore.getDirectoryFilter();
    expect(dirFilter('logs/')).toBe(true);
    expect(dirFilter('src/')).toBe(false);
  });

  it('should handle missing ignore files gracefully', async () => {
    tmpDir = await createTmpDir({});
    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: true,
      respectBrandIgnore: true,
    });
    const ignore = loadIgnoreRules(service, []);
    const fileFilter = ignore.getFileFilter();
    expect(fileFilter('anyfile.txt')).toBe(false);
  });

  it('should always add .git to the ignore list', async () => {
    tmpDir = await createTmpDir({});
    const service = new FileDiscoveryService(tmpDir, {
      respectGitIgnore: false,
      respectBrandIgnore: false,
    });
    const ignore = loadIgnoreRules(service, []);
    const dirFilter = ignore.getDirectoryFilter();
    expect(dirFilter('.git/')).toBe(true);
  });

  // 【補足】standardIgnoreRoots（Git ルートとプロジェクトルート）それぞれの .ignore / .rgignore を、
  // そのルートからの相対パスとして解釈できること。候補パスは candidateRoot（workspace）基準なので、
  // ルートの .ignore の '/workspace/root-only.txt' は workspace 内の 'root-only.txt' に一致し、
  // '/sibling/sibling-only.txt' は workspace 外を指すので 'sibling-only.txt' には一致しない。
  it('should load .ignore and .rgignore from each standard root', async () => {
    tmpDir = await createTmpDir({
      '.ignore': ['/workspace/root-only.txt', '/sibling/sibling-only.txt'].join(
        '\n',
      ),
      workspace: {
        '.rgignore': '/workspace-only.txt',
      },
    });
    const workspaceRoot = path.join(tmpDir, 'workspace');
    const service = new FileDiscoveryService(workspaceRoot, {
      respectGitIgnore: false,
      respectBrandIgnore: false,
    });

    const ignore = loadIgnoreRules(service, [], {
      includeGitIgnore: false,
      standardIgnoreRoots: [tmpDir, workspaceRoot],
      candidateRoot: workspaceRoot,
    });
    const pathFilter = ignore.getPathFilter();

    expect(pathFilter('root-only.txt')).toBe(true);
    expect(pathFilter('workspace-only.txt')).toBe(true);
    expect(pathFilter('sibling-only.txt')).toBe(false);
    expect(pathFilter('visible.txt')).toBe(false);
  });
});

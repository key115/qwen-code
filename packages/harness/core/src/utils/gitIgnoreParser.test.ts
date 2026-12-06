/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { GitIgnoreParser } from './gitIgnoreParser.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

// 【補足】このファイルの役割: gitIgnoreParser.ts の GitIgnoreParser（git 本体と同じ規則でパスが無視対象かを
// 判定するクラス）の単体テスト。services/fileDiscoveryService.ts や utils/filesearch/fileSearch.ts から使われ、
// ファイル一覧・検索・読み込みツールが .gitignore 対象（node_modules やビルド成果物など）を扱わないようにする。
// isIgnored(相対パス, isDirectory) の第 2 引数は「そのパスがディレクトリか」で、'dist/' のような
// ディレクトリ専用パターンの判定に必要。
// parser は beforeEach で .gitignore を作る前に生成しているので、ignore ファイルは isIgnored 呼び出し時に
// （必要に応じて）読み込まれる遅延読み込みであることも暗に前提としている。

describe('GitIgnoreParser', () => {
  let parser: GitIgnoreParser;
  let projectRoot: string;

  async function createTestFile(filePath: string, content = '') {
    const fullPath = path.join(projectRoot, filePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content);
  }

  // 【補足】空の .git ディレクトリを作り、Git リポジトリのルートとして認識させる。
  async function setupGitRepo() {
    await fs.mkdir(path.join(projectRoot, '.git'), { recursive: true });
  }

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gitignore-test-'));
    parser = new GitIgnoreParser(projectRoot);
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
  });

  // 【補足】基本ルール: ルートの .gitignore、.git/info/exclude（コミットされないローカル専用の除外設定）、
  // .git 自体は常に無視、ディレクトリ専用パターンは isDirectory=true のときだけ一致する、を確認する。
  describe('Core Git Logic', () => {
    beforeEach(async () => {
      await setupGitRepo();
    });

    it('should identify paths ignored by the root .gitignore', async () => {
      await createTestFile('.gitignore', 'node_modules/\n*.log\n/dist\n.env');

      expect(parser.isIgnored('node_modules/package/index.js', false)).toBe(
        true,
      );
      expect(parser.isIgnored('src/app.log', false)).toBe(true);
      expect(parser.isIgnored('dist/bundle.js', false)).toBe(true);
      expect(parser.isIgnored('.env', false)).toBe(true);
      expect(parser.isIgnored('src/index.js', false)).toBe(false);
    });

    it('should identify paths ignored by .git/info/exclude', async () => {
      await createTestFile(
        path.join('.git', 'info', 'exclude'),
        'temp/\n*.tmp',
      );
      expect(parser.isIgnored('temp/file.txt', false)).toBe(true);
      expect(parser.isIgnored('src/file.tmp', false)).toBe(true);
    });

    it('should identify the .git directory as ignored regardless of patterns', () => {
      expect(parser.isIgnored('.git', true)).toBe(true);
      expect(parser.isIgnored('.git/config', false)).toBe(true);
    });

    it('should identify ignored directories when explicitly flagged', async () => {
      await createTestFile('.gitignore', 'dist/');
      expect(parser.isIgnored('dist', true)).toBe(true);
      expect(parser.isIgnored('dist', false)).toBe(false);
    });
  });

  // 【補足】サブディレクトリの .gitignore の扱い:
  //   - 深い階層のルールが浅い階層より優先される（subdir で '!special.log' と再包含できる）
  //   - サブディレクトリのパターンはそのディレクトリ基準で解釈される（ルート直下の同名ファイルには効かない）
  //   - 親ディレクトリ自体が無視されていれば、その中の .gitignore で再包含しても無効（git と同じ仕様）
  describe('Nested .gitignore precedence', () => {
    beforeEach(async () => {
      await setupGitRepo();
      await createTestFile('.gitignore', '*.log\n/ignored-at-root/');
      await createTestFile(
        'subdir/.gitignore',
        '!special.log\nfile-in-subdir.txt',
      );
    });

    it('should prioritize nested rules over root rules', () => {
      expect(parser.isIgnored('any.log', false)).toBe(true);
      expect(parser.isIgnored('subdir/any.log', false)).toBe(true);
      expect(parser.isIgnored('subdir/special.log', false)).toBe(false);
    });

    it('should correctly anchor nested patterns', () => {
      expect(parser.isIgnored('subdir/file-in-subdir.txt', false)).toBe(true);
      expect(parser.isIgnored('file-in-subdir.txt', false)).toBe(false);
    });

    it('should stop processing if an ancestor directory is ignored', async () => {
      await createTestFile(
        'ignored-at-root/.gitignore',
        '!should-not-work.txt',
      );
      await createTestFile('ignored-at-root/should-not-work.txt', 'content');

      expect(
        parser.isIgnored('ignored-at-root/should-not-work.txt', false),
      ).toBe(true);
    });
  });

  // 【補足】細かな構文: 'docs/*' + '!docs/README.md' の組み合わせ（docs/ 自体は無視されない）、
  // '\#' や '\!' のエスケープ（コメントや否定ではなく文字そのもの）、末尾空白の扱い
  // （'foo\ ' はエスケープされた空白を含む、'bar ' の末尾空白は削除される）。
  describe('Advanced Pattern Matching', () => {
    beforeEach(async () => {
      await setupGitRepo();
    });

    it('should handle complex negation and directory rules', async () => {
      await createTestFile('.gitignore', 'docs/*\n!docs/README.md');

      expect(parser.isIgnored('docs/other.txt', false)).toBe(true);
      expect(parser.isIgnored('docs/README.md', false)).toBe(false);
      expect(parser.isIgnored('docs/', true)).toBe(false);
    });

    it('should handle escaped characters like # and !', async () => {
      await createTestFile('.gitignore', '\\#hashfile\n\\!exclaim');
      expect(parser.isIgnored('#hashfile', false)).toBe(true);
      expect(parser.isIgnored('!exclaim', false)).toBe(true);
    });

    it('should correctly handle significant trailing spaces', async () => {
      await createTestFile('.gitignore', 'foo\\ \nbar ');

      expect(parser.isIgnored('foo ', false)).toBe(true);
      expect(parser.isIgnored('bar', false)).toBe(true);
      expect(parser.isIgnored('bar ', false)).toBe(false);
    });
  });

  // 【補足】コンストラクタの第 2 引数で渡す追加パターンは、.gitignore より優先される（最後に評価される）。
  // 呼び出し側が設定などから独自の除外・再包含ルールを足すための仕組み。
  describe('Extra Patterns (Constructor-passed)', () => {
    it('should apply extraPatterns with highest precedence', async () => {
      await createTestFile('.gitignore', '*.txt');
      parser = new GitIgnoreParser(projectRoot, ['!important.txt', 'temp/']);

      expect(parser.isIgnored('file.txt', false)).toBe(true);
      expect(parser.isIgnored('important.txt', false)).toBe(false);
      expect(parser.isIgnored('temp/anything.js', false)).toBe(true);
    });
  });
});

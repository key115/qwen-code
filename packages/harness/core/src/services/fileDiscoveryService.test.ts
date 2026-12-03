/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileDiscoveryService } from './fileDiscoveryService.js';
import { BRAND_IGNORE_FILE_NAME } from '../config/constants.js';

// 【補足】このファイルの役割: fileDiscoveryService.ts の FileDiscoveryService の単体テスト。
// FileDiscoveryService は「エージェントのツール（ファイル検索・一覧・読み込み等）に見せてよいファイルか」を
// 無視ファイル（ignore ファイル）に基づいて判定するサービスで、config/config.ts で生成される。
// 判定に使う無視ファイルと優先順位（後のものほど強い）:
//   1. .gitignore（.git ディレクトリがある Git リポジトリ内でのみ読み込む）
//   2. ブランド無視ファイル BRAND_IGNORE_FILE_NAME（既定は '.qwenignore'。テスト名の '.geminiignore' は
//      フォーク元 Gemini CLI 時代の名残）
//   3. customIgnoreFilePaths で指定した任意の無視ファイル
// 優先度の高いファイルの '!pattern'（否定パターン）で、下位のファイルが無視したものを再び対象に戻せる。
// テストは毎回 OS の一時ディレクトリに本物のファイルを作り、モックを使わず実際の挙動で検証する。

describe('FileDiscoveryService', () => {
  let testRootDir: string;
  let projectRoot: string;

  // 【補足】projectRoot からの相対パスでファイルを作るヘルパー（親ディレクトリも再帰的に作成）。
  async function createTestFile(filePath: string, content = '') {
    const fullPath = path.join(projectRoot, filePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content);
    return fullPath;
  }

  beforeEach(async () => {
    testRootDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'file-discovery-test-'),
    );
    projectRoot = path.join(testRootDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(testRootDir, { recursive: true, force: true });
  });

  // 【補足】コンストラクタでの無視ファイルの読み込みと、オプションの既定値・上書きを検証する。
  describe('initialization', () => {
    it('should initialize git ignore parser by default in a git repo', async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'node_modules/');

      const service = new FileDiscoveryService(projectRoot);
      // Let's check the effect of the parser instead of mocking it.
      // （訳）パーサーをモックするのではなく、パーサーが効いた結果を確認する。
      expect(service.shouldIgnoreFile('node_modules/foo.js')).toBe(true);
      expect(service.shouldIgnoreFile('src/foo.js')).toBe(false);
    });

    it('should not load git repo patterns when not in a git repo', async () => {
      // No .git directory
      // （訳）.git ディレクトリは作らない（Git リポジトリではない状態）。
      await createTestFile('.gitignore', 'node_modules/');
      const service = new FileDiscoveryService(projectRoot);

      // .gitignore is not loaded in non-git repos
      // （訳）Git リポジトリでなければ .gitignore は読み込まれない。
      expect(service.shouldIgnoreFile('node_modules/foo.js')).toBe(false);
    });

    it('should load .geminiignore patterns even when not in a git repo', async () => {
      await createTestFile(BRAND_IGNORE_FILE_NAME, 'secrets.txt');
      const service = new FileDiscoveryService(projectRoot);

      expect(service.shouldIgnoreFile('secrets.txt')).toBe(true);
      expect(service.shouldIgnoreFile('src/index.js')).toBe(false);
    });

    // 【補足】private メソッド applyFilterFilesOptions を prototype に spyOn して、コンストラクタから
    // オプションがそのまま渡されることを確認する。TypeScript の private はコンパイル時だけの制約なので、
    // as any で型チェックを外せばテストからアクセスできる（Java のリフレクションに近い使い方）。
    it('should call applyFilterFilesOptions in constructor', () => {
      const resolveSpy = vi.spyOn(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        FileDiscoveryService.prototype as any,
        'applyFilterFilesOptions',
      );
      const options = { respectGitIgnore: false };
      new FileDiscoveryService(projectRoot, options);
      expect(resolveSpy).toHaveBeenCalledWith(options);
    });

    it('should correctly resolve options passed to constructor', () => {
      const options = {
        respectGitIgnore: false,
        respectBrandIgnore: false,
        customIgnoreFilePaths: ['custom/.ignore'],
      };
      const service = new FileDiscoveryService(projectRoot, options);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const defaults = (service as any).defaultFilterFileOptions;

      expect(defaults.respectGitIgnore).toBe(false);
      expect(defaults.respectBrandIgnore).toBe(false);
      expect(defaults.customIgnoreFilePaths).toStrictEqual(['custom/.ignore']);
    });

    it('should use defaults when options are not provided', () => {
      const service = new FileDiscoveryService(projectRoot);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const defaults = (service as any).defaultFilterFileOptions;

      expect(defaults.respectGitIgnore).toBe(true);
      expect(defaults.respectBrandIgnore).toBe(true);
      expect(defaults.customIgnoreFilePaths).toStrictEqual([]);
    });

    it('should partially override defaults', () => {
      const service = new FileDiscoveryService(projectRoot, {
        respectGitIgnore: false,
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const defaults = (service as any).defaultFilterFileOptions;

      expect(defaults.respectGitIgnore).toBe(false);
      expect(defaults.respectBrandIgnore).toBe(true);
    });
  });

  // 【補足】filterFiles: 絶対パスの配列から無視対象を取り除く。呼び出しごとのオプションで
  // .gitignore / ブランド無視ファイルをそれぞれ無効化できることを確認する。
  describe('filterFiles', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'node_modules/\n.git/\ndist');
      await createTestFile(BRAND_IGNORE_FILE_NAME, 'logs/');
    });

    it('should filter out git-ignored and gemini-ignored files by default', () => {
      const files = [
        'src/index.ts',
        'node_modules/package/index.js',
        'README.md',
        '.git/config',
        'dist/bundle.js',
        'logs/latest.log',
      ].map((f) => path.join(projectRoot, f));

      const service = new FileDiscoveryService(projectRoot);

      expect(service.filterFiles(files)).toEqual(
        ['src/index.ts', 'README.md'].map((f) => path.join(projectRoot, f)),
      );
    });

    it('should not filter files when respectGitIgnore is false', () => {
      const files = [
        'src/index.ts',
        'node_modules/package/index.js',
        '.git/config',
        'logs/latest.log',
      ].map((f) => path.join(projectRoot, f));

      const service = new FileDiscoveryService(projectRoot);

      const filtered = service.filterFiles(files, {
        respectGitIgnore: false,
        respectBrandIgnore: true, // still respect this one （こちらは引き続き尊重する）
      });

      expect(filtered).toEqual(
        ['src/index.ts', 'node_modules/package/index.js', '.git/config'].map(
          (f) => path.join(projectRoot, f),
        ),
      );
    });

    it('should not filter files when respectBrandIgnore is false', () => {
      const files = [
        'src/index.ts',
        'node_modules/package/index.js',
        'logs/latest.log',
      ].map((f) => path.join(projectRoot, f));

      const service = new FileDiscoveryService(projectRoot);

      const filtered = service.filterFiles(files, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      });

      expect(filtered).toEqual(
        ['src/index.ts', 'logs/latest.log'].map((f) =>
          path.join(projectRoot, f),
        ),
      );
    });

    it('should handle empty file list', () => {
      const service = new FileDiscoveryService(projectRoot);

      expect(service.filterFiles([])).toEqual([]);
    });
  });

  // 【補足】filterFilesWithReport: フィルタ結果に加えて「何件無視したか」も返す版。
  // 【推測】ツールの結果メッセージで「N 件を ignore により除外」と利用者に伝える用途。
  describe('filterFilesWithReport', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'node_modules/');
      await createTestFile(BRAND_IGNORE_FILE_NAME, '*.log');
    });

    it('should return filtered paths and correct ignored count', () => {
      const files = [
        'src/index.ts',
        'node_modules/package/index.js',
        'debug.log',
        'README.md',
      ].map((f) => path.join(projectRoot, f));

      const service = new FileDiscoveryService(projectRoot);
      const report = service.filterFilesWithReport(files);

      expect(report.filteredPaths).toEqual(
        ['src/index.ts', 'README.md'].map((f) => path.join(projectRoot, f)),
      );
      expect(report.ignoredCount).toBe(2);
    });

    it('should handle no ignored files', () => {
      const files = ['src/index.ts', 'README.md'].map((f) =>
        path.join(projectRoot, f),
      );

      const service = new FileDiscoveryService(projectRoot);
      const report = service.filterFilesWithReport(files);

      expect(report.filteredPaths).toEqual(files);
      expect(report.ignoredCount).toBe(0);
    });
  });

  // 【補足】単一のファイル／ディレクトリが無視対象かを判定する API の確認。
  describe('shouldIgnoreFile & shouldIgnoreDirectory', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'node_modules/');
      await createTestFile(BRAND_IGNORE_FILE_NAME, '*.log');
    });

    it('should return true for git-ignored files', () => {
      const service = new FileDiscoveryService(projectRoot);

      expect(
        service.shouldIgnoreFile(
          path.join(projectRoot, 'node_modules/package/index.js'),
        ),
      ).toBe(true);
    });

    it('should return true for git-ignored directories', () => {
      const service = new FileDiscoveryService(projectRoot);
      expect(
        service.shouldIgnoreDirectory(path.join(projectRoot, 'node_modules')),
      ).toBe(true);
    });

    it('should return false for non-git-ignored files', () => {
      const service = new FileDiscoveryService(projectRoot);

      expect(
        service.shouldIgnoreFile(path.join(projectRoot, 'src/index.ts')),
      ).toBe(false);
    });

    it('should return true for gemini-ignored files', () => {
      const service = new FileDiscoveryService(projectRoot);

      expect(
        service.shouldIgnoreFile(path.join(projectRoot, 'debug.log')),
      ).toBe(true);
    });

    it('should return false for non-gemini-ignored files', () => {
      const service = new FileDiscoveryService(projectRoot);

      expect(
        service.shouldIgnoreFile(path.join(projectRoot, 'src/index.ts')),
      ).toBe(false);
    });
  });

  // 【補足】境界ケース: projectRoot が相対パスで渡されても絶対パスで判定できること、
  // オプションに undefined を渡したら既定値が使われることを確認する。
  describe('edge cases', () => {
    it('should handle relative project root paths', async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'ignored.txt');
      const service = new FileDiscoveryService(
        path.relative(process.cwd(), projectRoot),
      );

      expect(
        service.shouldIgnoreFile(path.join(projectRoot, 'ignored.txt')),
      ).toBe(true);
      expect(
        service.shouldIgnoreFile(path.join(projectRoot, 'not-ignored.txt')),
      ).toBe(false);
    });

    it('should handle filterFiles with undefined options', async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'ignored.txt');
      const service = new FileDiscoveryService(projectRoot);

      const files = ['src/index.ts', 'ignored.txt'].map((f) =>
        path.join(projectRoot, f),
      );

      expect(service.filterFiles(files, undefined)).toEqual([
        path.join(projectRoot, 'src/index.ts'),
      ]);
    });
  });

  // 【補足】優先順位の確認: ブランド無視ファイルは .gitignore より強く、'!' で .gitignore の無視を取り消せる。
  // 片方を無効化したときは、もう片方のルールだけが適用されることも確認する。
  describe('precedence (.geminiignore over .gitignore)', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
    });

    it('should un-ignore a file in .geminiignore that is ignored in .gitignore', async () => {
      await createTestFile('.gitignore', '*.txt');
      await createTestFile(BRAND_IGNORE_FILE_NAME, '!important.txt');

      const service = new FileDiscoveryService(projectRoot);
      const files = ['file.txt', 'important.txt'].map((f) =>
        path.join(projectRoot, f),
      );

      const filtered = service.filterFiles(files);
      expect(filtered).toEqual([path.join(projectRoot, 'important.txt')]);
    });

    it('should un-ignore a directory in .geminiignore that is ignored in .gitignore', async () => {
      await createTestFile('.gitignore', 'logs/');
      await createTestFile(BRAND_IGNORE_FILE_NAME, '!logs/');

      const service = new FileDiscoveryService(projectRoot);
      const files = ['logs/app.log', 'other/app.log'].map((f) =>
        path.join(projectRoot, f),
      );

      const filtered = service.filterFiles(files);
      expect(filtered).toEqual(files);
    });

    it('should extend ignore rules in .geminiignore', async () => {
      await createTestFile('.gitignore', '*.log');
      await createTestFile(BRAND_IGNORE_FILE_NAME, 'temp/');

      const service = new FileDiscoveryService(projectRoot);
      const files = ['app.log', 'temp/file.txt'].map((f) =>
        path.join(projectRoot, f),
      );

      const filtered = service.filterFiles(files);
      expect(filtered).toEqual([]);
    });

    it('should use .gitignore rules if respectBrandIgnore is false', async () => {
      await createTestFile('.gitignore', '*.txt');
      await createTestFile(BRAND_IGNORE_FILE_NAME, '!important.txt');

      const service = new FileDiscoveryService(projectRoot);
      const files = ['file.txt', 'important.txt'].map((f) =>
        path.join(projectRoot, f),
      );

      const filtered = service.filterFiles(files, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      });

      expect(filtered).toEqual([]);
    });

    it('should use .geminiignore rules if respectGitIgnore is false', async () => {
      await createTestFile('.gitignore', '*.txt');
      await createTestFile(BRAND_IGNORE_FILE_NAME, '!important.txt\ntemp/');

      const service = new FileDiscoveryService(projectRoot);
      const files = ['file.txt', 'important.txt', 'temp/file.js'].map((f) =>
        path.join(projectRoot, f),
      );

      const filtered = service.filterFiles(files, {
        respectGitIgnore: false,
        respectBrandIgnore: true,
      });

      // .gitignore is ignored, so *.txt is not applied.
      // .geminiignore un-ignores important.txt (which wasn't ignored anyway)
      // and ignores temp/
      //
      // 日本語
      // .gitignore は使わないので *.txt は適用されない。
      // ブランド無視ファイルは important.txt の無視を取り消す（もともと無視されていないが）とともに、
      // temp/ を無視する。
      expect(filtered).toEqual(
        ['file.txt', 'important.txt'].map((f) => path.join(projectRoot, f)),
      );
    });
  });

  // 【補足】カスタム無視ファイル（customIgnoreFilePaths）は最も優先度が高く、
  // Git リポジトリかどうかに関係なくブランド無視ファイルの指定を上書きできることを確認する。
  describe('custom ignore file', () => {
    it('should respect patterns from a custom ignore file', async () => {
      const customIgnoreName = '.customignore';
      await createTestFile(customIgnoreName, '*.secret');

      const service = new FileDiscoveryService(projectRoot, {
        customIgnoreFilePaths: [customIgnoreName],
      });

      const files = ['file.txt', 'file.secret'].map((f) =>
        path.join(projectRoot, f),
      );

      const filtered = service.filterFiles(files);
      expect(filtered).toEqual([path.join(projectRoot, 'file.txt')]);
    });

    it('should prioritize custom ignore patterns over .geminiignore patterns in git repo', async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'node_modules/');
      await createTestFile(BRAND_IGNORE_FILE_NAME, '*.log');

      const customIgnoreName = '.customignore';
      // .geminiignore ignores *.log, custom un-ignores debug.log
      // （訳）ブランド無視ファイルは *.log を無視し、カスタム側で debug.log の無視を取り消す。
      await createTestFile(customIgnoreName, '!debug.log');

      const service = new FileDiscoveryService(projectRoot, {
        customIgnoreFilePaths: [customIgnoreName],
      });

      const files = ['debug.log', 'error.log'].map((f) =>
        path.join(projectRoot, f),
      );

      const filtered = service.filterFiles(files);
      expect(filtered).toEqual([path.join(projectRoot, 'debug.log')]);
    });

    it('should prioritize custom ignore patterns over .geminiignore patterns in non-git repo', async () => {
      // No .git directory created
      // （訳）.git ディレクトリは作らない。
      await createTestFile(BRAND_IGNORE_FILE_NAME, 'secret.txt');

      const customIgnoreName = '.customignore';
      // .geminiignore ignores secret.txt, custom un-ignores it
      // （訳）ブランド無視ファイルは secret.txt を無視し、カスタム側でそれを取り消す。
      await createTestFile(customIgnoreName, '!secret.txt');

      const service = new FileDiscoveryService(projectRoot, {
        customIgnoreFilePaths: [customIgnoreName],
      });

      const files = ['secret.txt'].map((f) => path.join(projectRoot, f));

      const filtered = service.filterFiles(files);
      expect(filtered).toEqual([path.join(projectRoot, 'secret.txt')]);
    });
  });

  // 【補足】有効な無視ファイルのパス一覧を返す API。
  // getIgnoreFilePaths はブランド＋カスタムのみ、getAllIgnoreFilePaths は .gitignore も含み、先頭が .gitignore。
  // 存在しない .gitignore や、無効化されたものは含めない。
  // 【推測】無視ファイルの変更監視や、利用者への設定表示に使われる。
  describe('getIgnoreFilePaths & getAllIgnoreFilePaths', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', '*.log');
      await createTestFile(BRAND_IGNORE_FILE_NAME, '*.tmp');
      await createTestFile('.customignore', '*.secret');
    });

    it('should return .geminiignore path by default', () => {
      const service = new FileDiscoveryService(projectRoot);
      const paths = service.getIgnoreFilePaths();
      expect(paths).toEqual([path.join(projectRoot, BRAND_IGNORE_FILE_NAME)]);
    });

    it('should not return .geminiignore path if respectBrandIgnore is false', () => {
      const service = new FileDiscoveryService(projectRoot, {
        respectBrandIgnore: false,
      });
      const paths = service.getIgnoreFilePaths();
      expect(paths).toEqual([]);
    });

    it('should return custom ignore file paths', () => {
      const service = new FileDiscoveryService(projectRoot, {
        customIgnoreFilePaths: ['.customignore'],
      });
      const paths = service.getIgnoreFilePaths();
      expect(paths).toContain(path.join(projectRoot, BRAND_IGNORE_FILE_NAME));
      expect(paths).toContain(path.join(projectRoot, '.customignore'));
    });

    it('should return all ignore paths including .gitignore', () => {
      const service = new FileDiscoveryService(projectRoot);
      const paths = service.getAllIgnoreFilePaths();
      expect(paths).toContain(path.join(projectRoot, BRAND_IGNORE_FILE_NAME));
      expect(paths).toContain(path.join(projectRoot, '.gitignore'));
    });

    it('should not return .gitignore if respectGitIgnore is false', () => {
      const service = new FileDiscoveryService(projectRoot, {
        respectGitIgnore: false,
      });
      const paths = service.getAllIgnoreFilePaths();
      expect(paths).toContain(path.join(projectRoot, BRAND_IGNORE_FILE_NAME));
      expect(paths).not.toContain(path.join(projectRoot, '.gitignore'));
    });

    it('should not return .gitignore if it does not exist', async () => {
      await fs.rm(path.join(projectRoot, '.gitignore'));
      const service = new FileDiscoveryService(projectRoot);
      const paths = service.getAllIgnoreFilePaths();
      expect(paths).not.toContain(path.join(projectRoot, '.gitignore'));
      expect(paths).toContain(path.join(projectRoot, BRAND_IGNORE_FILE_NAME));
    });

    it('should ensure .gitignore is the first file in the list', () => {
      const service = new FileDiscoveryService(projectRoot);
      const paths = service.getAllIgnoreFilePaths();
      expect(paths[0]).toBe(path.join(projectRoot, '.gitignore'));
    });
  });

  // 【補足】getIgnoredPaths: ディスクを実際に走査し、無視対象になっている既存のパスを列挙する。
  // - .git ディレクトリ自体も常に無視対象として含まれる
  // - 無視されたディレクトリは中まで潜らず、ディレクトリ 1 件として返す（大きな node_modules 等で遅くならないため）
  // - 'dir/*' + '!dir/keep.txt' のようにディレクトリ内で取り消しがある場合は、ディレクトリではなく個々のファイル単位で返す
  describe('getIgnoredPaths', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
    });

    it('should return all ignored paths that exist on disk', async () => {
      await createTestFile(
        '.gitignore',
        'ignored-dir/\nignored-file.txt\n*.log',
      );
      await createTestFile('ignored-dir/inside.txt');
      await createTestFile('ignored-file.txt');
      await createTestFile('keep.log');
      await createTestFile('src/index.ts');
      await createTestFile(BRAND_IGNORE_FILE_NAME, 'secrets/');
      await createTestFile('secrets/passwords.txt');

      const service = new FileDiscoveryService(projectRoot);
      const ignoredPaths = await service.getIgnoredPaths();

      const expectedPaths = [
        path.join(projectRoot, '.git'),
        path.join(projectRoot, 'ignored-dir'),
        path.join(projectRoot, 'ignored-file.txt'),
        path.join(projectRoot, 'keep.log'),
        path.join(projectRoot, 'secrets'),
      ].sort();

      expect(ignoredPaths.sort()).toEqual(expectedPaths);
    });

    it('should optimize by not traversing into ignored directories', async () => {
      await createTestFile('.gitignore', 'ignored-dir/');
      const ignoredDir = path.join(projectRoot, 'ignored-dir');
      await fs.mkdir(ignoredDir);
      await createTestFile('ignored-dir/large-file-1.txt');

      const service = new FileDiscoveryService(projectRoot);
      const ignoredPaths = await service.getIgnoredPaths();

      expect(ignoredPaths.sort()).toEqual(
        [path.join(projectRoot, '.git'), ignoredDir].sort(),
      );
    });

    it('should handle un-ignore patterns correctly', async () => {
      await createTestFile(
        '.gitignore',
        'ignored-dir/*\n!ignored-dir/keep.txt',
      );
      await createTestFile('ignored-dir/ignored.txt');
      await createTestFile('ignored-dir/keep.txt');

      const service = new FileDiscoveryService(projectRoot);
      const ignoredPaths = await service.getIgnoredPaths();

      expect(ignoredPaths).toContain(
        path.join(projectRoot, 'ignored-dir/ignored.txt'),
      );
      expect(ignoredPaths).not.toContain(
        path.join(projectRoot, 'ignored-dir/keep.txt'),
      );
      expect(ignoredPaths).not.toContain(path.join(projectRoot, 'ignored-dir'));
    });

    it('should respect FilterFilesOptions when provided', async () => {
      await createTestFile('.gitignore', 'ignored-by-git.txt');
      await createTestFile(BRAND_IGNORE_FILE_NAME, 'ignored-by-gemini.txt');
      await createTestFile('ignored-by-git.txt');
      await createTestFile('ignored-by-gemini.txt');

      const service = new FileDiscoveryService(projectRoot);

      const onlyGemini = await service.getIgnoredPaths({
        respectGitIgnore: false,
        respectBrandIgnore: true,
      });
      expect(onlyGemini).toContain(
        path.join(projectRoot, 'ignored-by-gemini.txt'),
      );
      expect(onlyGemini).not.toContain(
        path.join(projectRoot, 'ignored-by-git.txt'),
      );

      const onlyGit = await service.getIgnoredPaths({
        respectGitIgnore: true,
        respectBrandIgnore: false,
      });
      expect(onlyGit).toContain(path.join(projectRoot, 'ignored-by-git.txt'));
      expect(onlyGit).not.toContain(
        path.join(projectRoot, 'ignored-by-gemini.txt'),
      );
    });
  });
});

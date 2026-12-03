/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bfsFileSearch.ts の単体テスト。
// bfsFileSearch / bfsFileSearchSync は、指定ディレクトリから幅優先探索（BFS: breadth-first search）で
// 特定のファイル名を探し、見つかったパスの配列を返す（例: utils/pathCorrector.ts でパス補正に使う）。
// 検証する観点:
// - ルート直下・ネストした場所・複数箇所での発見、見つからない場合は空配列
// - ignoreDirs による除外、maxDirs（走査ディレクトリ数の上限）による打ち切り
// - FileDiscoveryService を渡したときの .gitignore / ブランド用 ignore ファイルの尊重
// 実際の一時ディレクトリ（os.tmpdir 配下）にファイルを作って検証する。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { bfsFileSearch, bfsFileSearchSync } from './bfsFileSearch.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { BRAND_IGNORE_FILE_NAME } from '../config/constants.js';

describe('bfsFileSearch', () => {
  let testRootDir: string;

  // 【補足】テスト用ヘルパー: 一時ルート配下に空ディレクトリ / 内容付きファイルを作り、そのフルパスを返す。
  async function createEmptyDir(...pathSegments: string[]) {
    const fullPath = path.join(testRootDir, ...pathSegments);
    await fsPromises.mkdir(fullPath, { recursive: true });
    return fullPath;
  }

  async function createTestFile(content: string, ...pathSegments: string[]) {
    const fullPath = path.join(testRootDir, ...pathSegments);
    await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
    await fsPromises.writeFile(fullPath, content);
    return fullPath;
  }

  beforeEach(async () => {
    testRootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'bfs-file-search-test-'),
    );
  });

  afterEach(async () => {
    await fsPromises.rm(testRootDir, { recursive: true, force: true });
  });

  it('should find a file in the root directory', async () => {
    const targetFilePath = await createTestFile('content', 'target.txt');
    const result = await bfsFileSearch(testRootDir, { fileName: 'target.txt' });
    expect(result).toEqual([targetFilePath]);
  });

  it('should find a file in a nested directory', async () => {
    const targetFilePath = await createTestFile(
      'content',
      'a',
      'b',
      'target.txt',
    );
    const result = await bfsFileSearch(testRootDir, { fileName: 'target.txt' });
    expect(result).toEqual([targetFilePath]);
  });

  it('should find multiple files with the same name', async () => {
    const targetFilePath1 = await createTestFile('content1', 'a', 'target.txt');
    const targetFilePath2 = await createTestFile('content2', 'b', 'target.txt');
    const result = await bfsFileSearch(testRootDir, { fileName: 'target.txt' });
    result.sort();
    expect(result).toEqual([targetFilePath1, targetFilePath2].sort());
  });

  it('should return an empty array if no file is found', async () => {
    await createTestFile('content', 'other.txt');
    const result = await bfsFileSearch(testRootDir, { fileName: 'target.txt' });
    expect(result).toEqual([]);
  });

  it('should ignore directories specified in ignoreDirs', async () => {
    await createTestFile('content', 'ignored', 'target.txt');
    const targetFilePath = await createTestFile(
      'content',
      'not-ignored',
      'target.txt',
    );
    const result = await bfsFileSearch(testRootDir, {
      fileName: 'target.txt',
      ignoreDirs: ['ignored'],
    });
    expect(result).toEqual([targetFilePath]);
  });

  // 【補足】maxDirs は「走査するディレクトリ数」の上限。ルート→a→b→c と 4 つ目で見つかる場合、
  // 上限 3 では見つからず、上限 4 なら見つかる（次のテスト）ことで境界を確認する。
  it('should respect the maxDirs limit and not find the file', async () => {
    await createTestFile('content', 'a', 'b', 'c', 'target.txt');
    const result = await bfsFileSearch(testRootDir, {
      fileName: 'target.txt',
      maxDirs: 3,
    });
    expect(result).toEqual([]);
  });

  it('should respect the maxDirs limit and find the file', async () => {
    const targetFilePath = await createTestFile(
      'content',
      'a',
      'b',
      'c',
      'target.txt',
    );
    const result = await bfsFileSearch(testRootDir, {
      fileName: 'target.txt',
      maxDirs: 4,
    });
    expect(result).toEqual([targetFilePath]);
  });

  // 【補足】FileDiscoveryService（ignore ルールを解釈するサービス）と組み合わせたときの除外挙動を検証する。
  // fileFilteringOptions の respectGitIgnore / respectBrandIgnore で、どの ignore ファイルを尊重するか切り替える。
  describe('with FileDiscoveryService', () => {
    let projectRoot: string;

    beforeEach(async () => {
      projectRoot = await createEmptyDir('project');
    });

    // 【補足】.git ディレクトリを作ってプロジェクトを Git リポジトリに見せ、.gitignore の node_modules/ が除外されることを確認する。
    it('should ignore gitignored files', async () => {
      await createEmptyDir('project', '.git');
      await createTestFile('node_modules/', 'project', '.gitignore');
      await createTestFile('content', 'project', 'node_modules', 'target.txt');
      const targetFilePath = await createTestFile(
        'content',
        'project',
        'not-ignored',
        'target.txt',
      );

      const fileService = new FileDiscoveryService(projectRoot);
      const result = await bfsFileSearch(projectRoot, {
        fileName: 'target.txt',
        fileService,
        fileFilteringOptions: {
          respectGitIgnore: true,
          respectBrandIgnore: true,
          customIgnoreFilePaths: [],
        },
      });

      expect(result).toEqual([targetFilePath]);
    });

    // 【補足】ブランド用 ignore ファイル（BRAND_IGNORE_FILE_NAME。テスト名は旧来の geminiignore のまま）の除外が効くことを確認する。
    it('should ignore geminiignored files', async () => {
      await createTestFile('node_modules/', 'project', BRAND_IGNORE_FILE_NAME);
      await createTestFile('content', 'project', 'node_modules', 'target.txt');
      const targetFilePath = await createTestFile(
        'content',
        'project',
        'not-ignored',
        'target.txt',
      );

      const fileService = new FileDiscoveryService(projectRoot);
      const result = await bfsFileSearch(projectRoot, {
        fileName: 'target.txt',
        fileService,
        fileFilteringOptions: {
          respectGitIgnore: false,
          respectBrandIgnore: true,
          customIgnoreFilePaths: [],
        },
      });

      expect(result).toEqual([targetFilePath]);
    });

    // 【補足】両方のフラグを false にすると、ignore 対象も含めてすべて見つかることを確認する。
    it('should not ignore files if respect flags are false', async () => {
      await createEmptyDir('project', '.git');
      await createTestFile('node_modules/', 'project', '.gitignore');
      const target1 = await createTestFile(
        'content',
        'project',
        'node_modules',
        'target.txt',
      );
      const target2 = await createTestFile(
        'content',
        'project',
        'not-ignored',
        'target.txt',
      );

      const fileService = new FileDiscoveryService(projectRoot);
      const result = await bfsFileSearch(projectRoot, {
        fileName: 'target.txt',
        fileService,
        fileFilteringOptions: {
          respectGitIgnore: false,
          respectBrandIgnore: false,
          customIgnoreFilePaths: [],
        },
      });

      expect(result.sort()).toEqual([target1, target2].sort());
    });
  });

  it('should find all files in a complex directory structure', async () => {
    // Create a complex directory structure to test correctness at scale
    // without flaky performance checks.
    // （日本語）大きめのディレクトリ構造を作り、規模が大きくても正しく動くことを確認する。
    // 実行時間による（不安定になりがちな）性能チェックはしない。
    const numDirs = 50;
    const numFilesPerDir = 2;
    const numTargetDirs = 10;

    // 【補足】ディレクトリ作成を Promise.all でまとめて並列実行し、テスト準備を高速化している。
    const dirCreationPromises: Array<Promise<unknown>> = [];
    for (let i = 0; i < numDirs; i++) {
      dirCreationPromises.push(createEmptyDir(`dir${i}`));
      dirCreationPromises.push(createEmptyDir(`dir${i}`, 'subdir1'));
      dirCreationPromises.push(createEmptyDir(`dir${i}`, 'subdir2'));
      dirCreationPromises.push(createEmptyDir(`dir${i}`, 'subdir1', 'deep'));
    }
    await Promise.all(dirCreationPromises);

    const fileCreationPromises: Array<Promise<string>> = [];
    for (let i = 0; i < numTargetDirs; i++) {
      // Add target files in some directories
      // いくつかのディレクトリに対象ファイルを置く
      fileCreationPromises.push(
        createTestFile('content', `dir${i}`, 'GEMINI.md'),
      );
      fileCreationPromises.push(
        createTestFile('content', `dir${i}`, 'subdir1', 'GEMINI.md'),
      );
    }
    const expectedFiles = await Promise.all(fileCreationPromises);

    const result = await bfsFileSearch(testRootDir, {
      fileName: 'GEMINI.md',
      // Provide a generous maxDirs limit to ensure it doesn't prematurely stop
      // in this large test case. Total dirs created is 200.
      // （日本語）この大きなテストケースで途中打ち切りにならないよう、maxDirs を余裕のある値にする。作成するディレクトリは合計 200 個。
      maxDirs: 250,
    });

    // Verify we found the exact files we created
    // 作成したファイルがちょうどすべて見つかったことを確認する
    expect(result.length).toBe(numTargetDirs * numFilesPerDir);
    expect(result.sort()).toEqual(expectedFiles.sort());
  });
});

// 【補足】同期版 bfsFileSearchSync のテスト。非同期版と同じ観点（発見・maxDirs・ignoreDirs・FileDiscoveryService）を確認する。
// テストの準備は非同期ヘルパーで行うので it 自体は async だが、検証対象の呼び出しは await しない同期呼び出し。
describe('bfsFileSearchSync', () => {
  let testRootDir: string;

  async function createEmptyDir(...pathSegments: string[]) {
    const fullPath = path.join(testRootDir, ...pathSegments);
    await fsPromises.mkdir(fullPath, { recursive: true });
    return fullPath;
  }

  async function createTestFile(content: string, ...pathSegments: string[]) {
    const fullPath = path.join(testRootDir, ...pathSegments);
    await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
    await fsPromises.writeFile(fullPath, content);
    return fullPath;
  }

  beforeEach(async () => {
    testRootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'bfs-file-search-sync-test-'),
    );
  });

  afterEach(async () => {
    await fsPromises.rm(testRootDir, { recursive: true, force: true });
  });

  it('should find a file in the root directory synchronously', async () => {
    const targetFilePath = await createTestFile('content', 'target.txt');
    const result = bfsFileSearchSync(testRootDir, { fileName: 'target.txt' });
    expect(result).toEqual([targetFilePath]);
  });

  it('should find a file in a nested directory synchronously', async () => {
    const targetFilePath = await createTestFile(
      'content',
      'a',
      'b',
      'target.txt',
    );
    const result = bfsFileSearchSync(testRootDir, { fileName: 'target.txt' });
    expect(result).toEqual([targetFilePath]);
  });

  it('should respect the maxDirs limit and not find the file synchronously', async () => {
    await createTestFile('content', 'a', 'b', 'c', 'target.txt');
    const result = bfsFileSearchSync(testRootDir, {
      fileName: 'target.txt',
      maxDirs: 3,
    });
    expect(result).toEqual([]);
  });

  it('should ignore directories synchronously', async () => {
    await createTestFile('content', 'ignored', 'target.txt');
    const targetFilePath = await createTestFile(
      'content',
      'not-ignored',
      'target.txt',
    );
    const result = bfsFileSearchSync(testRootDir, {
      fileName: 'target.txt',
      ignoreDirs: ['ignored'],
    });
    expect(result).toEqual([targetFilePath]);
  });

  it('should work with FileDiscoveryService synchronously', async () => {
    const projectRoot = await createEmptyDir('project');
    await createEmptyDir('project', '.git');
    await createTestFile('node_modules/', 'project', '.gitignore');
    await createTestFile('content', 'project', 'node_modules', 'target.txt');
    const targetFilePath = await createTestFile(
      'content',
      'project',
      'not-ignored',
      'target.txt',
    );

    const fileService = new FileDiscoveryService(projectRoot);
    const result = bfsFileSearchSync(projectRoot, {
      fileName: 'target.txt',
      fileService,
      fileFilteringOptions: {
        respectGitIgnore: true,
        respectBrandIgnore: true,
        customIgnoreFilePaths: [],
      },
    });

    expect(result).toEqual([targetFilePath]);
  });
});

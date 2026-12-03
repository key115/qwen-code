/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FileDiscoveryService（fileDiscoveryService.ts）の単体テスト。
// このサービスは .gitignore と .qwenignore 系（.qwenignore / .agentignore / .aiignore / 設定で指定した
// 独自ファイル）を読み込み、glob・read_many_files・@ファイル参照などのツールが対象ファイルを選ぶ際に
// 「無視すべきファイル」を除外するために使われる。
// 実ファイルシステム上に一時プロジェクトを作り、モックなしで実際のパターン判定の効果を確認する。
// 注意点: .gitignore は .git ディレクトリがある（git リポジトリである）場合だけ読み込まれる。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileDiscoveryService } from './fileDiscoveryService.js';

describe('FileDiscoveryService', () => {
  let testRootDir: string;
  let projectRoot: string;

  // 【補足】プロジェクト配下に（必要なら親ディレクトリも作って）テスト用ファイルを作るヘルパー。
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

  // 【補足】コンストラクタでどの ignore ファイルが読み込まれるかの検証。
  describe('initialization', () => {
    it('should initialize git ignore parser by default in a git repo', async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'node_modules/');

      const service = new FileDiscoveryService(projectRoot);
      // Let's check the effect of the parser instead of mocking it. （パーサーをモックせず、パーサーの効果そのものを確認する）
      expect(service.shouldGitIgnoreFile('node_modules/foo.js')).toBe(true);
      expect(service.shouldGitIgnoreFile('src/foo.js')).toBe(false);
    });

    it('should not load git repo patterns when not in a git repo', async () => {
      // No .git directory （.git ディレクトリなし）
      await createTestFile('.gitignore', 'node_modules/');
      const service = new FileDiscoveryService(projectRoot);

      // .gitignore is not loaded in non-git repos （git リポジトリでなければ .gitignore は読み込まれない）
      expect(service.shouldGitIgnoreFile('node_modules/foo.js')).toBe(false);
    });

    // 【補足】.qwenignore は git と無関係に読み込まれ、どの ignore ファイルが該当したかを表示用に取得できること。
    it('should load .qwenignore patterns even when not in a git repo', async () => {
      await createTestFile('.qwenignore', 'secrets.txt');
      const service = new FileDiscoveryService(projectRoot);

      expect(service.shouldQwenIgnoreFile('secrets.txt')).toBe(true);
      expect(service.getQwenIgnoreFileDisplayForPath('secrets.txt')).toBe(
        '.qwenignore',
      );
      expect(service.shouldQwenIgnoreFile('src/index.js')).toBe(false);
    });

    // 【補足】既定では他の AI ツール向けの ignore ファイル（.agentignore / .aiignore）も尊重する。
    it('should load .agentignore and .aiignore patterns', async () => {
      await createTestFile('.agentignore', 'agent-secret.txt');
      await createTestFile('.aiignore', 'ai-secret.txt');
      const service = new FileDiscoveryService(projectRoot);

      expect(service.shouldQwenIgnoreFile('agent-secret.txt')).toBe(true);
      expect(service.getQwenIgnoreFileDisplayForPath('agent-secret.txt')).toBe(
        '.agentignore',
      );
      expect(service.shouldQwenIgnoreFile('ai-secret.txt')).toBe(true);
      expect(service.getQwenIgnoreFileDisplayForPath('ai-secret.txt')).toBe(
        '.aiignore',
      );
      expect(service.shouldQwenIgnoreFile('src/index.js')).toBe(false);
    });

    // 【補足】独自の ignore ファイル名を設定すると、既定の .agentignore / .aiignore の代わりにそれが使われる
    // （.qwenignore は常に読み込まれる）。そのため agent-secret.txt は除外されなくなる。
    it('should load configured custom qwen ignore file patterns', async () => {
      await createTestFile('.cursorignore', 'cursor-secret.txt');
      await createTestFile('.agentignore', 'agent-secret.txt');
      const service = new FileDiscoveryService(projectRoot, ['.cursorignore']);

      expect(service.getQwenIgnoreFileNamesDisplay()).toBe(
        '.qwenignore, .cursorignore',
      );
      expect(service.shouldQwenIgnoreFile('cursor-secret.txt')).toBe(true);
      expect(service.getQwenIgnoreFileDisplayForPath('cursor-secret.txt')).toBe(
        '.cursorignore',
      );
      expect(service.shouldQwenIgnoreFile('agent-secret.txt')).toBe(false);
      expect(service.shouldQwenIgnoreFile('src/index.js')).toBe(false);
    });
  });

  // 【補足】filterFiles のオプション（respectGitIgnore / respectQwenIgnore）で、どちらの ignore を
  // 適用するかを個別に切り替えられることの検証。既定では両方適用する。
  describe('filterFiles', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'node_modules/\n.git/\ndist');
      await createTestFile('.qwenignore', 'logs/');
    });

    it('should filter out git-ignored and qwen-ignored files by default', () => {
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
        respectQwenIgnore: true, // still respect this one （こちらは引き続き尊重する）
      });

      expect(filtered).toEqual(
        ['src/index.ts', 'node_modules/package/index.js', '.git/config'].map(
          (f) => path.join(projectRoot, f),
        ),
      );
    });

    it('should not filter files when respectQwenIgnore is false', () => {
      const files = [
        'src/index.ts',
        'node_modules/package/index.js',
        'logs/latest.log',
      ].map((f) => path.join(projectRoot, f));

      const service = new FileDiscoveryService(projectRoot);

      const filtered = service.filterFiles(files, {
        respectGitIgnore: true,
        respectQwenIgnore: false,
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

  // 【補足】絶対パスを渡しても、プロジェクトルートからの相対パスとして正しく判定されること。
  describe('shouldGitIgnoreFile & shouldQwenIgnoreFile', () => {
    beforeEach(async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'node_modules/');
      await createTestFile('.qwenignore', '*.log');
    });

    it('should return true for git-ignored files', () => {
      const service = new FileDiscoveryService(projectRoot);

      expect(
        service.shouldGitIgnoreFile(
          path.join(projectRoot, 'node_modules/package/index.js'),
        ),
      ).toBe(true);
    });

    it('should return false for non-git-ignored files', () => {
      const service = new FileDiscoveryService(projectRoot);

      expect(
        service.shouldGitIgnoreFile(path.join(projectRoot, 'src/index.ts')),
      ).toBe(false);
    });

    it('should return true for qwen-ignored files', () => {
      const service = new FileDiscoveryService(projectRoot);

      expect(
        service.shouldQwenIgnoreFile(path.join(projectRoot, 'debug.log')),
      ).toBe(true);
    });

    it('should return false for non-qwen-ignored files', () => {
      const service = new FileDiscoveryService(projectRoot);

      expect(
        service.shouldQwenIgnoreFile(path.join(projectRoot, 'src/index.ts')),
      ).toBe(false);
    });
  });

  // 【補足】相対パスのプロジェクトルートや、options に undefined を渡した場合（既定値が使われる）の検証。
  describe('edge cases', () => {
    it('should handle relative project root paths', async () => {
      await fs.mkdir(path.join(projectRoot, '.git'));
      await createTestFile('.gitignore', 'ignored.txt');
      const service = new FileDiscoveryService(
        path.relative(process.cwd(), projectRoot),
      );

      expect(
        service.shouldGitIgnoreFile(path.join(projectRoot, 'ignored.txt')),
      ).toBe(true);
      expect(
        service.shouldGitIgnoreFile(path.join(projectRoot, 'not-ignored.txt')),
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
});

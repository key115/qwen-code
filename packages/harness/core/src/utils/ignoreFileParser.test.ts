/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { IgnoreFileParser } from './ignoreFileParser.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { BRAND_IGNORE_FILE_NAME } from '../config/constants.js';

// 【補足】このファイルの役割: ignoreFileParser.ts の IgnoreFileParser クラスのテスト。
// IgnoreFileParser はプロジェクト固有の無視ファイル（BRAND_IGNORE_FILE_NAME、例: .qwenignore）を
// .gitignore と同じ書式で読み込み、あるパスをエージェントのファイル探索対象から外すかを判定する。
// services/fileDiscoveryService.ts から使われ、Read/Glob/Grep などのツールの対象ファイルに影響する。
// コンストラクタは「ファイル名（1 つまたは配列）」または「パターン配列（isPatterns = true）」を受け取る。

describe('IgnoreFileParser', () => {
  let projectRoot: string;

  // 【補足】プロジェクトルート配下に（必要なら親ディレクトリごと）テスト用ファイルを作る。
  async function createTestFile(filePath: string, content = '') {
    const fullPath = path.join(projectRoot, filePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content);
  }

  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ignore-file-test-'));
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】基本的な読み込み: 1 ファイルのパターンが効くこと、ファイルが無くても安全なこと。
  describe('Basic File Loading', () => {
    // 【補足】isIgnored の第 2 引数はそのパスがディレクトリかどうか。'/ignored_dir/' のような
    // 末尾スラッシュのパターンはディレクトリにのみ一致するので、この情報が必要になる。
    it('should identify paths ignored by a single ignore file', async () => {
      await createTestFile(
        BRAND_IGNORE_FILE_NAME,
        'ignored.txt\n/ignored_dir/',
      );
      const parser = new IgnoreFileParser(projectRoot, BRAND_IGNORE_FILE_NAME);

      expect(parser.isIgnored('ignored.txt', false)).toBe(true);
      expect(parser.isIgnored('ignored_dir/file.txt', false)).toBe(true);
      expect(parser.isIgnored('keep.txt', false)).toBe(false);
      expect(parser.isIgnored('ignored_dir', true)).toBe(true);
    });

    it('should handle missing or empty ignore files gracefully', () => {
      const parser = new IgnoreFileParser(projectRoot, 'nonexistent.ignore');
      expect(parser.isIgnored('any.txt', false)).toBe(false);
      expect(parser.hasPatterns()).toBe(false);
    });
  });

  // 【補足】複数の無視ファイルを渡したときの優先順位（配列の先頭ほど優先）を検証する。
  describe('Multiple Ignore File Priority', () => {
    const primary = 'primary.ignore';
    const secondary = 'secondary.ignore';

    it('should prioritize patterns from the first file in the input list', async () => {
      // First file un-ignores, second file ignores
      // 1 つ目のファイルは無視を解除し、2 つ目のファイルは無視する
      // 【補足】.gitignore と同様に「後から追加したパターンが勝つ」ため、実装は後ろのファイルから
      // 先に読み込み、先頭ファイルのパターンを最後に積む。結果、'!important.log' が '*.log' に勝つ。
      await createTestFile(primary, '!important.log');
      await createTestFile(secondary, '*.log');

      const parser = new IgnoreFileParser(projectRoot, [primary, secondary]);

      expect(parser.isIgnored('other.log', false)).toBe(true);
      expect(parser.isIgnored('important.log', false)).toBe(false);
    });

    it('should return existing ignore file paths in priority order', async () => {
      await createTestFile(primary, 'pattern');
      await createTestFile(secondary, 'pattern');

      const parser = new IgnoreFileParser(projectRoot, [primary, secondary]);
      const paths = parser.getIgnoreFilePaths();
      // Implementation returns in reverse order of processing (first file = highest priority = last processed)
      // 実装は処理順の逆順で返す（先頭ファイル＝最優先＝最後に処理される）
      // 【補足】【注意: 実装との差異】getIgnoreFilePaths() は入力配列を reverse() して返すので、
      // 実際の並びは「入力の逆順＝処理した順＝優先度の低い順」（secondary が先）。
      // テスト名の「優先順」や英語コメントの「処理順の逆順」とは食い違っている。
      expect(paths[0]).toBe(path.join(projectRoot, secondary));
      expect(paths[1]).toBe(path.join(projectRoot, primary));
    });
  });

  // 【補足】第 3 引数 isPatterns = true のとき、第 2 引数はファイル名ではなくパターンそのものとして扱う。
  // 設定ファイルなどから渡された無視パターンをファイル無しで適用するための経路。
  describe('Direct Pattern Input (isPatterns = true)', () => {
    it('should use raw patterns passed directly in the constructor', () => {
      const parser = new IgnoreFileParser(
        projectRoot,
        ['*.tmp', '!safe.tmp'],
        true,
      );

      expect(parser.isIgnored('temp.tmp', false)).toBe(true);
      expect(parser.isIgnored('safe.tmp', false)).toBe(false);
    });

    it('should return provided patterns via getPatterns()', () => {
      const patterns = ['*.a', '*.b'];
      const parser = new IgnoreFileParser(projectRoot, patterns, true);
      expect(parser.getPatterns()).toEqual(patterns);
    });
  });
});

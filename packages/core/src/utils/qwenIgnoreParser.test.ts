/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  formatQwenIgnoreFileNames,
  getQwenIgnoreFileNames,
  normalizeQwenCustomIgnoreFileNames,
  QwenIgnoreParser,
} from './qwenIgnoreParser.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

// 【補足】このファイルの役割: qwenIgnoreParser.ts（QwenIgnoreParser クラスと ignore ファイル名ユーティリティ）の単体テスト。
// `.qwenignore` や互換ファイル（`.agentignore` / `.aiignore`、設定で `.cursorignore` 等に変更可）に書いた
// gitignore 構文のパターンで、エージェントに見せないファイルが正しく判定されるかを検証する。
// モックは使わず、各テストごとに OS の一時ディレクトリへ実ファイルを作って本物のファイル読み込みで確かめる。
// 本番では services/fileDiscoveryService.ts や tools/ripGrep.ts がこの判定でファイルを除外するため、
// ここが壊れると秘密ファイルが LLM に読まれる・逆に必要なファイルが見えなくなる、といった影響が出る。

describe('QwenIgnoreParser', () => {
  let projectRoot: string;

  // 【補足】projectRoot 配下に（必要なら親ディレクトリごと）テスト用ファイルを作るヘルパー。
  async function createTestFile(filePath: string, content = '') {
    const fullPath = path.join(projectRoot, filePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content);
  }

  // 【補足】テストごとに新しい一時ディレクトリ（mkdtemp）をプロジェクトルートとし、afterEach で丸ごと削除する。
  // テスト間でファイルが残って結果に影響しないようにするため。
  beforeEach(async () => {
    projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwenignore-test-'));
  });

  afterEach(async () => {
    await fs.rm(projectRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('when .qwenignore exists', () => {
    beforeEach(async () => {
      await createTestFile(
        '.qwenignore',
        'ignored.txt\n# A comment\n/ignored_dir/\n',
      );
      await createTestFile('ignored.txt', 'ignored');
      await createTestFile('not_ignored.txt', 'not ignored');
      await createTestFile(
        path.join('ignored_dir', 'file.txt'),
        'in ignored dir',
      );
      await createTestFile(
        path.join('subdir', 'not_ignored.txt'),
        'not ignored',
      );
    });

    // 【補足】基本動作: '#' 行はコメントとして無視され、パターンだけが getPatterns() に残ること、
    // ファイル名指定とディレクトリ指定（'/ignored_dir/'）の両方が効くこと、
    // getIgnoreFileNameForPath() で「どの ignore ファイルが原因で除外されたか」が分かることを確認する。
    it('should ignore files specified in .qwenignore', () => {
      const parser = new QwenIgnoreParser(projectRoot);
      expect(parser.getPatterns()).toEqual(['ignored.txt', '/ignored_dir/']);
      expect(parser.isIgnored('ignored.txt')).toBe(true);
      expect(parser.getIgnoreFileNameForPath('ignored.txt')).toBe(
        '.qwenignore',
      );
      expect(parser.isIgnored('not_ignored.txt')).toBe(false);
      expect(parser.getIgnoreFileNameForPath('not_ignored.txt')).toBe(
        undefined,
      );
      expect(parser.isIgnored(path.join('ignored_dir', 'file.txt'))).toBe(true);
      expect(parser.isIgnored(path.join('subdir', 'not_ignored.txt'))).toBe(
        false,
      );
    });

    // 【補足】'..secret.log' のように '..' で始まるファイル名を、親ディレクトリ参照（'../'）と誤認して
    // 判定対象外にしてしまわないことを確認する。
    it('should still evaluate files whose names start with two dots', async () => {
      await createTestFile('.qwenignore', '..secret.log');

      const parser = new QwenIgnoreParser(projectRoot);

      expect(parser.isIgnored('..secret.log')).toBe(true);
    });

    // 【補足】一方で、本当にプロジェクトルートの外（'../..secret.log'）を指すパスは判定対象外（false）。
    it('should not evaluate paths outside the project root', () => {
      const parser = new QwenIgnoreParser(projectRoot);

      expect(parser.isIgnored(path.join('..', '..secret.log'))).toBe(false);
    });
  });

  // 【補足】他の AI ツール向けの互換 ignore ファイル（既定: .agentignore / .aiignore）も読み込まれ、
  // それぞれのファイル由来のパターンとして記録されることを確認する。
  describe('when compatibility agent ignore files exist', () => {
    beforeEach(async () => {
      await createTestFile('.agentignore', 'agent-secret.txt\n');
      await createTestFile('.aiignore', 'ai-secret.txt\n');
      await createTestFile('agent-secret.txt', 'agent secret');
      await createTestFile('ai-secret.txt', 'ai secret');
      await createTestFile('visible.txt', 'visible');
    });

    it('should ignore files specified in .agentignore and .aiignore', () => {
      const parser = new QwenIgnoreParser(projectRoot);
      expect(parser.getPatterns()).toEqual([
        'agent-secret.txt',
        'ai-secret.txt',
      ]);
      expect(parser.isIgnored('agent-secret.txt')).toBe(true);
      expect(parser.getIgnoreFileNameForPath('agent-secret.txt')).toBe(
        '.agentignore',
      );
      expect(parser.isIgnored('ai-secret.txt')).toBe(true);
      expect(parser.getIgnoreFileNameForPath('ai-secret.txt')).toBe(
        '.aiignore',
      );
      expect(parser.isIgnored('visible.txt')).toBe(false);
    });
  });

  describe('when compatibility ignore files contain negations', () => {
    beforeEach(async () => {
      await createTestFile('.qwenignore', 'secrets/**\n');
      await createTestFile('.agentignore', '!secrets/**\n');
      await createTestFile(path.join('secrets', 'token.txt'), 'secret');
    });

    // 【補足】優先順位の確認: 互換ファイル側の否定パターン（'!secrets/**'）で、.qwenignore が除外した
    // ファイルを再び見えるようにはできない。.qwenignore を最優先にすることで、他ツール用の設定によって
    // 秘密ファイルの除外が意図せず解除されるのを防ぐ。
    it('should not let custom ignore negations unignore .qwenignore matches', () => {
      const parser = new QwenIgnoreParser(projectRoot);

      expect(parser.isIgnored(path.join('secrets', 'token.txt'))).toBe(true);
      expect(
        parser.getIgnoreFileNameForPath(path.join('secrets', 'token.txt')),
      ).toBe('.qwenignore');
    });
  });

  describe('when custom ignore files are configured', () => {
    beforeEach(async () => {
      await createTestFile('.cursorignore', 'cursor-secret.txt\n');
      await createTestFile('.agentignore', 'agent-secret.txt\n');
      await createTestFile('cursor-secret.txt', 'cursor secret');
      await createTestFile('agent-secret.txt', 'agent secret');
      await createTestFile('visible.txt', 'visible');
    });

    // 【補足】コンストラクタ第 2 引数で互換ファイル名を指定すると既定（.agentignore / .aiignore）を置き換える。
    // .qwenignore は常に含まれる。そのため .agentignore に書いた agent-secret.txt は除外されない。
    it('should use configured custom ignore files instead of defaults', () => {
      const parser = new QwenIgnoreParser(projectRoot, ['.cursorignore']);

      expect(parser.getIgnoreFileNames()).toEqual([
        '.qwenignore',
        '.cursorignore',
      ]);
      expect(parser.getPatterns()).toEqual(['cursor-secret.txt']);
      expect(parser.isIgnored('cursor-secret.txt')).toBe(true);
      expect(parser.getIgnoreFileNameForPath('cursor-secret.txt')).toBe(
        '.cursorignore',
      );
      expect(parser.isIgnored('agent-secret.txt')).toBe(false);
      expect(parser.isIgnored('visible.txt')).toBe(false);
    });
  });

  describe('custom ignore file name normalization', () => {
    // 【補足】設定値の正規化: 前後空白の除去、重複除去、'\' → '/' への変換を行い、
    // .qwenignore 自身・空文字・絶対パス・'..' を含むパス・NUL 文字入りは除外する。
    // プロジェクト外のファイルを ignore 定義として読ませない（パストラバーサル対策）ための検証。
    it('should keep safe relative ignore files and skip unsafe paths', () => {
      expect(
        normalizeQwenCustomIgnoreFileNames([
          ' .cursorignore ',
          '.cursorignore',
          'nested\\.ignore',
          '.qwenignore',
          '',
          '/absolute',
          '../escape',
          'nested/../escape',
          'bad\0file',
        ]),
      ).toEqual(['.cursorignore', 'nested/.ignore']);
    });

    it('should include .qwenignore plus default custom ignore files by default', () => {
      expect(getQwenIgnoreFileNames()).toEqual([
        '.qwenignore',
        '.agentignore',
        '.aiignore',
      ]);
    });

    it('should keep .qwenignore when custom ignore files are empty', () => {
      expect(getQwenIgnoreFileNames([])).toEqual(['.qwenignore']);
    });

    it('should format ignore file names for user-facing messages', () => {
      expect(formatQwenIgnoreFileNames(['.cursorignore'])).toBe(
        '.qwenignore, .cursorignore',
      );
    });
  });

  describe('when no supported ignore file exists', () => {
    it('should not load any patterns and not ignore any files', () => {
      const parser = new QwenIgnoreParser(projectRoot);
      expect(parser.getPatterns()).toEqual([]);
      expect(parser.isIgnored('any_file.txt')).toBe(false);
    });
  });

  // These files use gitignore syntax, so they inherit gitignore whitespace
  // rules — see the matching suite in gitIgnoreParser.test.ts.
  // これらのファイルは gitignore 構文を使うので、gitignore の空白ルールもそのまま引き継ぐ —
  // gitIgnoreParser.test.ts の対応するテスト群を参照。
  // 【補足】gitignore では行頭の空白はパターンの一部として残り、'#' もパターン途中（空白の後）なら
  // コメントにならない。Windows 改行（CRLF）の末尾 '\r' だけは取り除く。
  describe('pattern whitespace', () => {
    it('keeps leading whitespace and strips only a trailing CR', async () => {
      await createTestFile(
        '.qwenignore',
        ' leading.txt\r\n  #hash.txt\r\n# real comment\r\n',
      );
      const parser = new QwenIgnoreParser(projectRoot);

      // `getPatterns()` is public and feeds FileDiscoveryService, so the
      // stored text is asserted as well as the match result.
      // `getPatterns()` は公開メソッドで FileDiscoveryService に渡されるため、マッチ結果だけでなく
      // 保持されているパターン文字列そのものも検証する。
      expect(parser.getPatterns()).toEqual([' leading.txt', '  #hash.txt']);
      expect(parser.isIgnored(' leading.txt')).toBe(true);
      expect(parser.isIgnored('leading.txt')).toBe(false);
    });
  });
});

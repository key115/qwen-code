/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

// 【補足】このファイルの役割: envprep/index.ts の findPreparedGitPath() のテスト。
// findPreparedGitPath() は Windows 用に自動ダウンロード・展開した Portable Git
// （<設定ディレクトリ>/bin/git）が完全な状態かを検証し、使えるなら bash.exe の絶対パスを返す。
// 呼び出し元は utils/windowsPaths.ts（シェル実行時の bash 解決）など。
// ここでは実ファイルを一時ディレクトリ（os.tmpdir() 配下）に作り、
// 「未インストール」「正常」「中身が空の壊れたファイル」の 3 パターンを確認する。

// 【補足】vi.mock はモジュールの差し替え（Java の Mockito で static を差し替えるイメージ）。
// vitest が import より前に巻き上げ（hoist）て実行する。importOriginal で本物を取り出し、
// execFileSync だけを空文字を返すモックに置き換えて、テスト中に外部コマンドが走らないようにする。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: vi.fn(() => ''),
  };
});

// 【補足】実行 OS に関係なく Windows 用の分岐を通すため、プラットフォーム判定を常に 'windows' にする。
// （findPreparedGitPath は Windows 以外では即 '' を返すので、これが無いと Linux/macOS の CI で検証できない）
vi.mock('../platform.js', () => ({
  getPlatform: vi.fn(() => 'windows'),
}));

// 【補足】ユーザーのホームや ~/.qwen を汚さないよう、パス解決を一時ディレクトリに向ける。
// getConfigHomeDir は各テストの beforeEach で個別の一時ディレクトリに差し替える。
vi.mock('../paths.js', () => ({
  homedir: vi.fn(() => os.tmpdir()),
  getConfigHomeDir: vi.fn(() => path.join(os.tmpdir(), '.qwen')),
}));

// 【補足】ログ出力（ファイル書き込みなど）の副作用を消すためのモック。
vi.mock('../runLogger.js', () => ({
  runLogger: {
    debug: vi.fn(),
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { findPreparedGitPath } from './index.js';
import { CRITICAL_GIT_FILES } from './types.js';
import { getConfigHomeDir } from '../paths.js';

describe('findPreparedGitPath', () => {
  let configDir: string;
  let gitDir: string;

  // 【補足】テストごとに新しい一時ディレクトリを作り、設定ディレクトリとして使わせる。
  // findPreparedGitPath は <configDir>/bin/git を Portable Git の置き場所として見る。
  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-git-test-'));
    gitDir = path.join(configDir, 'bin', 'git');
    vi.mocked(getConfigHomeDir).mockReturnValue(configDir);
    vi.mocked(execFileSync).mockReturnValue('');
  });

  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】何もインストールされていなければ '' を返す（呼び出し側はシステムの Git Bash 等を探しに行く）。
  it('returns empty string when no installation exists', () => {
    expect(findPreparedGitPath()).toBe('');
  });

  // 【補足】CRITICAL_GIT_FILES（bash.exe・msys DLL・git.exe など必須ファイル）が全部あり中身も空でなければ、
  // 「強い検証（strong validation）」に合格したとみなし bin/bash.exe のパスを返すことを確認する。
  it('returns bash path when installation passes strong validation', () => {
    for (const relPath of CRITICAL_GIT_FILES) {
      const fullPath = path.join(gitDir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, 'fake');
    }

    expect(findPreparedGitPath()).toBe(path.join(gitDir, 'bin', 'bash.exe'));
  });

  // 【補足】ファイルは存在しても 0 バイト（展開途中で中断した等の壊れた状態）なら不合格にすること。
  // これが無いと壊れた bash.exe を実行しようとして、シェルツールが原因不明の失敗をする。
  it('returns empty string for empty critical files', () => {
    for (const relPath of CRITICAL_GIT_FILES) {
      const fullPath = path.join(gitDir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, '');
    }

    expect(findPreparedGitPath()).toBe('');
  });
});

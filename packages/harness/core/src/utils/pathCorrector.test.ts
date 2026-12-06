/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pathCorrector.ts の correctPath() の単体テスト。
// correctPath は LLM が指定した不完全なファイルパス（例: 'file.txt' だけ）を、ワークスペース内を
// 幅優先探索（bfsFileSearchSync）して実在する絶対パスへ補正する。見つからない／複数候補があれば失敗を返す。
// 戻り値は success で判別するユニオン型（判別可能なユニオン / discriminated union）で、
// `if (result.success)` の中では correctedPath に、else では error に型安全にアクセスできる。
// 【補足】現時点の packages 配下に correctPath のテスト以外の呼び出し元は見当たらない。
// テストは OS の一時ディレクトリに実ファイルを作成して行い、afterEach で削除する。
//
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Config } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { correctPath } from './pathCorrector.js';

describe('pathCorrector', () => {
  let tempDir: string;
  let rootDir: string;
  let otherWorkspaceDir: string;
  let mockConfig: Config;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'path-corrector-test-'));
    rootDir = path.join(tempDir, 'root');
    otherWorkspaceDir = path.join(tempDir, 'other');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(otherWorkspaceDir, { recursive: true });

    // 【補足】Config は巨大なクラスなので、correctPath が使うメソッドだけを持つ偽オブジェクトを作り、
    // `as unknown as Config` で型を合わせている。ワークスペースは rootDir と otherWorkspaceDir の 2 つ。
    mockConfig = {
      getTargetDir: () => rootDir,
      getWorkspaceContext: () =>
        createMockWorkspaceContext(rootDir, [otherWorkspaceDir]),
      getFileService: () => new FileDiscoveryService(rootDir),
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectBrandIgnore: true,
      }),
    } as unknown as Config;
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 【補足】ターゲットディレクトリ直下に一意に存在するファイルは、その絶対パスに補正される。
  it('should correct a relative path if it is unambiguous in the target dir', () => {
    const testFile = 'unique.txt';
    fs.writeFileSync(path.join(rootDir, testFile), 'content');

    const result = correctPath(testFile, mockConfig);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.correctedPath).toBe(path.join(rootDir, testFile));
    }
  });

  // 【補足】ファイル名だけでも、別のワークスペースディレクトリのサブフォルダ内に一意に存在すれば見つけ出せる。
  it('should correct a partial relative path if it is unambiguous in another workspace dir', () => {
    const subDir = path.join(otherWorkspaceDir, 'sub');
    fs.mkdirSync(subDir);
    const testFile = 'file.txt';
    const fullPath = path.join(subDir, testFile);
    fs.writeFileSync(fullPath, 'content');

    const result = correctPath(testFile, mockConfig);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.correctedPath).toBe(fullPath);
    }
  });

  // 【補足】どこにも存在しない場合はエラー。else 側の expect.fail は「成功してしまった」ケースを確実に失敗させるため。
  it('should return an error for a relative path that does not exist', () => {
    const result = correctPath('nonexistent.txt', mockConfig);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(
        /File not found for 'nonexistent.txt' and path is not absolute./,
      );
    } else {
      expect.fail('Expected path correction to fail.');
    }
  });

  // 【補足】同名ファイルが複数のディレクトリにある場合は、誤ったファイルを操作しないよう「曖昧（ambiguous）」として失敗させる。
  it('should return an error for an ambiguous path', () => {
    const ambiguousFile = 'component.ts';
    const subDir1 = path.join(rootDir, 'module1');
    const subDir2 = path.join(otherWorkspaceDir, 'module2');
    fs.mkdirSync(subDir1, { recursive: true });
    fs.mkdirSync(subDir2, { recursive: true });
    fs.writeFileSync(path.join(subDir1, ambiguousFile), 'content 1');
    fs.writeFileSync(path.join(subDir2, ambiguousFile), 'content 2');

    const result = correctPath(ambiguousFile, mockConfig);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toMatch(
        /The file path 'component.ts' is ambiguous and matches multiple files./,
      );
    } else {
      expect.fail('Expected path correction to fail.');
    }
  });
});

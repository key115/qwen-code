/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import { StandardFileSystemService } from './fileSystemService.js';

// 【補足】このファイルの役割: fileSystemService.ts の StandardFileSystemService
// （FileSystemService インターフェースの標準実装）の単体テスト。
// StandardFileSystemService は packages/harness/core/src/config/config.ts で生成され、
// ツール（ファイル読み書き系）が実ファイルにアクセスするときの窓口になる。
// IDE 連携などで別実装に差し替えられる前提のため、標準実装が
// 「UTF-8 で fs.readFile / fs.writeFile をそのまま呼ぶだけ」であることをここで固定する。

// 【補足】vi.mock でモジュール全体をモック化し、実ディスクに触れずに
// 呼び出し引数だけを検証する（Java の Mockito で static をモックするイメージ）。
// 【推測】'fs/promises' と 'node:fs/promises' は vitest 上で同じモジュールに解決されるため、
// 実装側の import 'node:fs/promises' にもこのモックが効く。
vi.mock('fs/promises');

describe('StandardFileSystemService', () => {
  let fileSystem: StandardFileSystemService;

  // 【補足】各テスト前にモックの呼び出し履歴・戻り値設定をリセットし、テスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.resetAllMocks();
    fileSystem = new StandardFileSystemService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】readTextFile: 'utf-8' 指定で読み、文字列をそのまま返すこと、
  // および fs のエラーを握りつぶさず呼び出し元へ伝播することを確認する。
  describe('readTextFile', () => {
    it('should read file content using fs', async () => {
      const testContent = 'Hello, World!';
      vi.mocked(fs.readFile).mockResolvedValue(testContent);

      const result = await fileSystem.readTextFile('/test/file.txt');

      expect(fs.readFile).toHaveBeenCalledWith('/test/file.txt', 'utf-8');
      expect(result).toBe(testContent);
    });

    // 【補足】ENOENT 等を呼び出し元（ツール側）が判定できるよう、例外がそのまま投げ直されることを確認。
    it('should propagate fs.readFile errors', async () => {
      const error = new Error('ENOENT: File not found');
      vi.mocked(fs.readFile).mockRejectedValue(error);

      await expect(fileSystem.readTextFile('/test/file.txt')).rejects.toThrow(
        'ENOENT: File not found',
      );
    });
  });

  // 【補足】writeTextFile: パス・内容・'utf-8' の 3 引数で fs.writeFile が呼ばれることを確認する。
  describe('writeTextFile', () => {
    it('should write file content using fs', async () => {
      vi.mocked(fs.writeFile).mockResolvedValue();

      await fileSystem.writeTextFile('/test/file.txt', 'Hello, World!');

      expect(fs.writeFile).toHaveBeenCalledWith(
        '/test/file.txt',
        'Hello, World!',
        'utf-8',
      );
    });
  });
});

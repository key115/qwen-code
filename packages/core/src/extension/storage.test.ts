/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ExtensionStorage } from './storage.js';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import {
  EXTENSION_SETTINGS_FILENAME,
  EXTENSIONS_CONFIG_FILENAME,
} from './variables.js';
import { Storage } from '../config/storage.js';

// 【補足】このファイルの役割: packages/core/src/extension/storage.ts の ExtensionStorage の単体テスト。
// 拡張機能ごとのディレクトリ・設定ファイル・環境変数ファイルのパス計算と、一時ディレクトリ作成（createTmpDir）を検証する。
// ExtensionStorage は extensionManager.ts / extensionSettings.ts / claude-converter.ts 等から使われる。

// 【補足】モックの意図:
// - node:os を自動モックし、homedir()/tmpdir() の戻り値をテストで固定する（実際のホームディレクトリに依存しない）。
// - node:fs は実モジュールを基本としつつ promises.mkdtemp だけ vi.fn() に差し替え、実際に一時ディレクトリを作らない。
// - ../config/storage.js（Storage クラス）を自動モックし、拡張機能ディレクトリの位置を '/mock/home/.qwen/extensions' に固定する。
vi.mock('node:os');
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    promises: {
      ...actual.promises,
      mkdtemp: vi.fn(),
    },
  };
});
vi.mock('../config/storage.js');

describe('ExtensionStorage', () => {
  const mockHomeDir = '/mock/home';
  const extensionName = 'test-extension';
  let storage: ExtensionStorage;

  // 【補足】各テスト前に、モック化した Storage のインスタンスメソッドと静的メソッド getUserExtensionsDir の
  // 戻り値を設定してから ExtensionStorage を生成する。afterEach の restoreAllMocks でモック状態を元に戻す。
  beforeEach(() => {
    vi.mocked(os.homedir).mockReturnValue(mockHomeDir);
    vi.mocked(Storage).mockImplementation(
      () =>
        ({
          getExtensionsDir: () => path.join(mockHomeDir, '.qwen', 'extensions'),
        }) as any, // eslint-disable-line @typescript-eslint/no-explicit-any
    );
    vi.mocked(Storage.getUserExtensionsDir).mockReturnValue(
      path.join(mockHomeDir, '.qwen', 'extensions'),
    );
    storage = new ExtensionStorage(extensionName);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】以下 4 つは、各パスが「ユーザー拡張機能ディレクトリ/<拡張名>/<ファイル名>」の規則どおりに組み立てられるかを検証する。
  it('should return the correct extension directory', () => {
    const expectedDir = path.join(
      mockHomeDir,
      '.qwen',
      'extensions',
      extensionName,
    );
    expect(storage.getExtensionDir()).toBe(expectedDir);
  });

  it('should return the correct config path', () => {
    const expectedPath = path.join(
      mockHomeDir,
      '.qwen',
      'extensions',
      extensionName,
      EXTENSIONS_CONFIG_FILENAME, // EXTENSIONS_CONFIG_FILENAME （拡張機能の設定ファイル名の定数）
    );
    expect(storage.getConfigPath()).toBe(expectedPath);
  });

  it('should return the correct env file path', () => {
    const expectedPath = path.join(
      mockHomeDir,
      '.qwen',
      'extensions',
      extensionName,
      EXTENSION_SETTINGS_FILENAME, // EXTENSION_SETTINGS_FILENAME （拡張機能の環境変数ファイル名の定数）
    );
    expect(storage.getEnvFilePath()).toBe(expectedPath);
  });

  it('should return the correct user extensions directory', () => {
    const expectedDir = path.join(mockHomeDir, '.qwen', 'extensions');
    expect(ExtensionStorage.getUserExtensionsDir()).toBe(expectedDir);
  });

  // 【補足】createTmpDir() が `<tmpdir>/qwen-extension` を接頭辞として mkdtemp を呼び、その戻り値（実際のディレクトリ名）を返すこと。
  it('should create a temporary directory', async () => {
    const mockTmpDir = '/tmp/qwen-extension-123';
    vi.mocked(fs.promises.mkdtemp).mockResolvedValue(mockTmpDir);
    vi.mocked(os.tmpdir).mockReturnValue('/tmp');

    const result = await ExtensionStorage.createTmpDir();

    expect(fs.promises.mkdtemp).toHaveBeenCalledWith(
      path.join('/tmp', 'qwen-extension'),
    );
    expect(result).toBe(mockTmpDir);
  });
});

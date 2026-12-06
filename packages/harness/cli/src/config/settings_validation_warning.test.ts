/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { loadSettings } from '../test-utils/resolveSettings.js';
// 【補足】このファイルの役割: 設定ファイルの内容が不正なときの扱いを検証するテスト。
// - スキーマ上未知のキー（例: カスタムテーマの DiffModified）→ 例外にせず警告として errors に記録
// - JSON として不正 / オブジェクトでない（配列など）→ 致命的エラー（例外）
// fs・os・@qwen-code/core（Storage のパス、homedir）・trustedFolders をモックし、
// 実際のホームディレクトリやディスクに依存せず loadSettings を実行する。
// 下の `/// <reference types=...>` は vitest のグローバル API の型を読み込む三重スラッシュ指令。
/// <reference types="vitest/globals" />

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as fs from 'node:fs';

const mockCoreEvents = vi.hoisted(() => ({
  emitFeedback: vi.fn(),
  emitConsoleLog: vi.fn(),
  emitOutput: vi.fn(),
  emitModelChanged: vi.fn(),
  emitModelInfoChanged: vi.fn(),
  drainBacklogs: vi.fn(),
}));

const mockIsWorkspaceTrusted = vi.hoisted(() =>
  vi.fn().mockReturnValue({ isTrusted: true, source: 'file' }),
);

// 【補足】Storage を継承した匿名クラスで、グローバル/ワークスペースの設定ファイルパスを
// /mock 配下の固定値に差し替える。`static override` は親の静的メソッドの上書き
// （Java では static メソッドはオーバーライドできないが、TS/JS ではクラスもオブジェクトなので可能）。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    coreEvents: mockCoreEvents,
    homedir: () => '/mock/home/user',
    Storage: class extends actual.Storage {
      static override getGlobalSettingsPath = () =>
        `/mock/home/user/${actual.CONFIG_DIR}/settings.json`;
      override getWorkspaceSettingsPath = () =>
        `/mock/workspace/${actual.CONFIG_DIR}/settings.json`;
      static override getGlobalConfigDir = () =>
        `/mock/home/user/${actual.CONFIG_DIR}`;
    },
  };
});

vi.mock('./trustedFolders.js', () => ({
  isWorkspaceTrusted: mockIsWorkspaceTrusted,
  loadTrustedFolders: vi.fn().mockReturnValue({
    isPathTrusted: vi.fn().mockReturnValue(true),
    user: { config: {} },
    errors: [],
  }),
  isFolderTrustEnabled: vi.fn().mockReturnValue(false),
  TrustLevel: {
    TRUST_FOLDER: 'TRUST_FOLDER',
    TRUST_PARENT: 'TRUST_PARENT',
    DO_NOT_TRUST: 'DO_NOT_TRUST',
  },
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => '/mock/home/user',
    platform: () => 'linux',
    totalmem: () => 16 * 1024 * 1024 * 1024,
  };
});

vi.mock('fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof fs>();
  return {
    ...actualFs,
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    renameSync: vi.fn(),
    realpathSync: (p: string) => p,
  };
});

// Import loadSettings after all mocks are defined
// すべてのモックを定義した後で loadSettings を読み込む。
import {
  USER_SETTINGS_PATH,
  type LoadedSettings,
  resetSettingsCacheForTesting,
} from './settings.js';

const MOCK_WORKSPACE_DIR = '/mock/workspace';

describe('Settings Validation Warning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetSettingsCacheForTesting();
    (fs.readFileSync as Mock).mockReturnValue('{}');
    (fs.existsSync as Mock).mockReturnValue(false);
  });

  // skip: 现存失败
  // 【補足】（訳: スキップ理由 = 現在失敗している）未知キーを含む設定は例外にせず、
  // errors に "Unrecognized key(s)" の警告を残すべき、という期待を記したテスト。
  it.skip('should emit a warning and NOT throw when settings are invalid', () => {
    (fs.existsSync as Mock).mockImplementation(
      (p: string) => p === USER_SETTINGS_PATH,
    );

    const invalidSettingsContent = {
      ui: {
        customThemes: {
          terafox: {
            name: 'terafox',
            type: 'custom',
            DiffModified: '#ffffff', // Invalid key （無効なキー）
          },
        },
      },
    };

    (fs.readFileSync as Mock).mockImplementation((p: string) => {
      if (p === USER_SETTINGS_PATH)
        return JSON.stringify(invalidSettingsContent);
      return '{}';
    });

    // Should NOT throw
    // 例外を投げない想定。
    let settings: LoadedSettings | undefined;
    expect(() => {
      settings = loadSettings(MOCK_WORKSPACE_DIR);
    }).not.toThrow();

    // Should have recorded a warning in the settings object
    // 設定オブジェクトに警告が記録される想定。
    expect(
      settings?.errors.some((e) =>
        e.message.includes("Unrecognized key(s) in object: 'DiffModified'"),
      ),
    ).toBe(true);
  });

  // 【補足】JSON としては正しいがトップレベルが配列（'[]'）の場合は、設定として解釈できないため
  // 致命的エラーで止める。黙って空設定扱いにするとユーザーの設定が無視されたことに気付けない。
  it('should throw a fatal error when settings file is not a valid JSON object', () => {
    (fs.existsSync as Mock).mockImplementation(
      (p: string) => p === USER_SETTINGS_PATH,
    );

    (fs.readFileSync as Mock).mockImplementation((p: string) => {
      if (p === USER_SETTINGS_PATH) return '[]';
      return '{}';
    });

    expect(() => {
      loadSettings(MOCK_WORKSPACE_DIR);
    }).toThrow();
  });

  // 【補足】構文的に不正な JSON（末尾カンマ）も致命的エラーになることを確認する。
  it('should throw a fatal error when settings file contains invalid JSON', () => {
    (fs.existsSync as Mock).mockImplementation(
      (p: string) => p === USER_SETTINGS_PATH,
    );

    (fs.readFileSync as Mock).mockImplementation((p: string) => {
      if (p === USER_SETTINGS_PATH) return '{ "invalid": "json", }'; // Trailing comma is invalid in standard JSON （標準の JSON では末尾のカンマは無効。）
      return '{}';
    });

    expect(() => {
      loadSettings(MOCK_WORKSPACE_DIR);
    }).toThrow();
  });
});

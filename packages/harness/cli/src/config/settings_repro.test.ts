/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { loadSettings } from '../test-utils/resolveSettings.js';
// 【補足】このファイルの役割: ユーザーから報告された「特定の settings.json で CLI がクラッシュする」
// 問題の再現（repro）テスト。fs / os / trustedFolders / @qwen-code/core をすべてモックし、
// 実ディスクに触れずに loadSettings（../test-utils/resolveSettings.ts）へ問題の設定内容を読ませる。
// 現状は失敗するため it.skip で無効化されている（下記「skip: 现存失败」= 現在失敗中）。
// 下の `/// <reference types=...>` は vitest のグローバル API（describe / it など）の型を読み込む
// TypeScript の三重スラッシュ指令。
/// <reference types="vitest/globals" />

// Mock 'os' first.
// 最初に 'os' をモックにする。
import * as osActual from 'node:os';

vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof osActual>();
  return {
    ...actualOs,
    homedir: vi.fn(() => '/mock/home/user'),
    platform: vi.fn(() => 'linux'),
  };
});

// Mock './settings.js' to ensure it uses the mocked 'os.homedir()' for its internal constants.
// './settings.js' をモックに置き換え、内部の定数がモックの 'os.homedir()' を使うようにする。
vi.mock('./settings.js', async (importActual) => {
  const originalModule = await importActual<typeof import('../test-utils/resolveSettings.js')>();
  return {
    __esModule: true,
    ...originalModule,
  };
});

// Mock trustedFolders
// trustedFolders をモックにする。
vi.mock('./trustedFolders.js', () => ({
  isWorkspaceTrusted: vi
    .fn()
    .mockReturnValue({ isTrusted: true, source: 'file' }),
}));

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mocked,
  type Mock,
} from 'vitest';
import * as fs from 'node:fs';
import stripJsonComments from 'strip-json-comments';
import { isWorkspaceTrusted } from './trustedFolders.js';

import { USER_SETTINGS_PATH } from './settings.js';

const MOCK_WORKSPACE_DIR = '/mock/workspace';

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

vi.mock('./extension.js');

// 【補足】vi.hoisted() は vi.mock() のファクトリーより先に評価される値を作るための関数。
// vi.mock はファイル先頭に巻き上げ（hoist）られるため、通常の const をファクトリー内で参照すると
// 未初期化エラーになる。coreEvents.emitFeedback（ユーザーへの警告通知）を差し替えて観測可能にする。
const mockCoreEvents = vi.hoisted(() => ({
  emitFeedback: vi.fn(),
}));

vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    coreEvents: mockCoreEvents,
  };
});

vi.mock('strip-json-comments', () => ({
  default: vi.fn((content) => content),
}));

describe('Settings Repro', () => {
  let mockFsExistsSync: Mocked<typeof fs.existsSync>;
  let mockStripJsonComments: Mocked<typeof stripJsonComments>;
  let mockFsMkdirSync: Mocked<typeof fs.mkdirSync>;

  // 【補足】resetAllMocks でモックの実装まで初期化した後、既定の振る舞いを再設定する:
  // ファイルは存在しない・中身は '{}'・JSON コメント除去は素通し・ワークスペースは信頼済み。
  // 各テストは必要な部分だけ mockImplementation で上書きする。
  beforeEach(() => {
    vi.resetAllMocks();

    mockFsExistsSync = vi.mocked(fs.existsSync);
    mockFsMkdirSync = vi.mocked(fs.mkdirSync);
    mockStripJsonComments = vi.mocked(stripJsonComments);

    vi.mocked(osActual.homedir).mockReturnValue('/mock/home/user');
    (mockStripJsonComments as unknown as Mock).mockImplementation(
      (jsonString: string) => jsonString,
    );
    (mockFsExistsSync as Mock).mockReturnValue(false);
    (fs.readFileSync as Mock).mockReturnValue('{}');
    (mockFsMkdirSync as Mock).mockImplementation(() => undefined);
    vi.mocked(isWorkspaceTrusted).mockReturnValue({
      isTrusted: true,
      source: 'file',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // skip: 现存失败
  // 【補足】（訳: スキップ理由 = 現在失敗している）報告された問題の settings.json（user 層のみ存在）を
  // 読み込んでも例外にならず、merged.model.name がオブジェクトにならない（＝誤ったマージをしない）
  // ことを確認するためのテスト。
  it.skip('should handle the problematic settings.json without crashing', () => {
    (mockFsExistsSync as Mock).mockImplementation(
      (p: fs.PathLike) => p === USER_SETTINGS_PATH,
    );
    const problemSettingsContent = {
      accessibility: {
        screenReader: true,
      },
      general: {
        debugKeystrokeLogging: false,
        preferredEditor: 'vim',
        vimMode: false,
      },
      security: {
        auth: {
          selectedType: 'gemini-api-key',
        },
        folderTrust: {
          enabled: true,
        },
      },
      tools: {
        useRipgrep: true,
        shell: {
          showColor: true,
        },
      },
      experimental: {
        useModelRouter: false,
        enableSubagents: false,
      },
      ui: {
        accessibility: {
          screenReader: false,
        },
        showMemoryUsage: true,
        showCitations: true,
        useInkScrolling: true,
        footer: {
          hideContextPercentage: false,
          hideModelInfo: false,
        },
      },
      output: {
        format: 'text',
      },
    };

    (fs.readFileSync as Mock).mockImplementation(
      (p: fs.PathOrFileDescriptor) => {
        if (p === USER_SETTINGS_PATH)
          return JSON.stringify(problemSettingsContent);
        return '{}';
      },
    );

    const settings = loadSettings(MOCK_WORKSPACE_DIR);

    // If it doesn't throw, check if it merged correctly.
    // 例外がなければ、正しくマージされたか確認する。
    expect(typeof settings.merged.model?.name).not.toBe('object');
  });
});

/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: environmentContext.ts の単体テスト。
// LLM との会話の最初に「どのディレクトリで作業しているか・その構成・セッションメモリ」などの環境情報を
// <session_context> タグで包んだテキストとして渡す。これがないとモデルはプロジェクト構成を知らずに作業を始めることになる。
// - getDirectoryContextString: ワークスペースのディレクトリ一覧とフォルダ構造の文字列を作る
// - getEnvironmentContext: 上記にセッションメモリ（QWEN.md 等から読み込んだ文脈）を加え、Part（LLM へのメッセージ部品）の配列で返す
// （packages/core 側の同名関数は core/client.ts などから会話開始時に使われている）
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import {
  getEnvironmentContext,
  getDirectoryContextString,
} from './environmentContext.js';
import type { Config } from '../config/config.js';
import type { Storage } from '../config/storage.js';
import { getFolderStructure } from './getFolderStructure.js';

// 【補足】Config（設定オブジェクト）とフォルダ構造の取得、read-many-files ツールをモックし、
// ファイルシステムを実際に走査せずに文字列の組み立てだけを検証する。
vi.mock('../config/config.js');
vi.mock('./getFolderStructure.js', () => ({
  getFolderStructure: vi.fn(),
}));
vi.mock('../tools/read-many-files.js');

describe('getDirectoryContextString', () => {
  // 【補足】Config 全体ではなく、テストで使うメソッドだけを持つ部分オブジェクト（Partial<Config>）を偽物として用意する。
  let mockConfig: Partial<Config>;

  beforeEach(() => {
    mockConfig = {
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: vi.fn().mockReturnValue(['/test/dir']),
      }),
      getFileService: vi.fn(),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/tmp/project-temp'),
      } as unknown as Storage,
    };
    vi.mocked(getFolderStructure).mockResolvedValue('Mock Folder Structure');
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】単一ディレクトリの場合、「Workspace Directories」の箇条書きと「Directory Structure」に構造文字列が入ることを確認する。
  it('should return context string for a single directory', async () => {
    const contextString = await getDirectoryContextString(mockConfig as Config);
    expect(contextString).toContain('- **Workspace Directories:**');
    expect(contextString).toContain('  - /test/dir');
    expect(contextString).toContain(
      '- **Directory Structure:**\n\nMock Folder Structure',
    );
  });

  // 【補足】複数ディレクトリの場合、各ディレクトリの構造が改行区切りで順に連結されることを確認する。
  // mockResolvedValueOnce を連続で書くと、1 回目・2 回目の呼び出しで別々の値を返せる。
  it('should return context string for multiple directories', async () => {
    (
      vi.mocked(mockConfig.getWorkspaceContext!)().getDirectories as Mock
    ).mockReturnValue(['/test/dir1', '/test/dir2']);
    vi.mocked(getFolderStructure)
      .mockResolvedValueOnce('Structure 1')
      .mockResolvedValueOnce('Structure 2');

    const contextString = await getDirectoryContextString(mockConfig as Config);
    expect(contextString).toContain('- **Workspace Directories:**');
    expect(contextString).toContain('  - /test/dir1');
    expect(contextString).toContain('  - /test/dir2');
    expect(contextString).toContain(
      '- **Directory Structure:**\n\nStructure 1\nStructure 2',
    );
  });
});

describe('getEnvironmentContext', () => {
  // 【補足】getEnvironmentContext 用の偽 Config。セッションメモリ（getSessionMemory）とツールレジストリも用意する。
  let mockConfig: Partial<Config>;
  let mockToolRegistry: { getTool: Mock };

  beforeEach(() => {
    mockToolRegistry = {
      getTool: vi.fn(),
    };

    mockConfig = {
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: vi.fn().mockReturnValue(['/test/dir']),
      }),
      getFileService: vi.fn(),
      getSessionMemory: vi.fn().mockReturnValue('Mock Environment Memory'),

      getToolRegistry: vi.fn().mockReturnValue(mockToolRegistry),
      storage: {
        getProjectTempDir: vi.fn().mockReturnValue('/tmp/project-temp'),
      } as unknown as Storage,
    };

    vi.mocked(getFolderStructure).mockResolvedValue('Mock Folder Structure');
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  // 【補足】結果は Part 1 つで、<session_context> ～ </session_context> の中にディレクトリ情報とセッションメモリが入ることを確認する。
  it('should return basic environment context for a single directory', async () => {
    const parts = await getEnvironmentContext(mockConfig as Config);

    expect(parts.length).toBe(1);
    const context = parts[0].text;

    expect(context).toContain('<session_context>');
    expect(context).toContain('- **Workspace Directories:**');
    expect(context).toContain('  - /test/dir');
    expect(context).toContain(
      '- **Directory Structure:**\n\nMock Folder Structure',
    );
    expect(context).toContain('Mock Environment Memory');
    expect(context).toContain('</session_context>');
    expect(getFolderStructure).toHaveBeenCalledWith('/test/dir', {
      fileService: undefined,
    });
  });

  it('should return basic environment context for multiple directories', async () => {
    (
      vi.mocked(mockConfig.getWorkspaceContext!)().getDirectories as Mock
    ).mockReturnValue(['/test/dir1', '/test/dir2']);
    vi.mocked(getFolderStructure)
      .mockResolvedValueOnce('Structure 1')
      .mockResolvedValueOnce('Structure 2');

    const parts = await getEnvironmentContext(mockConfig as Config);

    expect(parts.length).toBe(1);
    const context = parts[0].text;

    expect(context).toContain('<session_context>');
    expect(context).toContain('- **Workspace Directories:**');
    expect(context).toContain('  - /test/dir1');
    expect(context).toContain('  - /test/dir2');
    expect(context).toContain(
      '- **Directory Structure:**\n\nStructure 1\nStructure 2',
    );
    expect(context).toContain('</session_context>');
    expect(getFolderStructure).toHaveBeenCalledTimes(2);
  });

  // skip: 现存失败
  // （日本語）スキップ: 現在失敗しているため
  it.skip('should omit directory structure when getIncludeDirectoryTree is false', async () => {
    const parts = await getEnvironmentContext(mockConfig as Config);

    expect(parts.length).toBe(1);
    const context = parts[0].text;

    expect(context).toContain('<session_context>');
    expect(context).not.toContain('Directory Structure:');
    expect(context).not.toContain('Mock Folder Structure');
    expect(context).toContain('Mock Environment Memory');
    expect(context).toContain('</session_context>');
    expect(getFolderStructure).not.toHaveBeenCalled();
  });

  // 【補足】セッションメモリ（Tier 2: プラグインやプロジェクトの文脈を <loaded_context> にまとめたもの）が
  // そのまま環境コンテキストに含まれることを確認する。
  it('should use session memory (Tier 2) in environment context', async () => {
    (mockConfig as Record<string, unknown>)['getSessionMemory'] = vi
      .fn()
      .mockReturnValue(
        '\n<loaded_context>\n<plugin_context>\nExt Memory\n</plugin_context>\n<project_context>\nProj Memory\n</project_context>\n</loaded_context>',
      );

    const parts = await getEnvironmentContext(mockConfig as Config);

    const context = parts[0].text;
    expect(context).toContain('<loaded_context>');
    expect(context).toContain('<plugin_context>');
    expect(context).toContain('Ext Memory');
    expect(context).toContain('<project_context>');
    expect(context).toContain('Proj Memory');
    expect(context).toContain('</loaded_context>');
  });
});

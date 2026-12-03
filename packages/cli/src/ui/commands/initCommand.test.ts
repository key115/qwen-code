/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /init コマンド（initCommand.ts）の単体テスト。
// /init はプロジェクトのルートにコンテキストファイル QWEN.md（モデルに毎回読ませるプロジェクト説明）を作るコマンド。
// 動作: 1. 既に中身のある QWEN.md があれば上書き確認（confirm_action）を返す
//       2. 無い／空／上書き確認済みなら空ファイルを作り、プロジェクトを分析して QWEN.md を埋めるよう
//          モデルに依頼するプロンプトを返す（submit_prompt）
// ファイル操作は fs モックで置き換え、実際にはディスクへ書かない。
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import React from 'react';
import { initCommand } from './initCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { type CommandContext } from './types.js';

// Mock the 'fs' module with both named and default exports to avoid breaking default import sites
// 名前付き export と default export の両方を持つ形で 'fs' モジュールをモックし、default import している箇所を壊さないようにする
// 【補足】`import * as fs from 'fs'` と `import fs from 'fs'` のどちらで読み込まれても同じモック関数が使われるよう、
// default プロパティにも同じ関数を入れている。
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const existsSync = vi.fn();
  const writeFileSync = vi.fn();
  const readFileSync = vi.fn();
  return {
    ...actual,
    existsSync,
    writeFileSync,
    readFileSync,
    default: {
      ...(actual as unknown as Record<string, unknown>),
      existsSync,
      writeFileSync,
      readFileSync,
    },
  } as unknown as typeof import('fs');
});

describe('initCommand', () => {
  let mockContext: CommandContext;
  const targetDir = '/test/dir';
  const DEFAULT_CONTEXT_FILENAME = 'QWEN.md';
  const memoryFilePath = path.join(targetDir, DEFAULT_CONTEXT_FILENAME);

  beforeEach(() => {
    // Create a fresh mock context for each test
    // テストごとに新しいモックのコンテキストを作る
    mockContext = createMockCommandContext({
      services: {
        config: {
          getTargetDir: () => targetDir,
        },
      },
    });
  });

  afterEach(() => {
    // Clear all mocks after each test
    // 各テストの後にすべてのモックをクリアする
    vi.clearAllMocks();
  });

  // 【補足】既存の QWEN.md に中身があれば、すぐ書き込まずに上書き確認を求めること。
  it(`should ask for confirmation if ${DEFAULT_CONTEXT_FILENAME} already exists and is non-empty`, async () => {
    // Arrange: Simulate that the file exists
    // 準備: ファイルが存在する状態を模す
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.spyOn(fs, 'readFileSync').mockReturnValue('# Existing content');

    // Act: Run the command's action
    // 実行: コマンドのアクションを実行する
    const result = await initCommand.action!(mockContext, '');

    // Assert: Check for the correct confirmation request
    // 検証: 正しい確認要求が返ること
    expect(result).toEqual(
      expect.objectContaining({
        type: 'confirm_action',
        prompt: expect.anything(), // React element, not a string （文字列ではなく React 要素）
        originalInvocation: expect.anything(),
      }),
    );
    // Assert: Ensure no file was written yet
    // 検証: まだファイルが書き込まれていないこと
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });

  // 【補足】確認プロンプト（React 要素）の生成に失敗した場合は、既存ファイルを上書きせずエラーを返すこと。
  // React.createElement を一度だけ例外を投げるように差し替えて再現している。
  it(`should preserve ${DEFAULT_CONTEXT_FILENAME} if the confirmation prompt cannot be built`, async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.spyOn(fs, 'readFileSync').mockReturnValue('# Existing content');
    vi.spyOn(React, 'createElement').mockImplementationOnce(() => {
      throw new Error('prompt unavailable');
    });

    const result = await initCommand.action!(mockContext, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: `Unexpected error preparing ${DEFAULT_CONTEXT_FILENAME}: prompt unavailable`,
    });
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });

  // 【補足】ファイルが無ければ空の QWEN.md を作り、案内を表示し、分析用プロンプトを送信すること。
  it(`should create ${DEFAULT_CONTEXT_FILENAME} and submit a prompt if it does not exist`, async () => {
    // Arrange: Simulate that the file does not exist
    // 準備: ファイルが存在しない状態を模す
    vi.mocked(fs.existsSync).mockReturnValue(false);

    // Act: Run the command's action
    // 実行: コマンドのアクションを実行する
    const result = await initCommand.action!(mockContext, '');

    // Assert: Check that writeFileSync was called correctly
    // 検証: writeFileSync が正しく呼ばれたこと
    expect(fs.writeFileSync).toHaveBeenCalledWith(memoryFilePath, '', 'utf8');

    // Assert: Check that an informational message was added to the UI
    // 検証: UI に案内メッセージが追加されたこと
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: 'info',
        text: `Empty ${DEFAULT_CONTEXT_FILENAME} created. Now analyzing the project to populate it.`,
      },
      expect.any(Number),
    );

    // Assert: Check that the correct prompt is submitted
    // 検証: 正しいプロンプトが送信されること
    expect(result).toEqual(
      expect.objectContaining({
        type: 'submit_prompt',
        content: expect.stringContaining(
          'You are Qwen Code, an interactive CLI agent',
        ),
      }),
    );
  });

  // ファイルが存在しても中身が空白だけなら、確認なしで初期化を進めること。
  it(`should proceed to initialize when ${DEFAULT_CONTEXT_FILENAME} exists but is empty`, async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.spyOn(fs, 'readFileSync').mockReturnValue('   \n  ');

    const result = await initCommand.action!(mockContext, '');

    expect(fs.writeFileSync).toHaveBeenCalledWith(memoryFilePath, '', 'utf8');
    expect(result).toEqual(
      expect.objectContaining({
        type: 'submit_prompt',
      }),
    );
  });

  // 上書きが確認済み（overwriteConfirmed = true）なら、既存ファイルを空にして再生成すること。
  it(`should regenerate ${DEFAULT_CONTEXT_FILENAME} when overwrite is confirmed`, async () => {
    // Arrange: Simulate that the file exists and overwrite is confirmed
    // 準備: ファイルが存在し、上書きが確認済みの状態を模す
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.spyOn(fs, 'readFileSync').mockReturnValue('# Existing content');
    mockContext.overwriteConfirmed = true;

    // Act: Run the command's action
    // 実行: コマンドのアクションを実行する
    const result = await initCommand.action!(mockContext, '');

    // Assert: Check that writeFileSync was called correctly
    // 検証: writeFileSync が正しく呼ばれたこと
    expect(fs.writeFileSync).toHaveBeenCalledWith(memoryFilePath, '', 'utf8');

    // Assert: Check that an informational message was added to the UI
    // 検証: UI に案内メッセージが追加されたこと
    expect(mockContext.ui.addItem).toHaveBeenCalledWith(
      {
        type: 'info',
        text: `Empty ${DEFAULT_CONTEXT_FILENAME} created. Now analyzing the project to populate it.`,
      },
      expect.any(Number),
    );

    // Assert: Check that the correct prompt is submitted
    // 検証: 正しいプロンプトが送信されること
    expect(result).toEqual(
      expect.objectContaining({
        type: 'submit_prompt',
        content: expect.stringContaining(
          'You are Qwen Code, an interactive CLI agent',
        ),
      }),
    );
  });

  // Config が無い場合はエラーを返すこと。
  it('should return an error if config is not available', async () => {
    // Arrange: Create a context without config
    // 準備: Config を持たないコンテキストを作る
    const noConfigContext = createMockCommandContext();
    if (noConfigContext.services) {
      noConfigContext.services.config = null;
    }

    // Act: Run the command's action
    // 実行: コマンドのアクションを実行する
    const result = await initCommand.action!(noConfigContext, '');

    // Assert: Check for the correct error message
    // 検証: 正しいエラーメッセージが返ること
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Configuration not available.',
    });
  });
});

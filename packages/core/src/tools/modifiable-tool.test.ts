/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import type {
  ModifyContext,
  ModifiableDeclarativeTool,
} from './modifiable-tool.js';
import {
  modifyWithEditor,
  isModifiableDeclarativeTool,
} from './modifiable-tool.js';
import type { EditorType } from '../utils/editor.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import * as path from 'node:path';

// 【補足】このファイルの役割: modifiable-tool.ts の modifyWithEditor()（ツール実行前の確認画面で
// 「外部エディタで修正」を選んだときに、現在内容と提案内容を一時ファイルに書き出して差分エディタを開き、
// ユーザーが編集した結果からツール引数と差分を作り直す処理）と、
// isModifiableDeclarativeTool()（ツールがこの修正機能に対応しているかの型ガード）をテストする。
// 実運用では packages/core/src/core/coreToolScheduler.ts から呼ばれる。
// 一時ファイルの作成・削除・欠落時の扱い・エラー時の後始末を重点的に確認している。

// Mock dependencies
// 依存モジュールをモックする
// 【補足】openDiff（実際にエディタを起動する関数）と createPatchSmart（差分文字列を作る関数）をモック化。
// テストでエディタを本当に開かずに済み、どんな引数で差分生成が呼ばれたかを検証できる。
const mockOpenDiff = vi.hoisted(() => vi.fn());
const mockCreatePatchSmart = vi.hoisted(() => vi.fn());

vi.mock('../utils/editor.js', () => ({
  openDiff: mockOpenDiff,
}));

vi.mock('./diffOptions.js', () => ({
  createPatchSmart: mockCreatePatchSmart,
}));

// 【補足】modifyWithEditor が一時ファイルを置くディレクトリ（OS の一時ディレクトリ配下）。
const DIFF_DIR = path.join(os.tmpdir(), 'qwen-code-tool-modify-diffs');

interface TestParams {
  filePath: string;
  someOtherParam: string;
  modifiedContent?: string;
}

describe('modifyWithEditor', () => {
  let testProjectDir: string;
  let mockModifyContext: ModifyContext<TestParams>;
  let mockParams: TestParams;
  let currentContent: string;
  let proposedContent: string;
  let modifiedContent: string;
  let abortSignal: AbortSignal;

  // 【補足】テスト共通のヘルパー。runModify はエディタ種別 'vscode' で modifyWithEditor を呼ぶ。
  // expectPatchOf は差分生成が（ファイル名, 旧テキスト, 新テキスト, 'Current', 'Proposed'）で呼ばれたことを確認する。
  const runModify = () =>
    modifyWithEditor(
      mockParams,
      mockModifyContext,
      'vscode' as EditorType,
      abortSignal,
      vi.fn(),
    );
  const expectPatchOf = (oldText: string, newText: string) =>
    expect(mockCreatePatchSmart).toHaveBeenCalledWith(
      path.basename(mockParams.filePath),
      oldText,
      newText,
      'Current',
      'Proposed',
    );

  // 【補足】各テストの準備:
  // - 実ディスク上に一時プロジェクトディレクトリを作る（一時ファイル操作は本物の fs で行う）。
  // - ModifyContext（ツールごとに「対象ファイルパス」「現在内容」「提案内容」「更新後の引数の作り方」を
  //   提供するインターフェース）をモックで用意する。
  // - openDiff のモックは「ユーザーが新側ファイルを modifiedContent に編集して保存した」ことを模倣する。
  beforeEach(async () => {
    vi.resetAllMocks();

    testProjectDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'modifiable-tool-test-'),
    );
    abortSignal = new AbortController().signal;

    currentContent = 'original content\nline 2\nline 3';
    proposedContent = 'modified content\nline 2\nline 3';
    modifiedContent = 'user modified content\nline 2\nline 3\nnew line';
    mockParams = {
      filePath: path.join(testProjectDir, 'test.txt'),
      someOtherParam: 'value',
    };

    mockModifyContext = {
      getFilePath: vi.fn().mockReturnValue(mockParams.filePath),
      getCurrentContent: vi.fn().mockResolvedValue(currentContent),
      getProposedContent: vi.fn().mockResolvedValue(proposedContent),
      createUpdatedParams: vi
        .fn()
        .mockImplementation((oldContent, modifiedContent, originalParams) => ({
          ...originalParams,
          modifiedContent,
          oldContent,
        })),
    };

    mockOpenDiff.mockImplementation(async (_oldPath, newPath) => {
      await fsp.writeFile(newPath, modifiedContent, 'utf8');
    });

    mockCreatePatchSmart.mockReturnValue('mock diff content');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(testProjectDir, { recursive: true, force: true });
    await fsp.rm(DIFF_DIR, { recursive: true, force: true });
  });

  describe('successful modification', () => {
    // 【補足】正常系: 現在内容・提案内容の取得 → エディタ起動 → 編集結果から引数と差分を再生成 →
    // 一時ファイル削除、という一連の流れと戻り値の形を確認する。
    it('should successfully modify content with VSCode editor', async () => {
      const result = await runModify();

      expect(mockModifyContext.getCurrentContent).toHaveBeenCalledWith(
        mockParams,
      );
      expect(mockModifyContext.getProposedContent).toHaveBeenCalledWith(
        mockParams,
      );
      expect(mockModifyContext.getFilePath).toHaveBeenCalledWith(mockParams);

      expect(mockOpenDiff).toHaveBeenCalledOnce();
      const [oldFilePath, newFilePath] = mockOpenDiff.mock.calls[0];

      expect(mockModifyContext.createUpdatedParams).toHaveBeenCalledWith(
        currentContent,
        modifiedContent,
        mockParams,
      );

      expectPatchOf(currentContent, modifiedContent);

      // Check that temp files are deleted.
      // 一時ファイルが削除されていることを確認する。
      await expect(fsp.access(oldFilePath)).rejects.toThrow();
      await expect(fsp.access(newFilePath)).rejects.toThrow();

      expect(result).toEqual({
        updatedParams: {
          ...mockParams,
          modifiedContent,
          oldContent: currentContent,
        },
        updatedDiff: 'mock diff content',
      });
    });

    it('should create temp directory if it does not exist', async () => {
      await fsp.rm(DIFF_DIR, { recursive: true, force: true }).catch(() => {});

      await runModify();

      const stats = await fsp.stat(DIFF_DIR);
      expect(stats.isDirectory()).toBe(true);
    });

    // 【補足】既にディレクトリがあれば mkdirSync を呼ばない（existsSync で事前判定している）ことを確認。
    it('should not create temp directory if it already exists', async () => {
      await fsp.mkdir(DIFF_DIR, { recursive: true });

      const mkdirSpy = vi.spyOn(fs, 'mkdirSync');

      await runModify();

      expect(mkdirSpy).not.toHaveBeenCalled();
      mkdirSpy.mockRestore();
    });
  });

  // 【補足】エディタ操作中に一時ファイルが消された場合でも例外にせず、
  // 欠けた側を空文字列として扱って差分を作ることを確認する（旧側・新側それぞれ）。
  it('should handle missing old temp file gracefully', async () => {
    mockOpenDiff.mockImplementation(async (oldPath, newPath) => {
      await fsp.writeFile(newPath, modifiedContent, 'utf8');
      await fsp.unlink(oldPath);
    });

    const result = await runModify();

    expectPatchOf('', modifiedContent);

    expect(result.updatedParams).toBeDefined();
    expect(result.updatedDiff).toBe('mock diff content');
  });

  it('should handle missing new temp file gracefully', async () => {
    mockOpenDiff.mockImplementation(async (_oldPath, newPath) => {
      await fsp.unlink(newPath);
    });

    const result = await runModify();

    expectPatchOf(currentContent, '');

    expect(result.updatedParams).toBeDefined();
    expect(result.updatedDiff).toBe('mock diff content');
  });

  // 【補足】エディタ起動が失敗してもエラーは呼び出し元へ伝えつつ、finally 相当で一時ファイルを消すこと。
  // writeFileSync のスパイから書き出した 2 つのパス（旧・新）を取り出し、存在しないことを確認する。
  it('should clean up temp files even if editor fails', async () => {
    const editorError = new Error('Editor failed to open');
    mockOpenDiff.mockRejectedValue(editorError);

    const writeSpy = vi.spyOn(fs, 'writeFileSync');

    await expect(runModify()).rejects.toThrow('Editor failed to open');

    expect(writeSpy).toHaveBeenCalledTimes(2);
    const oldFilePath = writeSpy.mock.calls[0][0] as string;
    const newFilePath = writeSpy.mock.calls[1][0] as string;

    await expect(fsp.access(oldFilePath)).rejects.toThrow();
    await expect(fsp.access(newFilePath)).rejects.toThrow();

    writeSpy.mockRestore();
  });

  // 【補足】一時ファイル削除（unlinkSync）が失敗しても例外を外に出さないこと（後始末の失敗で本処理を壊さない）。
  it('should handle temp file cleanup errors gracefully', async () => {
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw new Error('Failed to delete file');
    });

    await runModify();

    expect(unlinkSpy).toHaveBeenCalledTimes(2);
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 一時ファイル名が「qwen-code-modify-<元ファイル名>-old/new-<数字>[.拡張子]」の形式で、
  // 拡張子の有無どちらでも正しく付くこと、置き場所が DIFF_DIR であることを確認する。
  // 拡張子を保つのはエディタのシンタックスハイライトのため【推測】。
  it.each([
    [
      'should create temp files with correct naming with extension',
      'test-file.txt',
      /qwen-code-modify-test-file-old-\d+\.txt$/,
      /qwen-code-modify-test-file-new-\d+\.txt$/,
    ],
    [
      'should create temp files with correct naming without extension',
      'test-file',
      /qwen-code-modify-test-file-old-\d+$/,
      /qwen-code-modify-test-file-new-\d+$/,
    ],
  ])('%s', async (_title, fileName, oldPattern, newPattern) => {
    const testFilePath = path.join(testProjectDir, 'subfolder', fileName);
    mockModifyContext.getFilePath = vi.fn().mockReturnValue(testFilePath);

    await runModify();

    expect(mockOpenDiff).toHaveBeenCalledOnce();
    const [oldFilePath, newFilePath] = mockOpenDiff.mock.calls[0];
    expect(oldFilePath).toMatch(oldPattern);
    expect(newFilePath).toMatch(newPattern);

    expect(path.dirname(oldFilePath)).toBe(DIFF_DIR);
    expect(path.dirname(newFilePath)).toBe(DIFF_DIR);
  });
});

// 【補足】isModifiableDeclarativeTool は getModifyContext メソッドの有無だけで判定する型ガード
// （TypeScript の構造的型付けでは instanceof ではなくメソッドの存在で判定することが多い）。
describe('isModifiableTool', () => {
  it('should return true for objects with getModifyContext method', () => {
    const mockTool = {
      name: 'test-tool',
      getModifyContext: vi.fn(),
    } as unknown as ModifiableDeclarativeTool<TestParams>;

    expect(isModifiableDeclarativeTool(mockTool)).toBe(true);
  });

  it('should return false for objects without getModifyContext method', () => {
    const mockTool = {
      name: 'test-tool',
    } as unknown as ModifiableDeclarativeTool<TestParams>;

    expect(isModifiableDeclarativeTool(mockTool)).toBe(false);
  });
});

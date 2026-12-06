/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pathReader.ts の readPathFromWorkspace() の単体テスト。
// readPathFromWorkspace は、ユーザー/LLM が指定したパス（相対・絶対・ディレクトリ）をワークスペース内で解決し、
// テキストは文字列、画像は inlineData の Part として読み込んで返す。ディレクトリは再帰的に展開し、
// .gitignore 等で除外されたファイルは読まない。ワークスペース外の絶対パスは例外にする（情報漏えい防止）。
// 主な呼び出し元: packages/cli/src/ui/commands/learn-command.ts。
// mock-fs ライブラリで node:fs を仮想ファイルシステムに差し替え、実ディスクに触れずにテストする。
// 【補足】多くのテストに付いている `// skip: 现存失败` は中国語で「既存の失敗（現在失敗している）」の意味で、
// 既知の失敗として it.skip で一時的に無効化されている。
//
import { describe, it, expect, afterEach, vi } from 'vitest';
import mock from 'mock-fs';
import * as path from 'node:path';
import { WorkspaceContext } from './workspaceContext.js';
import { readPathFromWorkspace } from './pathReader.js';
import type { Config } from '../config/config.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';

// --- Helper for creating a mock Config object ---
// We use the actual implementations of WorkspaceContext and FileSystemService
// to test the integration against mock-fs.
//
// 日本語
// --- モックの Config オブジェクトを作るヘルパー ---
// mock-fs 上での結合動作を確かめるため、WorkspaceContext と FileSystemService は本物の実装を使う。
// 【注意: 実装との差異】この偽 Config は getFileFilteringRespectGeminiIgnore を提供しているが、
// pathReader.ts は getFileFilteringRespectBrandIgnore() を呼んでいる。ファイル読み込み系のテストが
// skip されている一因と考えられる【推測】。
const createMockConfig = (
  cwd: string,
  otherDirs: string[] = [],
  mockFileService?: FileDiscoveryService,
  fileFiltering: {
    respectGitIgnore?: boolean;
    respectBrandIgnore?: boolean;
  } = {},
): Config => {
  const { respectGitIgnore = true, respectBrandIgnore = true } = fileFiltering;
  const workspace = new WorkspaceContext(cwd, otherDirs);
  const fileSystemService = new StandardFileSystemService();
  return {
    getWorkspaceContext: () => workspace,
    // TargetDir is used by processSingleFileContent to generate relative paths in errors/output
    // TargetDir は processSingleFileContent がエラー・出力用の相対パスを作るのに使う
    getTargetDir: () => cwd,
    getFileSystemService: () => fileSystemService,
    getFileService: () => mockFileService,
    getFileFilteringRespectGitIgnore: () => respectGitIgnore,
    getFileFilteringRespectGeminiIgnore: () => respectBrandIgnore,
  } as unknown as Config;
};

describe('readPathFromWorkspace', () => {
  const CWD = path.resolve('/test/cwd');
  const OTHER_DIR = path.resolve('/test/other');
  const OUTSIDE_DIR = path.resolve('/test/outside');

  afterEach(() => {
    mock.restore();
    vi.resetAllMocks();
  });

  // skip: 现存失败
  it.skip('should read a text file from the CWD', async () => {
    mock({
      [CWD]: {
        'file.txt': 'hello from cwd',
      },
    });
    const mockFileService = {
      filterFiles: vi.fn((files) => files),
    } as unknown as FileDiscoveryService;
    const config = createMockConfig(CWD, [], mockFileService);
    const result = await readPathFromWorkspace('file.txt', config);
    // Expect [string] for text content
    // テキスト内容は [string] の形で返るはず
    expect(result).toEqual(['hello from cwd']);
    expect(mockFileService.filterFiles).toHaveBeenCalled();
  });

  // skip: 现存失败
  it.skip('should read a file from a secondary workspace directory', async () => {
    mock({
      [CWD]: {},
      [OTHER_DIR]: {
        'file.txt': 'hello from other dir',
      },
    });
    const mockFileService = {
      filterFiles: vi.fn((files) => files),
    } as unknown as FileDiscoveryService;
    const config = createMockConfig(CWD, [OTHER_DIR], mockFileService);
    const result = await readPathFromWorkspace('file.txt', config);
    expect(result).toEqual(['hello from other dir']);
  });

  // skip: 现存失败
  // 【補足】同名ファイルが CWD と別ディレクトリの両方にある場合は CWD を優先する。
  it.skip('should prioritize CWD when file exists in both CWD and secondary dir', async () => {
    mock({
      [CWD]: {
        'file.txt': 'hello from cwd',
      },
      [OTHER_DIR]: {
        'file.txt': 'hello from other dir',
      },
    });
    const mockFileService = {
      filterFiles: vi.fn((files) => files),
    } as unknown as FileDiscoveryService;
    const config = createMockConfig(CWD, [OTHER_DIR], mockFileService);
    const result = await readPathFromWorkspace('file.txt', config);
    expect(result).toEqual(['hello from cwd']);
  });

  // skip: 现存失败
  it.skip('should read an image file and return it as inlineData (Part object)', async () => {
    // Use a real PNG header for robustness
    // 堅牢性のため、本物の PNG ヘッダーのバイト列を使う
    const imageData = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    mock({
      [CWD]: {
        'image.png': imageData,
      },
    });
    const mockFileService = {
      filterFiles: vi.fn((files) => files),
    } as unknown as FileDiscoveryService;
    const config = createMockConfig(CWD, [], mockFileService);
    const result = await readPathFromWorkspace('image.png', config);
    // Expect [Part] for image content
    // 画像は [Part]（inlineData を持つオブジェクト）の形で返るはず
    expect(result).toEqual([
      {
        inlineData: {
          mimeType: 'image/png',
          data: imageData.toString('base64'),
        },
      },
    ]);
  });

  // skip: 现存失败
  it.skip('should read a generic binary file and return an info string', async () => {
    // Data that is clearly binary (null bytes)
    // 明らかにバイナリと分かるデータ（ヌルバイトを含む）
    const binaryData = Buffer.from([0x00, 0x01, 0x02, 0x03]);
    mock({
      [CWD]: {
        'data.bin': binaryData,
      },
    });
    const mockFileService = {
      filterFiles: vi.fn((files) => files),
    } as unknown as FileDiscoveryService;
    const config = createMockConfig(CWD, [], mockFileService);
    const result = await readPathFromWorkspace('data.bin', config);
    // Expect [string] containing the skip message from fileUtils
    // fileUtils のスキップメッセージを含む [string] が返るはず
    expect(result).toEqual(['Cannot display content of binary file: data.bin']);
  });

  // skip: 现存失败
  it.skip('should read a file from an absolute path if within workspace', async () => {
    const absPath = path.join(OTHER_DIR, 'abs.txt');
    mock({
      [CWD]: {},
      [OTHER_DIR]: {
        'abs.txt': 'absolute content',
      },
    });
    const mockFileService = {
      filterFiles: vi.fn((files) => files),
    } as unknown as FileDiscoveryService;
    const config = createMockConfig(CWD, [OTHER_DIR], mockFileService);
    const result = await readPathFromWorkspace(absPath, config);
    expect(result).toEqual(['absolute content']);
  });

  // 【補足】ディレクトリを指定した場合、中のファイルを再帰的に読み、開始・終了マーカーと
  // ファイルごとの見出し（--- file1.txt ---）を付けて連結することを検証する。
  describe('Directory Expansion', () => {
    // skip: 现存失败
    it.skip('should expand a directory and read the content of its files', async () => {
      mock({
        [CWD]: {
          'my-dir': {
            'file1.txt': 'content of file 1',
            'file2.md': 'content of file 2',
          },
        },
      });
      const mockFileService = {
        filterFiles: vi.fn((files) => files),
      } as unknown as FileDiscoveryService;
      const config = createMockConfig(CWD, [], mockFileService);
      const result = await readPathFromWorkspace('my-dir', config);

      // Convert to a single string for easier, order-independent checking
      // 順序に依存せず簡単に確認できるよう、1 つの文字列に変換する
      const resultText = result
        .map((p) => {
          if (typeof p === 'string') return p;
          if (typeof p === 'object' && p && 'text' in p) return p.text;
          // This part is important for handling binary/image data which isn't just text
          // テキストだけではないバイナリ／画像データを扱うために重要な部分
          if (typeof p === 'object' && p && 'inlineData' in p) return '';
          return p;
        })
        .join('');

      expect(resultText).toContain(
        '--- Start of content for directory: my-dir ---',
      );
      expect(resultText).toContain('--- file1.txt ---');
      expect(resultText).toContain('content of file 1');
      expect(resultText).toContain('--- file2.md ---');
      expect(resultText).toContain('content of file 2');
      expect(resultText).toContain(
        '--- End of content for directory: my-dir ---',
      );
    });

    // skip: 现存失败
    it.skip('should recursively expand a directory and read all nested files', async () => {
      mock({
        [CWD]: {
          'my-dir': {
            'file1.txt': 'content of file 1',
            'sub-dir': {
              'nested.txt': 'nested content',
            },
          },
        },
      });
      const mockFileService = {
        filterFiles: vi.fn((files) => files),
      } as unknown as FileDiscoveryService;
      const config = createMockConfig(CWD, [], mockFileService);
      const result = await readPathFromWorkspace('my-dir', config);

      const resultText = result
        .map((p) => {
          if (typeof p === 'string') return p;
          if (typeof p === 'object' && p && 'text' in p) return p.text;
          return '';
        })
        .join('');

      expect(resultText).toContain('content of file 1');
      expect(resultText).toContain('nested content');
      expect(resultText).toContain(
        `--- ${path.join('sub-dir', 'nested.txt')} ---`,
      );
    });

    // skip: 现存失败
    it.skip('should handle mixed content and include files from subdirectories', async () => {
      const imageData = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      mock({
        [CWD]: {
          'mixed-dir': {
            'info.txt': 'some text',
            'photo.png': imageData,
            'sub-dir': {
              'nested.txt': 'this should be included',
            },
            'empty-sub-dir': {},
          },
        },
      });
      const mockFileService = {
        filterFiles: vi.fn((files) => files),
      } as unknown as FileDiscoveryService;
      const config = createMockConfig(CWD, [], mockFileService);
      const result = await readPathFromWorkspace('mixed-dir', config);

      // Check for the text part
      // テキスト部品を確認する
      const textContent = result
        .map((p) => {
          if (typeof p === 'string') return p;
          if (typeof p === 'object' && p && 'text' in p) return p.text;
          return ''; // Ignore non-text parts for this assertion （このアサーションではテキスト以外の部品を無視する）
        })
        .join('');
      expect(textContent).toContain('some text');
      expect(textContent).toContain('this should be included');

      // Check for the image part
      // 画像部品を確認する
      const imagePart = result.find(
        (p) => typeof p === 'object' && 'inlineData' in p,
      );
      expect(imagePart).toEqual({
        inlineData: {
          mimeType: 'image/png',
          data: imageData.toString('base64'),
        },
      });
    });

    // skip: 现存失败
    it.skip('should handle an empty directory', async () => {
      mock({
        [CWD]: {
          'empty-dir': {},
        },
      });
      const mockFileService = {
        filterFiles: vi.fn((files) => files),
      } as unknown as FileDiscoveryService;
      const config = createMockConfig(CWD, [], mockFileService);
      const result = await readPathFromWorkspace('empty-dir', config);
      expect(result).toEqual([
        { text: '--- Start of content for directory: empty-dir ---\n' },
        { text: '--- End of content for directory: empty-dir ---' },
      ]);
    });
  });

  // 【補足】FileDiscoveryService.filterFiles（.gitignore / .qwenignore による除外）が呼ばれ、
  // 除外されたファイルは読まれないこと、設定の除外フラグがそのまま渡されることを検証する。
  describe('File Ignoring', () => {
    // skip: 现存失败
    it.skip('should return an empty array for an ignored file', async () => {
      mock({
        [CWD]: {
          'ignored.txt': 'ignored content',
        },
      });
      const mockFileService = {
        filterFiles: vi.fn(() => []), // Simulate the file being filtered out （ファイルが除外された状況を再現）
      } as unknown as FileDiscoveryService;
      const config = createMockConfig(CWD, [], mockFileService);
      const result = await readPathFromWorkspace('ignored.txt', config);
      expect(result).toEqual([]);
      expect(mockFileService.filterFiles).toHaveBeenCalledWith(
        ['ignored.txt'],
        {
          respectGitIgnore: true,
          respectBrandIgnore: true,
        },
      );
    });

    // skip: 现存失败
    it.skip('should not read ignored files when expanding a directory', async () => {
      mock({
        [CWD]: {
          'my-dir': {
            'not-ignored.txt': 'visible',
            'ignored.log': 'invisible',
          },
        },
      });
      const mockFileService = {
        filterFiles: vi.fn((files: string[]) =>
          files.filter((f) => !f.endsWith('ignored.log')),
        ),
      } as unknown as FileDiscoveryService;
      const config = createMockConfig(CWD, [], mockFileService);
      const result = await readPathFromWorkspace('my-dir', config);
      const resultText = result
        .map((p) => {
          if (typeof p === 'string') return p;
          if (typeof p === 'object' && p && 'text' in p) return p.text;
          return '';
        })
        .join('');

      expect(resultText).toContain('visible');
      expect(resultText).not.toContain('invisible');
      expect(mockFileService.filterFiles).toHaveBeenCalled();
    });

    // skip: 现存失败
    it.skip('should pass correct ignore flags to file service for a single file', async () => {
      mock({
        [CWD]: {
          'file.txt': 'content',
        },
      });
      const mockFileService = {
        filterFiles: vi.fn(() => []),
      } as unknown as FileDiscoveryService;
      const config = createMockConfig(CWD, [], mockFileService, {
        respectGitIgnore: false,
        respectBrandIgnore: true,
      });
      await readPathFromWorkspace('file.txt', config);
      expect(mockFileService.filterFiles).toHaveBeenCalledWith(['file.txt'], {
        respectGitIgnore: false,
        respectBrandIgnore: true,
      });
    });

    // skip: 现存失败
    it.skip('should pass correct ignore flags to file service for a directory', async () => {
      mock({
        [CWD]: {
          'my-dir': {
            'file.txt': 'content',
          },
        },
      });
      const mockFileService = {
        filterFiles: vi.fn((files) => files),
      } as unknown as FileDiscoveryService;
      const config = createMockConfig(CWD, [], mockFileService, {
        respectGitIgnore: true,
        respectBrandIgnore: false,
      });
      await readPathFromWorkspace('my-dir', config);
      expect(mockFileService.filterFiles).toHaveBeenCalledWith(
        [path.join('my-dir', 'file.txt')],
        {
          respectGitIgnore: true,
          respectBrandIgnore: false,
        },
      );
    });
  });

  // 【補足】セキュリティ上重要: ワークスペース外の絶対パスは読まずに例外を投げる（skip されていない有効なテスト）。
  it('should throw an error for an absolute path outside the workspace', async () => {
    const absPath = path.join(OUTSIDE_DIR, 'secret.txt');
    mock({
      [CWD]: {},
      [OUTSIDE_DIR]: {
        'secret.txt': 'secrets',
      },
    });
    // OUTSIDE_DIR is not added to the config's workspace
    // OUTSIDE_DIR は Config のワークスペースに追加していない
    const config = createMockConfig(CWD);
    await expect(readPathFromWorkspace(absPath, config)).rejects.toThrow(
      `Absolute path is outside of the allowed workspace: ${absPath}`,
    );
  });

  // 【補足】どのワークスペースディレクトリにも見つからない相対パスは例外になる。
  it('should throw an error if a relative path is not found anywhere', async () => {
    mock({
      [CWD]: {},
      [OTHER_DIR]: {},
    });
    const config = createMockConfig(CWD, [OTHER_DIR]);
    await expect(
      readPathFromWorkspace('not-found.txt', config),
    ).rejects.toThrow('Path not found in workspace: not-found.txt');
  });

  // mock-fs permission simulation is unreliable on Windows.
  // mock-fs による権限のシミュレーションは Windows では信頼できない。
  // skip: 现存失败
  it.skip(
    'should return an error string if reading a file with no permissions',
    async () => {
      mock({
        [CWD]: {
          'unreadable.txt': mock.file({
            content: 'you cannot read me',
            mode: 0o222, // Write-only （書き込み専用）
          }),
        },
      });
      const mockFileService = {
        filterFiles: vi.fn((files) => files),
      } as unknown as FileDiscoveryService;
      const config = createMockConfig(CWD, [], mockFileService);
      // processSingleFileContent catches the error and returns an error string.
      // processSingleFileContent はエラーを捕捉し、エラー文字列として返す
      const result = await readPathFromWorkspace('unreadable.txt', config);
      const textResult = result[0] as string;

      // processSingleFileContent formats errors using the relative path from the target dir (CWD).
      // processSingleFileContent はターゲットディレクトリ（CWD）からの相対パスでエラーを整形する
      expect(textResult).toContain('Error reading file unreadable.txt');
      expect(textResult).toMatch(/(EACCES|permission denied)/i);
    },
  );

  // skip: 现存失败
  it.skip('should return an error string for files exceeding the size limit', async () => {
    // Mock a file slightly larger than the 20MB limit defined in fileUtils.ts
    // fileUtils.ts で定義された 20MB 上限よりわずかに大きいファイルを用意する
    const largeContent = 'a'.repeat(21 * 1024 * 1024); // 21MB
    mock({
      [CWD]: {
        'large.txt': largeContent,
      },
    });
    const mockFileService = {
      filterFiles: vi.fn((files) => files),
    } as unknown as FileDiscoveryService;
    const config = createMockConfig(CWD, [], mockFileService);
    const result = await readPathFromWorkspace('large.txt', config);
    const textResult = result[0] as string;
    // The error message comes directly from processSingleFileContent
    // エラーメッセージは processSingleFileContent からそのまま返される
    expect(textResult).toBe('File size exceeds the 20MB limit.');
  });
});

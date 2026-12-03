/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  extractAtPathCommands,
  handleAtCommand,
} from './atCommandProcessor.js';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  FileDiscoveryService,
  StandardFileSystemService,
  COMMON_IGNORE_PATTERNS,
  Storage,
  // DEFAULT_FILE_EXCLUDES,
  // （上の行は元からコメントアウトされている未使用の import）
} from '@qwen-code/qwen-code-core';
import * as os from 'node:os';
import { ToolCallStatus } from '../types.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';

// 【補足】このファイルの役割: atCommandProcessor.ts のユニットテスト。
// ユーザーがプロンプトに書いた `@参照`（@ファイル/ディレクトリ、@server:uri の MCP リソース、
// @mcp:サーバー、@https://... のメディア URL など）を解析し、参照先の内容を読み込んで
// LLM に送るプロンプト（processedQuery: Part の配列）に添付する処理を検証する。
// - extractAtPathCommands: 文字列から @ 参照を抜き出す（区切り文字・句読点・URL の扱い）
// - handleAtCommand: 実際に一時ディレクトリへファイルを作り、読み込み・無視ルール（.gitignore/.qwenignore）・
//   ワークスペース外アクセス防止（シンボリックリンク対策）・ツール表示カード（toolDisplays）の生成などを確認する。
// @session: の扱いは atCommandProcessor.session.test.ts に分けてある。

// 【補足】プロンプト文字列から @ 参照のパス部分だけを取り出す関数のテスト群。
// 呼び出し元の例: acp-integration/session/Session.ts（参照パスの列挙）。
describe('extractAtPathCommands', () => {
  // 【補足】空文字・単独の '@'・@ なしの文は参照ゼロ、`@foo @bar` は 2 件になる。
  it('extracts only non-empty @path commands', () => {
    expect(extractAtPathCommands('')).toEqual([]);
    expect(extractAtPathCommands('@')).toEqual([]);
    expect(extractAtPathCommands('hello')).toEqual([]);
    expect(extractAtPathCommands('@foo')).toEqual(['foo']);
    expect(extractAtPathCommands('@foo @bar')).toEqual(['foo', 'bar']);
  });

  // The punctuation terminators exist to stop a filesystem path at a sentence
  // boundary, but `?`/`&`/`,`/`;` are structural in a URL. A presigned
  // OSS/S3 link carries its signature in the query string, so truncating at
  // `?` produced a request that failed with HTTP 403 — and the truncation was
  // invisible in the error, which named only the host.
  //
  // 日本語
  // 句読点で区切る仕組みは、ファイルパスを文の切れ目で止めるためにある。しかし URL では
  // `?`/`&`/`,`/`;` は構文上の意味を持つ。署名付き（presigned）の OSS/S3 リンクは署名をクエリ文字列に
  // 含むため、`?` で切ると HTTP 403 で失敗するリクエストになり、しかもエラーにはホスト名しか出ないので
  // 切り詰めが起きたことに気づけなかった。
  it('keeps the whole query string of a URL ref', () => {
    const presigned =
      'https://bucket.oss-cn-wulanchabu.aliyuncs.com/dir/movie.mkv' +
      '?x-oss-credential=LTAI%2F20260805%2Fcn-wulanchabu%2Foss%2Faliyun_v4_request' +
      '&x-oss-date=20260805T064817Z&x-oss-expires=32400' +
      '&x-oss-signature-version=OSS4-HMAC-SHA256&x-oss-signature=f1454dcb';
    expect(extractAtPathCommands(`@${presigned} 视频里有什么`)).toEqual([
      presigned,
    ]);
  });

  it('does not let URL punctuation leak into filesystem path parsing', () => {
    // The same characters must still terminate a plain path.
    // 通常のパスでは、同じ文字（, や ;）が引き続き区切りとして働かなければならない。
    expect(extractAtPathCommands('Look at @src/a.ts, then @src/b.ts;')).toEqual(
      ['src/a.ts', 'src/b.ts'],
    );
  });

  it('strips trailing sentence punctuation from a URL ref', () => {
    const url = 'https://example.com/clip.mp4';
    // ASCII and CJK terminators, and the query-string case where `?` is
    // structural but the final `。` is prose.
    // ASCII と CJK（中国語・日本語）の終端記号、そして `?` は URL 構文の一部だが
    // 末尾の全角句読点は文章の一部、というクエリ文字列のケースを確認する。
    expect(extractAtPathCommands(`@${url}. Explain it`)).toEqual([url]);
    expect(extractAtPathCommands(`@${url}。分析一下`)).toEqual([url]);
    expect(extractAtPathCommands(`@${url}?v=2， 这是什么`)).toEqual([
      `${url}?v=2`,
    ]);
  });

  // 【補足】URL 参照と後続テキストの区切りはあくまで空白であることを確認する。
  it('keeps whitespace as the delimiter between a URL ref and the prompt', () => {
    const url = 'https://example.com/a.mp4?token=x&sig=y';
    expect(extractAtPathCommands(`@${url} @src/notes.md`)).toEqual([
      url,
      'src/notes.md',
    ]);
  });
});

// 【補足】handleAtCommand 本体のテスト群。実ファイルシステム上の一時ディレクトリを使う結合寄りのテスト。
// 戻り値の主なフィールド:
// - processedQuery: LLM に送る Part 配列（元のテキスト + 「--- Content from referenced files ---」で囲んだ内容）
// - shouldProceed: 送信を続けるか（false ならターンを止める）
// - toolDisplays: TUI に出す「ファイルを読み込んだ」等のツールカード（履歴への追加は呼び出し側の責務）
describe('handleAtCommand', () => {
  let testRootDir: string;
  let mockConfig: Config;

  const mockAddItem: Mock<UseHistoryManagerReturn['addItem']> = vi.fn();
  const mockOnDebugMessage: Mock<(message: string) => void> = vi.fn();

  let abortController: AbortController;

  // 【補足】親ディレクトリごとテストファイルを作り、その絶対パスを返すヘルパー。
  async function createTestFile(fullPath: string, fileContents: string) {
    await fsPromises.mkdir(path.dirname(fullPath), { recursive: true });
    await fsPromises.writeFile(fullPath, fileContents);
    return path.resolve(testRootDir, fullPath);
  }

  // 【補足】毎回新しい一時ディレクトリをワークスペースのルートにする。realpath で解決しておくのは、
  // macOS の /tmp → /private/tmp のようなシンボリックリンクでパス比較がずれないようにするため。
  // Config は handleAtCommand が呼ぶメソッドだけを持つ簡易オブジェクト（既定はワークスペース内判定が常に true、
  // MCP サーバーなし、メモリ想起は legacy モード）。個々のテストで `{ ...mockConfig, ... }` として上書きする。
  beforeEach(async () => {
    vi.resetAllMocks();

    testRootDir = await fsPromises.realpath(
      await fsPromises.mkdtemp(
        path.join(os.tmpdir(), 'folder-structure-test-'),
      ),
    );

    abortController = new AbortController();

    mockConfig = {
      getTargetDir: () => testRootDir,
      getProjectRoot: () => testRootDir,
      isSandboxed: () => false,
      getFileService: () => new FileDiscoveryService(testRootDir),
      getFileFilteringRespectGitIgnore: () => true,
      getFileFilteringRespectQwenIgnore: () => true,
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getFileSystemService: () => new StandardFileSystemService(),
      getEnableRecursiveFileSearch: vi.fn(() => true),
      getMemoryRecallMode: () => 'legacy',
      getWorkspaceContext: () => ({
        isPathWithinWorkspace: () => true,
        getDirectories: () => [testRootDir],
      }),
      getMcpServers: () => ({}),
      getMcpServerCommand: () => undefined,
      getPromptRegistry: () => ({
        getPromptsByServer: () => [],
      }),
      getResourceRegistry: () => ({
        getResourcesByServer: () => [],
      }),
      getDebugMode: () => false,
      getFileExclusions: () => ({
        getCoreIgnorePatterns: () => COMMON_IGNORE_PATTERNS,
        getDefaultExcludePatterns: () => [],
        getGlobExcludes: () => [],
        buildExcludePatterns: () => [],
        getReadManyFilesExcludes: () => [],
      }),
      getUsageStatisticsEnabled: () => false,
      getTruncateToolOutputThreshold: () => 2500,
      getTruncateToolOutputLines: () => 500,
    } as unknown as Config;
  });

  afterEach(async () => {
    abortController.abort();
    await fsPromises.rm(testRootDir, { recursive: true, force: true });
  });

  // 【補足】@ がなければ入力をそのまま 1 つの text Part として通す。
  it('should pass through query if no @ command is present', async () => {
    const query = 'regular user query';

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 123,
      signal: abortController.signal,
    });

    expect(result).toMatchObject({
      processedQuery: [{ text: query }],
      shouldProceed: true,
    });
  });

  // 【補足】単独の '@' は参照ではなく普通の文字として扱い、その旨をデバッグメッセージに出す。
  it('should pass through original query if only a lone @ symbol is present', async () => {
    const queryWithSpaces = '  @  ';

    const result = await handleAtCommand({
      query: queryWithSpaces,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 124,
      signal: abortController.signal,
    });

    expect(result).toMatchObject({
      processedQuery: [{ text: queryWithSpaces }],
      shouldProceed: true,
    });
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      'Lone @ detected, will be treated as text in the modified query.',
    );
  });

  // 【補足】テキストファイルを参照すると、元の `@パス` に続いてファイル内容が区切り行付きで添付され、
  // 成功状態のツールカード（説明は `@ファイル名`）が 1 枚返る。
  it('should process a valid text file path', async () => {
    const fileContent = 'This is the file content.';
    const filePath = await createTestFile(
      path.join(testRootDir, 'path', 'to', 'file.txt'),
      fileContent,
    );
    const query = `@${filePath}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 125,
      signal: abortController.signal,
    });

    expect(result.processedQuery).toEqual([
      { text: `@${filePath}` },
      { text: '\n--- Content from referenced files ---' },
      { text: `\nContent from ${filePath}:\n` },
      { text: fileContent },
      { text: '\n--- End of content ---' },
    ]);
    expect(result.shouldProceed).toBe(true);
    // toolDisplays should be returned for caller to add to UI history
    // toolDisplays は呼び出し側が UI 履歴に追加するために返される
    expect(result.toolDisplays).toBeDefined();
    expect(result.toolDisplays).toHaveLength(1);
    expect(result.toolDisplays![0].status).toBe(ToolCallStatus.Success);
    expect(result.toolDisplays![0].description).toBe('@file.txt');
  });

  // 【補足】拡張子 .png のシンボリックリンクが実はテキストファイルを指している場合、リンク名ではなく
  // 実体（canonical target）の種類で判定し、画像（inlineData）ではなくテキストとして読む。
  // 表示上のパスはユーザーが書いたリンク側のパスを使う。シンボリックリンクを作るため Windows ではスキップ。
  it.skipIf(process.platform === 'win32')(
    'reads a file symlink through its canonical target type',
    async () => {
      const textPath = await createTestFile(
        path.join(testRootDir, 'notes.txt'),
        'plain text target',
      );
      const imageAlias = path.join(testRootDir, 'alias.png');
      await fsPromises.symlink(textPath, imageAlias);

      const result = await handleAtCommand({
        query: `inspect @${imageAlias}`,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 625,
        signal: abortController.signal,
      });

      const parts = Array.isArray(result.processedQuery)
        ? result.processedQuery
        : [result.processedQuery];
      expect(parts).toContainEqual({ text: 'plain text target' });
      expect(parts).toContainEqual({ text: `\nContent from ${imageAlias}:\n` });
      expect(parts).not.toContainEqual({
        text: `\nContent from ${textPath}:\n`,
      });
      expect(
        parts.some(
          (part) => typeof part !== 'string' && part && 'inlineData' in part,
        ),
      ).toBe(false);
    },
  );

  // 【補足】セキュリティ: .gitignore で除外された .env（秘密情報）を、無害な名前のシンボリックリンク経由で
  // 参照しても、実体のパスで無視判定を行うので内容が LLM に送られないことを確認する。
  it.skipIf(process.platform === 'win32')(
    'does not read a symlink whose canonical target is ignored',
    async () => {
      await fsPromises.mkdir(path.join(testRootDir, '.git'));
      await createTestFile(path.join(testRootDir, '.gitignore'), '.env');
      const ignoredPath = await createTestFile(
        path.join(testRootDir, '.env'),
        'SECRET=do-not-send',
      );
      const aliasPath = path.join(testRootDir, 'visible.txt');
      await fsPromises.symlink(ignoredPath, aliasPath);

      const result = await handleAtCommand({
        query: `inspect @${aliasPath}`,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 626,
        signal: abortController.signal,
      });

      expect(JSON.stringify(result.processedQuery)).not.toContain(
        'SECRET=do-not-send',
      );
    },
  );

  // 【補足】セキュリティ: 例外的に許可される一時ディレクトリ（Storage.getGlobalTempDir）内のリンクでも、
  // その実体が許可範囲外を指していれば読まない。getGlobalTempDir を spy で差し替え、
  // isPathWithinWorkspace を「testRootDir 配下のみ true」という現実的な判定に置き換えている。
  it.skipIf(process.platform === 'win32')(
    'does not follow a project-temp symlink outside approved roots',
    async () => {
      const projectTempDir = path.join(testRootDir, 'project-temp');
      const outsideDir = await fsPromises.realpath(
        await fsPromises.mkdtemp(path.join(os.tmpdir(), 'at-command-outside-')),
      );
      const outsidePath = path.join(outsideDir, 'secret.txt');
      const aliasPath = path.join(projectTempDir, 'visible.txt');
      await fsPromises.writeFile(outsidePath, 'outside secret');
      await fsPromises.mkdir(projectTempDir, { recursive: true });
      await fsPromises.symlink(outsidePath, aliasPath);
      const tempDirSpy = vi
        .spyOn(Storage, 'getGlobalTempDir')
        .mockReturnValue(projectTempDir);
      mockConfig = {
        ...mockConfig,
        getWorkspaceContext: () => ({
          isPathWithinWorkspace: (candidate: string) => {
            const absolute = path.isAbsolute(candidate)
              ? candidate
              : path.resolve(testRootDir, candidate);
            const relative = path.relative(testRootDir, absolute);
            return (
              relative === '' ||
              (!relative.startsWith('..') && !path.isAbsolute(relative))
            );
          },
          getDirectories: () => [testRootDir],
        }),
      } as unknown as Config;

      try {
        const result = await handleAtCommand({
          query: `inspect @${aliasPath}`,
          config: mockConfig,
          onDebugMessage: mockOnDebugMessage,
          messageId: 627,
          signal: abortController.signal,
        });

        expect(JSON.stringify(result.processedQuery)).not.toContain(
          'outside secret',
        );
      } finally {
        tempDirSpy.mockRestore();
        await fsPromises.rm(outsideDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】10MB を超える巨大テキストは拒否せず、先頭の一部だけ（'Showing lines 1-' と '[truncated]' の表示付き）を
  // 添付して成功扱いにする（コンテキストウィンドウを溢れさせないため）。
  it('should attach a truncated text file larger than 10MB', async () => {
    const filePath = await createTestFile(
      path.join(testRootDir, 'large.log'),
      'x'.repeat(11 * 1024 * 1024),
    );

    const result = await handleAtCommand({
      query: `@${filePath}`,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 626,
      signal: abortController.signal,
    });

    const processedText = Array.isArray(result.processedQuery)
      ? result.processedQuery
          .map((part) =>
            typeof part === 'string'
              ? part
              : 'text' in part
                ? part.text
                : JSON.stringify(part),
          )
          .join('')
      : '';

    expect(processedText).toContain('Showing lines 1-');
    expect(processedText).toContain('... [truncated]');
    expect(result.shouldProceed).toBe(true);
    expect(result.toolDisplays![0].status).toBe(ToolCallStatus.Success);
  });

  // 【補足】ワークスペース外でも一時ディレクトリ配下は読めるが、名前が前方一致するだけの兄弟ディレクトリ
  // （`tmp-sibling`）は許可しない（単純な文字列 startsWith 判定の抜け穴を塞ぐ）ことを確認する。
  it('should only allow actual temp directory paths outside the workspace', async () => {
    const tempParentDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'at-command-temp-'),
    );
    const projectTempDir = path.join(tempParentDir, 'tmp');
    const tempSiblingDir = `${projectTempDir}-sibling`;
    const tempFileContent = 'allowed temp content';
    const siblingFileContent = 'sibling secret content';
    const tempFilePath = await createTestFile(
      path.join(projectTempDir, 'allowed.txt'),
      tempFileContent,
    );
    const siblingFilePath = await createTestFile(
      path.join(tempSiblingDir, 'secret.txt'),
      siblingFileContent,
    );
    const tempDirSpy = vi
      .spyOn(Storage, 'getGlobalTempDir')
      .mockReturnValue(projectTempDir);
    const isWithinWorkspace = (candidate: string) => {
      const absoluteCandidate = path.isAbsolute(candidate)
        ? candidate
        : path.resolve(testRootDir, candidate);
      const relative = path.relative(testRootDir, absoluteCandidate);
      return (
        relative === '' ||
        (!relative.startsWith('..') && !path.isAbsolute(relative))
      );
    };
    mockConfig = {
      ...mockConfig,
      getWorkspaceContext: () => ({
        isPathWithinWorkspace: isWithinWorkspace,
        getDirectories: () => [testRootDir],
      }),
    } as unknown as Config;

    try {
      const tempResult = await handleAtCommand({
        query: `@${tempFilePath}`,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 126,
        signal: abortController.signal,
      });

      expect(tempResult.processedQuery).toContainEqual({
        text: tempFileContent,
      });

      mockOnDebugMessage.mockClear();
      const siblingResult = await handleAtCommand({
        query: `@${siblingFilePath}`,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 127,
        signal: abortController.signal,
      });

      expect(siblingResult.processedQuery).toEqual([
        { text: `@${siblingFilePath}` },
      ]);
      expect(JSON.stringify(siblingResult.processedQuery)).not.toContain(
        siblingFileContent,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${siblingFilePath} is not in the workspace and will be skipped.`,
      );
    } finally {
      tempDirSpy.mockRestore();
      await fsPromises.rm(tempParentDir, { recursive: true, force: true });
    }
  });

  // 【補足】設定上の一時ディレクトリ自体がシンボリックリンクの場合でも、realpath（実体パス）で比較する分岐により
  // 実体側のファイルを正しく許可できることを確認する。
  it.skipIf(process.platform === 'win32')(
    'accepts a temp-dir file via the realpath branch when the configured path is a symlink',
    async () => {
      const realDir = await fsPromises.realpath(
        await fsPromises.mkdtemp(path.join(os.tmpdir(), 'at-command-real-')),
      );
      const linkDir = path.join(testRootDir, 'temp-link');
      await fsPromises.symlink(realDir, linkDir);
      const filePath = path.join(realDir, 'file.txt');
      await fsPromises.writeFile(filePath, 'temp content');
      const tempDirSpy = vi
        .spyOn(Storage, 'getGlobalTempDir')
        .mockReturnValue(linkDir);
      mockConfig = {
        ...mockConfig,
        getWorkspaceContext: () => ({
          isPathWithinWorkspace: (candidate: string) => {
            const absolute = path.isAbsolute(candidate)
              ? candidate
              : path.resolve(testRootDir, candidate);
            const relative = path.relative(testRootDir, absolute);
            return (
              relative === '' ||
              (!relative.startsWith('..') && !path.isAbsolute(relative))
            );
          },
          getDirectories: () => [testRootDir],
        }),
      } as unknown as Config;

      try {
        const result = await handleAtCommand({
          query: `@${filePath}`,
          config: mockConfig,
          onDebugMessage: mockOnDebugMessage,
          messageId: 628,
          signal: abortController.signal,
        });

        expect(result.processedQuery).toContainEqual({
          text: 'temp content',
        });
        expect(result.shouldProceed).toBe(true);
      } finally {
        tempDirSpy.mockRestore();
        await fsPromises.rm(linkDir, { force: true });
        await fsPromises.rm(realDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】複数ルートのワークスペースで相対パス `@src/index.ts` を解決する際、1 つ目のルートの候補が
  // ワークスペース外へ逃げるシンボリックリンクなら、そこで諦めずに 2 つ目のルートの同名ファイルを使う。
  it.skipIf(process.platform === 'win32')(
    'multi-root workspace: continues to next dir when canonical path escapes workspace',
    async () => {
      const secondRootDir = await fsPromises.realpath(
        await fsPromises.mkdtemp(
          path.join(os.tmpdir(), 'at-command-multiroot-'),
        ),
      );
      const outsideDir = await fsPromises.realpath(
        await fsPromises.mkdtemp(path.join(os.tmpdir(), 'at-command-outside-')),
      );
      const outsideFile = path.join(outsideDir, 'secret.txt');
      await fsPromises.writeFile(outsideFile, 'outside secret');
      // Symlink in first dir escapes the workspace
      // 1 つ目のディレクトリにあるシンボリックリンクはワークスペースの外を指す
      await fsPromises.mkdir(path.join(testRootDir, 'src'), {
        recursive: true,
      });
      await fsPromises.symlink(
        outsideFile,
        path.join(testRootDir, 'src', 'index.ts'),
      );
      // Valid file in second dir at the same relative path
      // 2 つ目のディレクトリの同じ相対パスには正当なファイルがある
      await fsPromises.mkdir(path.join(secondRootDir, 'src'), {
        recursive: true,
      });
      await fsPromises.writeFile(
        path.join(secondRootDir, 'src', 'index.ts'),
        'valid content from second root',
      );

      const isWithinWorkspace = (candidate: string) => {
        const absolute = path.isAbsolute(candidate)
          ? candidate
          : path.resolve(testRootDir, candidate);
        for (const dir of [testRootDir, secondRootDir]) {
          const rel = path.relative(dir, absolute);
          if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
            return true;
          }
        }
        return false;
      };
      mockConfig = {
        ...mockConfig,
        getWorkspaceContext: () => ({
          isPathWithinWorkspace: isWithinWorkspace,
          getDirectories: () => [testRootDir, secondRootDir],
        }),
      } as unknown as Config;

      try {
        const result = await handleAtCommand({
          query: '@src/index.ts',
          config: mockConfig,
          onDebugMessage: mockOnDebugMessage,
          messageId: 700,
          signal: abortController.signal,
        });

        const processedText = JSON.stringify(result.processedQuery);
        expect(processedText).toContain('valid content from second root');
        expect(processedText).not.toContain('outside secret');
      } finally {
        await fsPromises.rm(secondRootDir, { recursive: true, force: true });
        await fsPromises.rm(outsideDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】同様に、1 つ目のルートの候補の実体が .gitignore 対象なら、2 つ目のルートの同名ファイルにフォールバックする。
  it.skipIf(process.platform === 'win32')(
    'multi-root workspace: continues to next dir when canonical path is ignored',
    async () => {
      const secondRootDir = await fsPromises.realpath(
        await fsPromises.mkdtemp(
          path.join(os.tmpdir(), 'at-command-multiroot2-'),
        ),
      );
      // Set up git ignore in first dir
      // 1 つ目のディレクトリに .gitignore を用意する
      await fsPromises.mkdir(path.join(testRootDir, '.git'), {
        recursive: true,
      });
      await createTestFile(path.join(testRootDir, '.gitignore'), 'secret.txt');
      const secretFile = await createTestFile(
        path.join(testRootDir, 'secret.txt'),
        'ignored content',
      );
      // Symlink in first dir points to the ignored file
      // 1 つ目のディレクトリのシンボリックリンクは無視対象のファイルを指す
      await fsPromises.symlink(secretFile, path.join(testRootDir, 'data.txt'));
      // Valid file in second dir at the same relative path
      // 2 つ目のディレクトリの同じ相対パスには正当なファイルがある
      await fsPromises.writeFile(
        path.join(secondRootDir, 'data.txt'),
        'valid content from second root',
      );

      mockConfig = {
        ...mockConfig,
        getWorkspaceContext: () => ({
          isPathWithinWorkspace: () => true,
          getDirectories: () => [testRootDir, secondRootDir],
        }),
      } as unknown as Config;

      try {
        const result = await handleAtCommand({
          query: '@data.txt',
          config: mockConfig,
          onDebugMessage: mockOnDebugMessage,
          messageId: 701,
          signal: abortController.signal,
        });

        const processedText = JSON.stringify(result.processedQuery);
        expect(processedText).toContain('valid content from second root');
        expect(processedText).not.toContain('ignored content');
      } finally {
        await fsPromises.rm(secondRootDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ディレクトリを参照すると配下のファイルをまとめて読み込み（'Showing up to' 件数上限の表示付き）、
  // カードの説明はディレクトリ名（'@to'）になる。
  it('should process a valid directory path', async () => {
    const filePath = await createTestFile(
      path.join(testRootDir, 'path', 'to', 'file.txt'),
      'This is the file content.',
    );
    const dirPath = path.dirname(filePath);
    const query = `@${dirPath}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 126,
      signal: abortController.signal,
    });

    const processedText = Array.isArray(result.processedQuery)
      ? result.processedQuery
          .map((part) =>
            typeof part === 'string'
              ? part
              : 'text' in part
                ? part.text
                : JSON.stringify(part),
          )
          .join('')
      : '';

    expect(processedText).toContain(`@${dirPath}`);
    expect(processedText).toContain(`Content from ${dirPath}:`);
    expect(processedText).toContain('Showing up to');
    expect(result.shouldProceed).toBe(true);
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Path ${dirPath} resolved to directory.`,
    );
    expect(result.toolDisplays).toBeDefined();
    expect(result.toolDisplays).toHaveLength(1);
    expect(result.toolDisplays![0].description).toBe('@to');
  });

  // 【補足】`@mcp:<サーバー名>` はサーバーの概要（プロンプト/リソース一覧など）をコンテキストとして添付する。
  // Config の getMcpServers / 各レジストリを上書きして、'demo' サーバーが存在する状態を作っている。
  it('should inject MCP server context for @mcp mentions', async () => {
    mockConfig = {
      ...mockConfig,
      getMcpServers: () => ({ demo: {} }),
      getPromptRegistry: () => ({
        getPromptsByServer: (name: string) => (name === 'demo' ? ['p'] : []),
      }),
      getResourceRegistry: () => ({
        getResourcesByServer: (name: string) =>
          name === 'demo' ? [{ uri: 'res://1' }] : [],
      }),
    } as unknown as Config;

    const result = await handleAtCommand({
      query: 'Use @mcp:demo now',
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 128,
      signal: abortController.signal,
    });

    expect(result.shouldProceed).toBe(true);
    expect(result.processedQuery).toEqual([
      { text: 'Use @mcp:demo now' },
      {
        text: expect.stringContaining('--- MCP Server: demo ---'),
      },
    ]);
  });

  // 【補足】@ 参照の前後に文章があっても、元のクエリ全体が 1 つ目の Part にそのまま残る。
  it('should handle query with text before and after @command', async () => {
    const fileContent = 'Markdown content.';
    const filePath = await createTestFile(
      path.join(testRootDir, 'doc.md'),
      fileContent,
    );
    const textBefore = 'Explain this: ';
    const textAfter = ' in detail.';
    const query = `${textBefore}@${filePath}${textAfter}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 128,
      signal: abortController.signal,
    });

    expect(result).toMatchObject({
      processedQuery: [
        { text: `${textBefore}@${filePath}${textAfter}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from ${filePath}:\n` },
        { text: fileContent },
        { text: '\n--- End of content ---' },
      ],
      shouldProceed: true,
    });
  });

  // 【補足】空白を含むファイル名は `my\ file.txt` のようにバックスラッシュでエスケープして書く。
  // 解析時にエスケープを外して実ファイルを開けることを確認する（Windows はパス区切りが '\' なので対象外）。
  it.skipIf(process.platform === 'win32')(
    'should correctly unescape paths with escaped spaces',
    async () => {
      const fileContent = 'This is the file content.';
      const filePath = await createTestFile(
        path.join(testRootDir, 'path', 'to', 'my file.txt'),
        fileContent,
      );
      const escapedpath = path.join(testRootDir, 'path', 'to', 'my\\ file.txt');
      const query = `@${escapedpath}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 125,
        signal: abortController.signal,
      });

      expect(result.processedQuery).toEqual([
        { text: `@${filePath}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from ${filePath}:\n` },
        { text: fileContent },
        { text: '\n--- End of content ---' },
      ]);
      expect(result.shouldProceed).toBe(true);
      // toolDisplays should be returned for caller to add to UI history
      // toolDisplays は呼び出し側が UI 履歴に追加するために返される
      expect(result.toolDisplays).toBeDefined();
      expect(result.toolDisplays).toHaveLength(1);
      expect(result.toolDisplays![0].status).toBe(ToolCallStatus.Success);
    },
  );

  // 【補足】複数ファイル参照では、内容が参照順に 1 つの区切りブロック内へ並べて添付される。
  it('should handle multiple @file references', async () => {
    const content1 = 'Content file1';
    const file1Path = await createTestFile(
      path.join(testRootDir, 'file1.txt'),
      content1,
    );
    const content2 = 'Content file2';
    const file2Path = await createTestFile(
      path.join(testRootDir, 'file2.md'),
      content2,
    );
    const query = `@${file1Path} @${file2Path}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 130,
      signal: abortController.signal,
    });

    expect(result).toMatchObject({
      processedQuery: [
        { text: query },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from ${file1Path}:\n` },
        { text: content1 },
        { text: `\nContent from ${file2Path}:\n` },
        { text: content2 },
        { text: '\n--- End of content ---' },
      ],
      shouldProceed: true,
    });
  });

  it('should handle multiple @file references with interleaved text', async () => {
    const text1 = 'Check ';
    const content1 = 'C1';
    const file1Path = await createTestFile(
      path.join(testRootDir, 'f1.txt'),
      content1,
    );
    const text2 = ' and ';
    const content2 = 'C2';
    const file2Path = await createTestFile(
      path.join(testRootDir, 'f2.md'),
      content2,
    );
    const text3 = ' please.';
    const query = `${text1}@${file1Path}${text2}@${file2Path}${text3}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 131,
      signal: abortController.signal,
    });

    expect(result).toMatchObject({
      processedQuery: [
        { text: query },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from ${file1Path}:\n` },
        { text: content1 },
        { text: `\nContent from ${file2Path}:\n` },
        { text: content2 },
        { text: '\n--- End of content ---' },
      ],
      shouldProceed: true,
    });
  });

  // 【補足】存在しないパスはスキップ（デバッグメッセージのみ）、単独の '@' は文字扱い、有効なファイルだけ添付する。
  // 1 つの失敗でプロンプト全体を止めない設計。
  it('should handle a mix of valid, invalid, and lone @ references', async () => {
    const content1 = 'Valid content 1';
    const file1Path = await createTestFile(
      path.join(testRootDir, 'valid1.txt'),
      content1,
    );
    const invalidFile = 'nonexistent.txt';
    const content2 = 'Globbed content';
    const file2Path = await createTestFile(
      path.join(testRootDir, 'resolved', 'valid2.actual'),
      content2,
    );
    const query = `Look at @${file1Path} then @${invalidFile} and also just @ symbol, then @${file2Path}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 132,
      signal: abortController.signal,
    });

    expect(result).toMatchObject({
      processedQuery: [
        {
          text: `Look at @${file1Path} then @${invalidFile} and also just @ symbol, then @${file2Path}`,
        },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from ${file1Path}:\n` },
        { text: content1 },
        { text: `\nContent from ${file2Path}:\n` },
        { text: content2 },
        { text: '\n--- End of content ---' },
      ],
      shouldProceed: true,
    });
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Path ${invalidFile} not found. Path ${invalidFile} will be skipped.`,
    );
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      'Lone @ detected, will be treated as text in the modified query.',
    );
  });

  // 【補足】有効な参照が 1 つもなければ、内容ブロックを付けず元のクエリだけを返す。
  it('should return original query if all @paths are invalid or lone @', async () => {
    const query = 'Check @nonexistent.txt and @ also';

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 133,
      signal: abortController.signal,
    });

    expect(result).toMatchObject({
      processedQuery: [{ text: 'Check @nonexistent.txt and @ also' }],
      shouldProceed: true,
    });
  });

  // 【補足】.gitignore を考慮したフィルタリングのテスト群。.git ディレクトリを作って git リポジトリとして
  // 認識させてから、無視対象のファイルが読まれない（＝ LLM に送られない）ことを確認する。
  describe('git-aware filtering', () => {
    beforeEach(async () => {
      await fsPromises.mkdir(path.join(testRootDir, '.git'), {
        recursive: true,
      });
    });

    it('should skip git-ignored files in @ commands', async () => {
      await createTestFile(
        path.join(testRootDir, '.gitignore'),
        'node_modules/package.json',
      );
      const gitIgnoredFile = await createTestFile(
        path.join(testRootDir, 'node_modules', 'package.json'),
        'the file contents',
      );

      const query = `@${gitIgnoredFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 200,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [{ text: query }],
        shouldProceed: true,
      });
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${gitIgnoredFile} is git-ignored and will be skipped.`,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Ignored 1 files:\nGit-ignored: ${gitIgnoredFile}`,
      );
    });

    // 【補足】実体側の判定とは逆方向のケース: リンク自体が無視対象なら、実体が許可されていても読まない
    // （リンク名・実体の両方で無視判定を通す必要がある）。
    it.skipIf(process.platform === 'win32')(
      'should skip an ignored symlink whose target is allowed',
      async () => {
        await createTestFile(
          path.join(testRootDir, '.gitignore'),
          'ignored-link.txt',
        );
        const targetPath = await createTestFile(
          path.join(testRootDir, 'allowed.txt'),
          'allowed target content',
        );
        const aliasPath = path.join(testRootDir, 'ignored-link.txt');
        await fsPromises.symlink(targetPath, aliasPath);

        const result = await handleAtCommand({
          query: `@${aliasPath}`,
          config: mockConfig,
          onDebugMessage: mockOnDebugMessage,
          messageId: 2001,
          signal: abortController.signal,
        });

        expect(result.processedQuery).toEqual([{ text: `@${aliasPath}` }]);
      },
    );

    it('should process non-git-ignored files normally', async () => {
      await createTestFile(
        path.join(testRootDir, '.gitignore'),
        'node_modules/package.json',
      );

      const validFile = await createTestFile(
        path.join(testRootDir, 'src', 'index.ts'),
        'console.log("Hello world");',
      );
      const query = `@${validFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 201,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `@${validFile}` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${validFile}:\n` },
          { text: 'console.log("Hello world");' },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
    });

    it('should handle mixed git-ignored and valid files', async () => {
      await createTestFile(path.join(testRootDir, '.gitignore'), '.env');
      const validFile = await createTestFile(
        path.join(testRootDir, 'README.md'),
        '# Project README',
      );
      const gitIgnoredFile = await createTestFile(
        path.join(testRootDir, '.env'),
        'SECRET=123',
      );
      const query = `@${validFile} @${gitIgnoredFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 202,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `@${validFile} @${gitIgnoredFile}` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${validFile}:\n` },
          { text: '# Project README' },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${gitIgnoredFile} is git-ignored and will be skipped.`,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Ignored 1 files:\nGit-ignored: ${gitIgnoredFile}`,
      );
    });

    // 【補足】.git ディレクトリ配下（設定・認証情報が入りうる）は .gitignore に書かなくても常に除外する。
    it('should always ignore .git directory files', async () => {
      const gitFile = await createTestFile(
        path.join(testRootDir, '.git', 'config'),
        '[core]\n\trepositoryformatversion = 0\n',
      );
      const query = `@${gitFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 203,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [{ text: query }],
        shouldProceed: true,
      });
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${gitFile} is git-ignored and will be skipped.`,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Ignored 1 files:\nGit-ignored: ${gitFile}`,
      );
    });
  });

  // 【補足】Qwen Code 独自の無視ファイル（.qwenignore、および互換の .agentignore）によるフィルタリングのテスト群。
  describe('qwen-ignore filtering', () => {
    it('should skip qwen-ignored files in @ commands', async () => {
      await createTestFile(
        path.join(testRootDir, '.qwenignore'),
        'build/output.js',
      );
      const qwenIgnoredFile = await createTestFile(
        path.join(testRootDir, 'build', 'output.js'),
        'console.log("Hello");',
      );
      const query = `@${qwenIgnoredFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 204,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [{ text: query }],
        shouldProceed: true,
      });
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${qwenIgnoredFile} is qwen-ignored and will be skipped.`,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Ignored 1 files:\nQwen-ignored: ${qwenIgnoredFile}`,
      );
    });

    it('should skip files ignored by .agentignore in @ commands', async () => {
      await createTestFile(
        path.join(testRootDir, '.agentignore'),
        'agent/output.js',
      );
      const agentIgnoredFile = await createTestFile(
        path.join(testRootDir, 'agent', 'output.js'),
        'console.log("Hello");',
      );
      const query = `@${agentIgnoredFile}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 204,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [{ text: query }],
        shouldProceed: true,
      });
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${agentIgnoredFile} is qwen-ignored and will be skipped.`,
      );
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Ignored 1 files:\nQwen-ignored: ${agentIgnoredFile}`,
      );
    });
  });
  it('should process non-ignored files when .qwenignore is present', async () => {
    await createTestFile(
      path.join(testRootDir, '.qwenignore'),
      'build/output.js',
    );
    const validFile = await createTestFile(
      path.join(testRootDir, 'src', 'index.ts'),
      'console.log("Hello world");',
    );
    const query = `@${validFile}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 205,
      signal: abortController.signal,
    });

    expect(result).toMatchObject({
      processedQuery: [
        { text: `@${validFile}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from ${validFile}:\n` },
        { text: 'console.log("Hello world");' },
        { text: '\n--- End of content ---' },
      ],
      shouldProceed: true,
    });
  });

  it('should handle mixed qwen-ignored and valid files', async () => {
    await createTestFile(
      path.join(testRootDir, '.qwenignore'),
      'dist/bundle.js',
    );
    const validFile = await createTestFile(
      path.join(testRootDir, 'src', 'main.ts'),
      '// Main application entry',
    );
    const qwenIgnoredFile = await createTestFile(
      path.join(testRootDir, 'dist', 'bundle.js'),
      'console.log("bundle");',
    );
    const query = `@${validFile} @${qwenIgnoredFile}`;

    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 206,
      signal: abortController.signal,
    });

    expect(result).toMatchObject({
      processedQuery: [
        { text: `@${validFile} @${qwenIgnoredFile}` },
        { text: '\n--- Content from referenced files ---' },
        { text: `\nContent from ${validFile}:\n` },
        { text: '// Main application entry' },
        { text: '\n--- End of content ---' },
      ],
      shouldProceed: true,
    });
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Path ${qwenIgnoredFile} is qwen-ignored and will be skipped.`,
    );
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      `Ignored 1 files:\nQwen-ignored: ${qwenIgnoredFile}`,
    );
  });

  // 【補足】@ パスの終端判定のテスト群。自然文の中で `@file.txt, then...` のように書かれたとき、
  // 後ろの句読点や括弧をパスに含めず、正しいファイル名で読み込めることを確認する。
  // 一方でファイル名中のピリオド（拡張子や `.config.` など）では止めてはいけない。
  describe('punctuation termination in @ commands', () => {
    // 【補足】句読点・括弧ごとのテストケース表。it.each で各ケースを同じ手順で実行する（JUnit の @ParameterizedTest 相当）。
    const punctuationTestCases = [
      {
        name: 'comma',
        fileName: 'test.txt',
        fileContent: 'File content here',
        queryTemplate: (filePath: string) =>
          `Look at @${filePath}, then explain it.`,
        messageId: 400,
      },
      {
        name: 'period',
        fileName: 'readme.md',
        fileContent: 'File content here',
        queryTemplate: (filePath: string) =>
          `Check @${filePath}. What does it say?`,
        messageId: 401,
      },
      {
        name: 'semicolon',
        fileName: 'example.js',
        fileContent: 'Code example',
        queryTemplate: (filePath: string) =>
          `Review @${filePath}; check for bugs.`,
        messageId: 402,
      },
      {
        name: 'exclamation mark',
        fileName: 'important.txt',
        fileContent: 'Important content',
        queryTemplate: (filePath: string) =>
          `Look at @${filePath}! This is critical.`,
        messageId: 403,
      },
      {
        name: 'question mark',
        fileName: 'config.json',
        fileContent: 'Config settings',
        queryTemplate: (filePath: string) =>
          `What is in @${filePath}? Please explain.`,
        messageId: 404,
      },
      {
        name: 'opening parenthesis',
        fileName: 'func.ts',
        fileContent: 'Function definition',
        queryTemplate: (filePath: string) =>
          `Analyze @${filePath}(the main function).`,
        messageId: 405,
      },
      {
        name: 'closing parenthesis',
        fileName: 'data.json',
        fileContent: 'Test data',
        queryTemplate: (filePath: string) =>
          `Use data from @${filePath}) for testing.`,
        messageId: 406,
      },
      {
        name: 'opening square bracket',
        fileName: 'array.js',
        fileContent: 'Array data',
        queryTemplate: (filePath: string) =>
          `Check @${filePath}[0] for the first element.`,
        messageId: 407,
      },
      {
        name: 'closing square bracket',
        fileName: 'list.md',
        fileContent: 'List content',
        queryTemplate: (filePath: string) =>
          `Review item @${filePath}] from the list.`,
        messageId: 408,
      },
      {
        name: 'opening curly brace',
        fileName: 'object.ts',
        fileContent: 'Object definition',
        queryTemplate: (filePath: string) =>
          `Parse @${filePath}{prop1: value1}.`,
        messageId: 409,
      },
      {
        name: 'closing curly brace',
        fileName: 'config.yaml',
        fileContent: 'Configuration',
        queryTemplate: (filePath: string) =>
          `Use settings from @${filePath}} for deployment.`,
        messageId: 410,
      },
    ];

    // 【補足】`$name` はテスト名の中でケースの name プロパティに置き換わる。
    it.each(punctuationTestCases)(
      'should terminate @path at $name',
      async ({ fileName, fileContent, queryTemplate, messageId }) => {
        const filePath = await createTestFile(
          path.join(testRootDir, fileName),
          fileContent,
        );
        const query = queryTemplate(filePath);

        const result = await handleAtCommand({
          query,
          config: mockConfig,
          onDebugMessage: mockOnDebugMessage,
          messageId,
          signal: abortController.signal,
        });

        expect(result).toMatchObject({
          processedQuery: [
            { text: query },
            { text: '\n--- Content from referenced files ---' },
            { text: `\nContent from ${filePath}:\n` },
            { text: fileContent },
            { text: '\n--- End of content ---' },
          ],
          shouldProceed: true,
        });
      },
    );

    it('should handle multiple @paths terminated by different punctuation', async () => {
      const content1 = 'First file';
      const file1Path = await createTestFile(
        path.join(testRootDir, 'first.txt'),
        content1,
      );
      const content2 = 'Second file';
      const file2Path = await createTestFile(
        path.join(testRootDir, 'second.txt'),
        content2,
      );
      const query = `Compare @${file1Path}, @${file2Path}; what's different?`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 411,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `Compare @${file1Path}, @${file2Path}; what's different?` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${file1Path}:\n` },
          { text: content1 },
          { text: `\nContent from ${file2Path}:\n` },
          { text: content2 },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
    });

    // 【補足】エスケープした空白（`spaced\ file.txt`）を含むパスの直後に句読点が来るケース。
    it.skipIf(process.platform === 'win32')(
      'should still handle escaped spaces in paths before punctuation',
      async () => {
        const fileContent = 'Spaced file content';
        const filePath = await createTestFile(
          path.join(testRootDir, 'spaced file.txt'),
          fileContent,
        );
        const escapedPath = path.join(testRootDir, 'spaced\\ file.txt');
        const query = `Check @${escapedPath}, it has spaces.`;

        const result = await handleAtCommand({
          query,
          config: mockConfig,
          onDebugMessage: mockOnDebugMessage,
          messageId: 412,
          signal: abortController.signal,
        });

        expect(result).toMatchObject({
          processedQuery: [
            { text: `Check @${filePath}, it has spaces.` },
            { text: '\n--- Content from referenced files ---' },
            { text: `\nContent from ${filePath}:\n` },
            { text: fileContent },
            { text: '\n--- End of content ---' },
          ],
          shouldProceed: true,
        });
      },
    );

    // 【補足】以下の数件は「ピリオドで止めすぎない」ことの確認（拡張子・ファイル名中のピリオド・文末の扱い）。
    it('should not break file paths with periods in extensions', async () => {
      const fileContent = 'TypeScript content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'example.d.ts'),
        fileContent,
      );
      const query = `Analyze @${filePath} for type definitions.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 413,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `Analyze @${filePath} for type definitions.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${filePath}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
    });

    it('should handle file paths ending with period followed by space', async () => {
      const fileContent = 'Config content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'config.json'),
        fileContent,
      );
      const query = `Check @${filePath}. This file contains settings.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 414,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `Check @${filePath}. This file contains settings.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${filePath}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
    });

    it('should handle comma termination with complex file paths', async () => {
      const fileContent = 'Package info';
      const filePath = await createTestFile(
        path.join(testRootDir, 'package.json'),
        fileContent,
      );
      const query = `Review @${filePath}, then check dependencies.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 415,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `Review @${filePath}, then check dependencies.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${filePath}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
    });

    it('should not terminate at period within file name', async () => {
      const fileContent = 'Version info';
      const filePath = await createTestFile(
        path.join(testRootDir, 'version.1.2.3.txt'),
        fileContent,
      );
      const query = `Check @${filePath} contains version information.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 416,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `Check @${filePath} contains version information.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${filePath}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
    });

    it('should handle end of string termination for period and comma', async () => {
      const fileContent = 'End file content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'end.txt'),
        fileContent,
      );
      const query = `Show me @${filePath}.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 417,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `Show me @${filePath}.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${filePath}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
    });

    // 【補足】$ & # などシェル的な特殊文字を含むファイル名でも、そのまま読み込めることを確認する。
    it('should handle files with special characters in names', async () => {
      const fileContent = 'File with special chars content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'file$with&special#chars.txt'),
        fileContent,
      );
      const query = `Check @${filePath} for content.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 418,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `Check @${filePath} for content.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${filePath}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
    });

    it('should handle basic file names without special characters', async () => {
      const fileContent = 'Basic file content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'basicfile.txt'),
        fileContent,
      );
      const query = `Check @${filePath} please.`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 421,
        signal: abortController.signal,
      });

      expect(result).toMatchObject({
        processedQuery: [
          { text: `Check @${filePath} please.` },
          { text: '\n--- Content from referenced files ---' },
          { text: `\nContent from ${filePath}:\n` },
          { text: fileContent },
          { text: '\n--- End of content ---' },
        ],
        shouldProceed: true,
      });
    });
  });

  // 【補足】handleAtCommand は副作用として UI 履歴へ追加しない（addItem を呼ばない）。
  // 表示用データ toolDisplays を返し、追加するかどうかは呼び出し側（ui/hooks/use-llm-stream.ts や nonInteractiveCli.ts）が決める責務分担を確認する。
  it("should not add any items to history, as that is the caller's responsibility", async () => {
    // Arrange
    // 準備をする
    const fileContent = 'This is the file content.';
    const filePath = await createTestFile(
      path.join(testRootDir, 'path', 'to', 'another-file.txt'),
      fileContent,
    );
    const query = `A query with @${filePath}`;

    // Act
    // 実行する
    const result = await handleAtCommand({
      query,
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 999,
      signal: abortController.signal,
    });

    // Assert （検証）
    // handleAtCommand should NOT call addItem at all - it returns data for caller to add
    // handleAtCommand は addItem を一切呼ばない。追加すべきデータを呼び出し側に返すだけ。
    expect(mockAddItem).not.toHaveBeenCalled();

    // Instead, it returns toolDisplays for the caller to add to UI history
    // 代わりに、呼び出し側が UI 履歴に追加するための toolDisplays を返す
    expect(result.toolDisplays).toBeDefined();
    expect(result.toolDisplays!.length).toBeGreaterThan(0);
  });

  // 【補足】チャット記録（会話履歴の保存・表示）用に返される toolDisplays の内容を確認するテスト群。
  describe('chat recording', () => {
    it('should return tool result info for each file read', async () => {
      const content1 = 'Content file1';
      const file1Path = await createTestFile(
        path.join(testRootDir, 'file1.txt'),
        content1,
      );
      const content2 = 'Content file2';
      const file2Path = await createTestFile(
        path.join(testRootDir, 'file2.txt'),
        content2,
      );
      const query = `@${file1Path} @${file2Path}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 500,
        signal: abortController.signal,
      });

      // Should return toolDisplays (one summary for all files)
      // toolDisplays を返す（全ファイル分をまとめた 1 件の要約）
      expect(result.toolDisplays).toBeDefined();
      expect(result.toolDisplays!.length).toBeGreaterThanOrEqual(1);
    });

    it('should return toolDisplays for UI and function parts in processedQuery', async () => {
      const fileContent = 'Test content';
      const filePath = await createTestFile(
        path.join(testRootDir, 'test.txt'),
        fileContent,
      );
      const query = `@${filePath}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 501,
        signal: abortController.signal,
      });

      // Should return toolDisplays for UI
      // UI 用の toolDisplays を返す
      expect(result.toolDisplays).toBeDefined();
      expect(result.toolDisplays!.length).toBeGreaterThanOrEqual(1);

      // processedQuery should include file content sections
      // processedQuery にはファイル内容のセクションが含まれる
      expect(result.processedQuery).toBeDefined();
      const parts = Array.isArray(result.processedQuery)
        ? result.processedQuery
        : [result.processedQuery];
      const flattened = parts
        .map((part) =>
          typeof part === 'string'
            ? part
            : (part as { text?: string }).text || '',
        )
        .join('');
      expect(flattened).toContain('Content from ');
      expect(flattened).toContain(fileContent);
    });

    it('should not return tool result infos when no files are read', async () => {
      const query = 'query without any @ commands';

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 502,
        signal: abortController.signal,
      });

      expect(result.toolDisplays).toBeUndefined();
    });

    it('should include file path in tool display result', async () => {
      const fileContent = 'File content here';
      const filePath = await createTestFile(
        path.join(testRootDir, 'specific-file.txt'),
        fileContent,
      );
      const query = `@${filePath}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 503,
        signal: abortController.signal,
      });

      expect(result.toolDisplays).toBeDefined();
      expect(result.toolDisplays!.length).toBeGreaterThanOrEqual(1);
      expect(result.toolDisplays![0].description).toBe('@specific-file.txt');
    });

    it('should mark per-file failures as Error status, not Success', async () => {
      // Trigger the >10MB size error in processSingleFileContent so the
      // readManyFiles result carries a per-file `error` field.
      // processSingleFileContent の 10MB 超過エラーを起こし、readManyFiles の結果に
      // ファイル単位の `error` フィールドが入るようにする。
      // 【補足】テキストなら切り詰めて添付できるが（前述のテスト）、バイナリ（.bin）は読めずエラーになる。
      // そのときカードが Success ではなく Error 状態で、理由（10MB）を表示することを確認する。
      const filePath = path.join(testRootDir, 'oversized.bin');
      await fsPromises.mkdir(path.dirname(filePath), { recursive: true });
      await fsPromises.writeFile(filePath, Buffer.alloc(10 * 1024 * 1024 + 1));
      const query = `@${filePath}`;

      const result = await handleAtCommand({
        query,
        config: mockConfig,
        onDebugMessage: mockOnDebugMessage,
        messageId: 504,
        signal: abortController.signal,
      });

      expect(result.toolDisplays).toBeDefined();
      expect(result.toolDisplays).toHaveLength(1);
      expect(result.toolDisplays![0].status).toBe(ToolCallStatus.Error);
      expect(result.toolDisplays![0].resultDisplay).toContain(
        'Failed to read oversized.bin',
      );
      expect(result.toolDisplays![0].resultDisplay).toContain('10MB');
    });
  });

  // 【補足】MCP リソース参照（`@<サーバー名>:<URI>`）のテスト群。設定済みの MCP サーバー名で始まる参照は
  // ファイルではなく MCP サーバーからリソースを読み込み（ToolRegistry.readMcpResource）、本文をプロンプトに添付する。
  // makeResourceConfig で 'myserver' が設定済みの Config を作り、readMcpResource をモックに差し替える。
  describe('MCP resource references (@server:uri)', () => {
    const makeResourceConfig = (
      readMcpResource: (
        serverName: string,
        uri: string,
        options?: { signal?: AbortSignal },
      ) => Promise<unknown>,
    ): Config =>
      ({
        ...mockConfig,
        getMcpServers: () => ({ myserver: {} }),
        getToolRegistry: () => ({ readMcpResource }),
      }) as unknown as Config;

    // 【補足】正常系: 中断シグナル付きで readMcpResource が呼ばれ、本文が添付され、成功カードに注入文字数が出て、
    // 読み込み済み一覧（filesRead）に `myserver:res://doc` が載る。
    it('reads an @server:uri MCP resource and injects its text content', async () => {
      const readMcpResource = vi.fn().mockResolvedValue({
        contents: [{ uri: 'res://doc', text: 'RESOURCE BODY' }],
      });
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: 'summarize @myserver:res://doc please',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 600,
        signal: abortController.signal,
      });

      expect(readMcpResource).toHaveBeenCalledWith('myserver', 'res://doc', {
        signal: abortController.signal,
      });
      expect(result.shouldProceed).toBe(true);
      const parts = result.processedQuery as Array<{ text?: string }>;
      // The @server:uri reference is preserved verbatim in the prompt text.
      // @server:uri 参照はプロンプト本文にそのまま残る。
      expect(parts[0].text).toContain('@myserver:res://doc');
      // The resource body is injected as a content part.
      // リソース本文はコンテンツ Part として注入される。
      expect(JSON.stringify(result.processedQuery)).toContain('RESOURCE BODY');
      expect(result.toolDisplays).toHaveLength(1);
      expect(result.toolDisplays![0].status).toBe(ToolCallStatus.Success);
      // The success card reflects what was injected ('RESOURCE BODY' = 13).
      // 成功カードには注入した量が反映される（'RESOURCE BODY' は 13 文字）。
      expect(result.toolDisplays![0].resultDisplay).toBe('Injected 13 chars');
      expect(result.filesRead).toContain('myserver:res://doc');
    });

    // 【補足】セキュリティ（TOCTOU 対策）: MCP リソースの非同期読み込み中に、先に検証済みのファイルが
    // ワークスペース外を指すシンボリックリンクにすり替えられても、読み込み直前に再検証して内容を送らない。
    // readMcpResource のモック内でファイルを削除→外部へのリンクに置き換えることで、この競合を再現している。
    it.skipIf(process.platform === 'win32')(
      'revalidates a file after asynchronous reference resolution',
      async () => {
        const filePath = await createTestFile(
          path.join(testRootDir, 'swapped.txt'),
          'safe content',
        );
        const outsideDir = await fsPromises.realpath(
          await fsPromises.mkdtemp(path.join(os.tmpdir(), 'at-swap-outside-')),
        );
        const outsidePath = path.join(outsideDir, 'secret.txt');
        await fsPromises.writeFile(outsidePath, 'outside secret');
        const readMcpResource = vi.fn(async () => {
          await fsPromises.unlink(filePath);
          await fsPromises.symlink(outsidePath, filePath);
          return {
            contents: [{ uri: 'res://doc', text: 'resource body' }],
          };
        });

        try {
          const result = await handleAtCommand({
            query: `inspect @${filePath} @myserver:res://doc`,
            config: makeResourceConfig(readMcpResource),
            onDebugMessage: mockOnDebugMessage,
            messageId: 6001,
            signal: abortController.signal,
          });

          expect(JSON.stringify(result.processedQuery)).not.toContain(
            'outside secret',
          );
          expect(
            (result.processedQuery as Array<{ text?: string }>)[0].text,
          ).toContain(`@${filePath}`);
          expect(result.filesRead).not.toContain(filePath);
          expect(mockOnDebugMessage).toHaveBeenCalledWith(
            `Path ${filePath} failed revalidation and will be skipped.`,
          );
        } finally {
          await fsPromises.rm(outsideDir, { recursive: true, force: true });
        }
      },
    );

    // 【補足】同じ実体を指す別名（alias）とパスの両方を参照していた場合、再検証で実体が除外されたら
    // その両方のラベルを読み込み一覧から取り除く（別名経由で漏れないようにする）。
    it.skipIf(process.platform === 'win32')(
      'prunes all labels for a skipped canonical file',
      async () => {
        const filePath = await createTestFile(
          path.join(testRootDir, 'target.txt'),
          'safe content',
        );
        const aliasPath = path.join(testRootDir, 'alias.txt');
        await fsPromises.symlink(filePath, aliasPath);
        const outsideDir = await fsPromises.realpath(
          await fsPromises.mkdtemp(path.join(os.tmpdir(), 'at-swap-outside-')),
        );
        const outsidePath = path.join(outsideDir, 'secret.txt');
        await fsPromises.writeFile(outsidePath, 'outside secret');
        const readMcpResource = vi.fn(async () => {
          await fsPromises.unlink(filePath);
          await fsPromises.symlink(outsidePath, filePath);
          return {
            contents: [{ uri: 'res://doc', text: 'resource body' }],
          };
        });

        try {
          const result = await handleAtCommand({
            query: `inspect @${aliasPath} @${filePath} @myserver:res://doc`,
            config: makeResourceConfig(readMcpResource),
            onDebugMessage: mockOnDebugMessage,
            messageId: 6002,
            signal: abortController.signal,
          });

          expect(JSON.stringify(result.processedQuery)).not.toContain(
            'outside secret',
          );
          expect(result.filesRead).not.toContain(aliasPath);
          expect(result.filesRead).not.toContain(filePath);
          expect(result.filesRead).toContain('myserver:res://doc');
        } finally {
          await fsPromises.unlink(filePath).catch(() => {});
          await fsPromises.rm(outsideDir, { recursive: true, force: true });
        }
      },
    );

    // 【補足】非同期処理の間にファイルが削除されて除外されても、プロンプト本文（空白を含む）は元のまま保たれる。
    it('keeps spacing when a deleted file is pruned after async resource resolution', async () => {
      const filePath = await createTestFile(
        path.join(testRootDir, 'image.png'),
        'image bytes',
      );
      const readMcpResource = vi.fn(async () => {
        await fsPromises.unlink(filePath);
        return {
          contents: [{ uri: 'res://doc', text: 'resource body' }],
        };
      });
      const query = `inspect @${filePath} @myserver:res://doc now`;

      const result = await handleAtCommand({
        query,
        config: makeResourceConfig(readMcpResource),
        onDebugMessage: mockOnDebugMessage,
        messageId: 6003,
        signal: abortController.signal,
      });

      expect((result.processedQuery as Array<{ text?: string }>)[0].text).toBe(
        query,
      );
      expect(result.filesRead).not.toContain(filePath);
      expect(mockOnDebugMessage).toHaveBeenCalledWith(
        `Path ${filePath} changed before it could be read and will be skipped.`,
      );
    });

    // 【補足】`mcp` という名前の MCP サーバーがある場合、`@mcp:res://doc` は「@mcp:サーバー概要」ではなく
    // そのサーバーのリソース参照として扱われる（他サーバー demo の概要は添付されない）。
    it('preserves @mcp:<uri> as a resource ref when a server is named mcp', async () => {
      const readMcpResource = vi.fn().mockResolvedValue({
        contents: [{ uri: 'res://doc', text: 'RESOURCE BODY' }],
      });
      const config = {
        ...mockConfig,
        getMcpServers: () => ({ mcp: {}, demo: {} }),
        getToolRegistry: () => ({ readMcpResource }),
      } as unknown as Config;

      const result = await handleAtCommand({
        query: 'Use @mcp:res://doc now',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 606,
        signal: abortController.signal,
      });

      expect(readMcpResource).toHaveBeenCalledWith('mcp', 'res://doc', {
        signal: abortController.signal,
      });
      const parts = result.processedQuery as Array<{ text?: string }>;
      const text = parts.map((part) => part.text ?? '').join('\n');
      expect(text).toContain('Use @mcp:res://doc now');
      expect(text).toContain('RESOURCE BODY');
      expect(text).not.toContain('--- MCP Server: demo ---');
    });

    // 【補足】ファイル参照と MCP リソース参照を同時に使うと、両方の本文が添付され、
    // 'Read File' と 'Read MCP Resource' の 2 種類のカードが出る。
    it('injects both a @file and a @server:uri resource, surfacing both tool cards', async () => {
      const fileContent = 'FILE BODY';
      const filePath = await createTestFile(
        path.join(testRootDir, 'doc.txt'),
        fileContent,
      );
      const readMcpResource = vi.fn().mockResolvedValue({
        contents: [{ uri: 'res://r', text: 'RESOURCE BODY' }],
      });
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: `@${filePath} and @myserver:res://r`,
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 604,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      const serialized = JSON.stringify(result.processedQuery);
      // Both the file body and the resource body land in the prompt.
      // ファイル本文とリソース本文の両方がプロンプトに入る。
      expect(serialized).toContain('FILE BODY');
      expect(serialized).toContain('RESOURCE BODY');
      const names = (result.toolDisplays ?? []).map((d) => d.name);
      expect(names).toContain('Read File');
      expect(names).toContain('Read MCP Resource');
      expect(result.filesRead).toContain('myserver:res://r');
    });

    it('marks the success card "(no readable content)" when a resource yields no parts', async () => {
      // A valid MCP response with empty `contents` (or only resource-link /
      // metadata entries) must not look like a silent successful injection.
      // `contents` が空（またはリソースリンクやメタデータだけ）の正当な MCP 応答を、
      // 何事もなく注入に成功したかのように見せてはならない。
      const readMcpResource = vi.fn().mockResolvedValue({ contents: [] });
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: '@myserver:res://empty',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 606,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      expect(result.toolDisplays).toHaveLength(1);
      expect(result.toolDisplays![0].status).toBe(ToolCallStatus.Success);
      expect(result.toolDisplays![0].resultDisplay).toBe(
        '(no readable content)',
      );
    });

    it('does NOT treat @prefix:uri as a resource when prefix is not a configured server', async () => {
      const readMcpResource = vi.fn();
      const config = makeResourceConfig(readMcpResource);

      await handleAtCommand({
        query: 'see @other:thing',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 601,
        signal: abortController.signal,
      });

      // 'other' is not a configured server → falls through to filesystem
      // handling; the resource read path must not fire.
      // 'other' は設定済みサーバーではないので、ファイルシステムとしての処理に回る。
      // リソース読み込みの経路は動いてはならない。
      expect(readMcpResource).not.toHaveBeenCalled();
    });

    // 【補足】リソース読み込みが失敗してもプロンプト送信は続け、エラー状態のカードで理由を示す。
    it('surfaces an error tool-card but still proceeds when a resource read fails', async () => {
      const readMcpResource = vi
        .fn()
        .mockRejectedValue(new Error('resource boom'));
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: 'check @myserver:res://x',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 602,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      expect(result.toolDisplays).toHaveLength(1);
      expect(result.toolDisplays![0].status).toBe(ToolCallStatus.Error);
      expect(result.toolDisplays![0].resultDisplay).toContain('resource boom');
    });

    // 【補足】バイナリ（blob: base64 文字列）のリソースは、MIME タイプ付きの inlineData Part として添付する
    // （画像などをマルチモーダルモデルに直接渡す形式）。
    it('injects blob resource content as inlineData', async () => {
      const readMcpResource = vi.fn().mockResolvedValue({
        contents: [{ uri: 'res://img', mimeType: 'image/png', blob: 'AAAA' }],
      });
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: '@myserver:res://img',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 603,
        signal: abortController.signal,
      });

      const parts = result.processedQuery as Array<Record<string, unknown>>;
      const inline = parts.find((p) => 'inlineData' in p) as
        | { inlineData: { mimeType: string; data: string } }
        | undefined;
      expect(inline).toBeDefined();
      expect(inline!.inlineData).toMatchObject({
        mimeType: 'image/png',
        data: 'AAAA',
      });
    });

    it('frames resource content with attribution delimiters', async () => {
      const readMcpResource = vi.fn().mockResolvedValue({
        contents: [{ uri: 'res://d', text: 'HELLO' }],
      });
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: '@myserver:res://d',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 607,
        signal: abortController.signal,
      });

      const serialized = JSON.stringify(result.processedQuery);
      // The body is fenced (with a per-call nonce after the label) so the model
      // can tell server content from the user's own prompt and a hostile server
      // can't forge the closing marker.
      // 本文は区切り線で囲まれ、ラベルの後ろに呼び出しごとのランダム値（nonce）が付く。これにより
      // モデルはサーバー由来の内容とユーザー自身のプロンプトを区別でき、悪意あるサーバーが終了マーカーを
      // 偽造して以降の文をユーザー発言に見せかける（プロンプトインジェクション）こともできない。
      expect(serialized).toContain(
        '--- Content from MCP resource myserver:res://d [',
      );
      expect(serialized).toContain('HELLO');
      expect(serialized).toContain(
        '--- End of MCP resource myserver:res://d [',
      );
    });

    it('injects an attributed diagnostic for an empty @ resource read', async () => {
      // An empty read must not leave a dangling @server:uri with no content;
      // the @ path injects the same diagnostic the read_mcp_resource tool does.
      // 空の読み込み結果で、内容のない @server:uri を宙ぶらりんのまま残してはならない。
      // @ 経由でも read_mcp_resource ツールと同じ診断メッセージを注入する。
      const readMcpResource = vi.fn().mockResolvedValue({ contents: [] });
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: '@myserver:res://empty',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 612,
        signal: abortController.signal,
      });

      expect(JSON.stringify(result.processedQuery)).toContain(
        '--- MCP resource myserver:res://empty: (no readable content) ---',
      );
    });

    // 【補足】10 万文字を超えるテキストは 10 万文字で切り詰め、カードに '(truncated)' を表示する。
    it('caps oversized resource text and flags it as truncated', async () => {
      const big = 'x'.repeat(100_001);
      const readMcpResource = vi.fn().mockResolvedValue({
        contents: [{ uri: 'res://big', text: big }],
      });
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: '@myserver:res://big',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 608,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      expect(result.toolDisplays![0].resultDisplay).toBe(
        'Injected 100000 chars (truncated)',
      );
    });

    it('skips an oversized blob and flags the card', async () => {
      // 8M cap + 1 → skipped entirely (no inlineData injected).
      // 上限 800 万文字 + 1 → 丸ごとスキップ（inlineData は注入しない）。
      const bigBlob = 'A'.repeat(8_000_001);
      const readMcpResource = vi.fn().mockResolvedValue({
        contents: [{ uri: 'res://huge', mimeType: 'image/png', blob: bigBlob }],
      });
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: '@myserver:res://huge',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 609,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      const hasInline = (
        result.processedQuery as Array<Record<string, unknown>>
      ).some((p) => 'inlineData' in p);
      expect(hasInline).toBe(false);
      expect(result.toolDisplays![0].resultDisplay).toBe(
        '(content too large — skipped)',
      );
    });

    it('caps CUMULATIVE blob size: two sub-limit blobs whose sum exceeds the cap', async () => {
      // Each 5M blob is under the 8M per-blob cap, but together they exceed it.
      // The first is injected; the second pushes the running total over and is
      // skipped — the per-blob check alone would have let both through.
      // 500 万文字の blob はそれぞれ 1 件あたりの上限 800 万未満だが、合計すると上限を超える。
      // 1 件目は注入され、2 件目は累計を超えるのでスキップされる。1 件ごとの判定だけなら両方通ってしまっていた。
      const blob = 'A'.repeat(5_000_000);
      const readMcpResource = vi.fn().mockResolvedValue({
        contents: [
          { uri: 'res://m', mimeType: 'image/png', blob },
          { uri: 'res://m', mimeType: 'image/png', blob },
        ],
      });
      const config = makeResourceConfig(readMcpResource);

      const result = await handleAtCommand({
        query: '@myserver:res://m',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 610,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      const inlineCount = (
        result.processedQuery as Array<Record<string, unknown>>
      ).filter((p) => 'inlineData' in p).length;
      expect(inlineCount).toBe(1); // only the first blob fit （収まったのは 1 件目だけ）
      expect(result.toolDisplays![0].resultDisplay).toBe(
        'Injected 1 attachment (truncated)',
      );
    });

    it('resolves a server name that itself contains a colon (@my:server:uri)', async () => {
      const readMcpResource = vi.fn().mockResolvedValue({
        contents: [{ uri: 'res://x', text: 'COLON BODY' }],
      });
      // Both "my" and "my:server" are configured: the prefix is ambiguous,
      // and longest-prefix disambiguation must pick "my:server".
      // "my" と "my:server" の両方が設定されており接頭辞が曖昧なので、最長一致で "my:server" を選ぶ必要がある。
      const config = {
        ...mockConfig,
        getMcpServers: () => ({ my: {}, 'my:server': {} }),
        getToolRegistry: () => ({ readMcpResource }),
      } as unknown as Config;

      const result = await handleAtCommand({
        query: '@my:server:res://x',
        config,
        onDebugMessage: mockOnDebugMessage,
        messageId: 611,
        signal: abortController.signal,
      });

      // Longest-prefix match picks the full "my:server", not "my".
      // 最長一致により "my" ではなく "my:server" 全体が選ばれる。
      expect(readMcpResource).toHaveBeenCalledWith('my:server', 'res://x', {
        signal: abortController.signal,
      });
      expect(JSON.stringify(result.processedQuery)).toContain('COLON BODY');
    });
  });

  // 【補足】メディア URL 参照（`@https://...mp4` 等）のテスト群。omni（マルチモーダル配信）機能が有効なとき、
  // URL のメディアをダウンロード → 種類判定（sniff）→ 加工・アップロード（processMediaForOmniDelivery）し、
  // fileData Part（アップロード先 URI）としてプロンプトに添付する。ネットワークやアップロードは行わず、
  // core の omni モジュール全体をモックして「どの関数がどの引数で呼ばれ、Part がどの順に並ぶか」という配線を検証する。
  describe('URL media references (@https://…)', () => {
    // The omni graph is imported dynamically inside the URL branch, so a
    // module-registry mock is what intercepts it. Every export the branch
    // touches is stubbed; the pipeline is exercised end to end from
    // handleAtCommand down to the fileData part.
    //
    // 日本語
    // omni 関連モジュール群は URL 分岐の中で動的 import されるため、それを横取りできるのはモジュールレジストリの
    // モック（vi.mock）である。分岐が触る export はすべてスタブ化し、handleAtCommand から fileData Part まで
    // パイプラインを端から端まで動かして確認する。
    // 【補足】vi.hoisted で作ったモック関数群は、各テストで戻り値を差し替えて使う。
    const omniMocks = vi.hoisted(() => ({
      isOmniDeliveryActive: vi.fn(),
      parseHttpUrlRef: vi.fn(),
      downloadMediaUrl: vi.fn(),
      processMediaForOmniDelivery: vi.fn(),
      effectiveMaxDownloadFileBytes: vi.fn(),
      sniffFileModality: vi.fn(),
    }));

    vi.mock('@qwen-code/qwen-code-core/omni', () => ({
      ...omniMocks,
      // Deterministic stand-ins for the shared formatters: the tests assert
      // the WIRING (which formatter, which arguments, part ordering), while
      // the formatters' own wording is covered by their core unit tests.
      // 共通フォーマッターの決定的な代用品。ここでのテストは配線（どのフォーマッターを、どの引数で呼び、
      // Part をどの順に並べるか）を検証し、文言そのものは core 側のユニットテストで担保する。
      formatOmissionText: (name: string, reason: string) =>
        `[omission ${name}: ${reason}]`,
      formatDisclosureText: (name: string, disclosure: string) =>
        `[disclosure ${name}: ${disclosure}]`,
      formatResourceHandleText: (name: string, resourceId: string) =>
        `[handle ${name}: ${resourceId}]`,
      // Deterministic stand-in for the shared multi-output materializer:
      // one marker part per extra. The real builder's output shape is
      // covered by its core unit tests; these tests pin the wiring (that
      // the funnel calls it and splices its parts after the primary slot).
      // 複数出力（追加メディア）を Part 化する共通処理の決定的な代用品で、追加分 1 件ごとに目印の Part を 1 つ返す。
      // 本物の出力形式は core のユニットテストで担保し、ここでは配線（呼ばれること、そして主メディアの位置の
      // 直後に差し込まれること）を固定する。
      buildAdditionalMediaParts: (name: string, extras?: unknown[]) =>
        (extras ?? []).map((_, i) => ({ text: `[extra ${name} ${i}]` })),
      // Same wiring-only stand-in for the shared transcript materializer.
      // 文字起こし（transcript）を Part 化する共通処理についても、同様に配線確認用の代用品を使う。
      buildTranscriptParts: (name: string, transcripts?: unknown[]) =>
        (transcripts ?? []).map((_, i) => ({
          text: `[transcript ${name} ${i}]`,
        })),
      OmniObjectStore: class {
        getOmniRootDir() {
          return path.join(os.tmpdir(), 'omni-at-test');
        }
      },
    }));

    // 【補足】omni の有効/無効と、モデルが受け付けるモダリティ（画像/音声/動画）を指定した Config を作る。
    function omniConfig(
      enabled: boolean,
      modalities: Record<string, boolean> = {
        image: true,
        audio: true,
        video: true,
      },
    ): Config {
      return {
        ...mockConfig,
        isOmniEnabled: () => enabled,
        getContentGeneratorConfig: () => ({ modalities }),
        storage: { getQwenDir: () => path.join(os.tmpdir(), 'omni-at-test') },
      } as unknown as Config;
    }

    // 【補足】既定のシナリオ: 動画として判定され、ダウンロード結果は一時ファイル、
    // 加工・アップロード後は oss:// の URI を返す（すべて成功する）。
    beforeEach(async () => {
      omniMocks.isOmniDeliveryActive.mockReturnValue(true);
      omniMocks.parseHttpUrlRef.mockImplementation((url: string) => ({ url }));
      omniMocks.effectiveMaxDownloadFileBytes.mockReturnValue(1024 * 1024);
      omniMocks.sniffFileModality.mockResolvedValue('video');
      const partPath = path.join(testRootDir, 'downloaded.mp4');
      await createTestFile(partPath, 'fake media bytes');
      omniMocks.downloadMediaUrl.mockResolvedValue({ partPath });
      omniMocks.processMediaForOmniDelivery.mockResolvedValue({
        fileUri: 'oss://bucket/clip.mp4',
        mimeType: 'video/mp4',
        recognized: { modality: 'video', sizeBytes: 2 * 1024 * 1024 },
      });
    });

    // 【補足】正常系: URL がダウンロードされ、fileData Part（URI・MIME・表示名）が添付され、
    // 本文には URL がそのまま残り、'Fetch Media URL' の成功カードが出る。
    it('localizes a media URL into a fileData part when omni is active', async () => {
      const result = await handleAtCommand({
        query: 'summarize @https://example.com/clip.mp4 please',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 700,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      expect(omniMocks.downloadMediaUrl).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://example.com/clip.mp4' }),
      );
      // Guard/error messages inside the pipeline must name the URL's file,
      // not the opaque staging path the download landed under.
      // パイプライン内のガード/エラーメッセージは、ダウンロード先の意味のない一時パスではなく、
      // URL 上のファイル名（clip.mp4）で示さなければならない。
      expect(omniMocks.processMediaForOmniDelivery).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        expect.objectContaining({ displayName: 'clip.mp4' }),
      );
      const parts = result.processedQuery as Array<Record<string, unknown>>;
      expect(parts).toContainEqual({
        fileData: {
          fileUri: 'oss://bucket/clip.mp4',
          mimeType: 'video/mp4',
          displayName: 'clip.mp4',
        },
      });
      // The URL stays verbatim in the prompt text so the model can correlate
      // it with the delivered part.
      // モデルが届いた Part と URL を対応付けられるよう、URL はプロンプト本文にそのまま残す。
      expect(parts[0]!['text']).toContain('https://example.com/clip.mp4');
      expect(result.toolDisplays![0]).toMatchObject({
        name: 'Fetch Media URL',
        status: ToolCallStatus.Success,
      });
    });

    it('falls through to text (no download) when omni is disabled', async () => {
      const query = 'summarize @https://example.com/clip.mp4 please';
      const result = await handleAtCommand({
        query,
        config: omniConfig(false),
        onDebugMessage: mockOnDebugMessage,
        messageId: 701,
        signal: abortController.signal,
      });

      // Legacy behavior: the URL is left as text, nothing is fetched.
      // 従来の挙動: URL はテキストのまま残り、何も取得しない。
      expect(omniMocks.downloadMediaUrl).not.toHaveBeenCalled();
      expect(result.shouldProceed).toBe(true);
      expect(result.processedQuery).toEqual([{ text: query }]);
    });

    it('does not hit the no-content early return for a URL-only prompt', async () => {
      // urlMediaRefs must count as content; otherwise the pipeline runs and
      // its parts/cards are discarded by the early return.
      // urlMediaRefs も「中身あり」として数えなければならない。さもないとパイプラインは動くのに、
      // 「有効な参照なし」の早期 return によってその Part やカードが捨てられてしまう。
      const result = await handleAtCommand({
        query: '@https://example.com/clip.mp4',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 702,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      const parts = result.processedQuery as Array<Record<string, unknown>>;
      expect(parts.some((p) => 'fileData' in p)).toBe(true);
      expect(mockOnDebugMessage).not.toHaveBeenCalledWith(
        'No valid file paths found in @ commands to read.',
      );
    });

    it('skips store/upload when the sniffed modality is not in the model modalities', async () => {
      // Mirrors the local-file path's per-modality gate: media the active
      // model cannot consume must not be uploaded only to be replaced by an
      // unsupported-modality placeholder in the converter.
      // ローカルファイル経路のモダリティ別の関門と同じ挙動。現在のモデルが扱えないメディアを、
      // わざわざアップロードした挙げ句に変換器で「未対応モダリティ」のプレースホルダーに置き換える、ということを避ける。
      omniMocks.sniffFileModality.mockResolvedValue('image');
      const result = await handleAtCommand({
        query: 'look @https://example.com/pic.jpg please',
        config: omniConfig(true, { image: false, audio: true, video: true }),
        onDebugMessage: mockOnDebugMessage,
        messageId: 703,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      expect(omniMocks.processMediaForOmniDelivery).not.toHaveBeenCalled();
      const parts = result.processedQuery as Array<Record<string, unknown>>;
      expect(parts.some((p) => 'fileData' in p)).toBe(false);
      expect(result.toolDisplays![0]).toMatchObject({
        name: 'Fetch Media URL',
        status: ToolCallStatus.Error,
      });
      expect(
        (result.toolDisplays![0] as { resultDisplay: string }).resultDisplay,
      ).toContain('does not accept image input');
    });

    // 【補足】複数 URL のうち 1 つのダウンロードが失敗しても、その URL だけエラーカードにし、
    // 残りの URL は通常どおり配信する（失敗の影響を局所化する）。
    it('isolates a failing URL: error card shown, remaining URLs still delivered', async () => {
      omniMocks.downloadMediaUrl
        .mockRejectedValueOnce(new Error('URL host did not resolve'))
        .mockResolvedValueOnce({
          partPath: path.join(testRootDir, 'downloaded.mp4'),
        });
      const result = await handleAtCommand({
        query: 'compare @https://bad.example/a.mp4 @https://good.example/b.mp4',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 704,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      expect(result.toolDisplays).toHaveLength(2);
      expect(result.toolDisplays![0]).toMatchObject({
        status: ToolCallStatus.Error,
      });
      expect(
        (result.toolDisplays![0] as { resultDisplay: string }).resultDisplay,
      ).toContain('bad.example');
      expect(result.toolDisplays![1]).toMatchObject({
        status: ToolCallStatus.Success,
      });
      const parts = result.processedQuery as Array<Record<string, unknown>>;
      expect(parts.filter((p) => 'fileData' in p)).toHaveLength(1);
    });

    it('replaces the media with an omission notice when the transport guard withholds it', async () => {
      // Policy design §10.2: an omission is a successful delivery whose
      // content IS the notice — no fileData part, no error card.
      // ポリシー設計 §10.2: 省略（omission）は「通知文そのものを内容として届ける」成功扱いの配信であり、
      // fileData Part もエラーカードも出さない。
      // 【補足】transport guard はサイズ上限などで送信を差し止める仕組み。
      omniMocks.processMediaForOmniDelivery.mockResolvedValue({
        omission: { reason: 'video exceeds the 500MB transport limit' },
      });
      const result = await handleAtCommand({
        query: 'summarize @https://example.com/clip.mp4 please',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 706,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      const parts = result.processedQuery as Array<Record<string, unknown>>;
      expect(parts).toContainEqual({
        text: '[omission clip.mp4: video exceeds the 500MB transport limit]',
      });
      expect(parts.some((p) => 'fileData' in p)).toBe(false);
      expect(result.toolDisplays![0]).toMatchObject({
        name: 'Fetch Media URL',
        status: ToolCallStatus.Success,
        resultDisplay: 'Media omitted by the omni transport guard: clip.mp4',
      });
    });

    it('leads the part group with the session resource handle (M §5.2)', async () => {
      // A delivery mints a registry binding and writes memory records for
      // the file. If the funnel never tells the model the handle, active
      // recall rejects it as never-issued and the passive selector finds no
      // handles to consult — the session can never recall media it just
      // paid an upload to collect.
      // 配信時にはレジストリへの紐付けが発行され、そのファイルのメモリ記録が書き込まれる。
      // もしこの経路がモデルにハンドル（resourceId）を伝えなければ、能動的な想起（active recall）は
      // 「発行されていない」として拒否し、受動的な選択器も参照すべきハンドルを見つけられない。
      // その結果、セッションはアップロードしてまで取り込んだメディアを二度と想起できなくなる。
      omniMocks.processMediaForOmniDelivery.mockResolvedValue({
        fileUri: 'oss://bucket/clip.mp4',
        mimeType: 'video/mp4',
        recognized: { modality: 'video', sizeBytes: 2 * 1024 * 1024 },
        resourceId: 'media-3-9f2a',
        disclosure: '原 1080p → 480p',
      });

      const result = await handleAtCommand({
        query: 'summarize @https://example.com/clip.mp4 please',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 731,
        signal: abortController.signal,
      });

      const parts = result.processedQuery as Array<Record<string, unknown>>;
      const handleIdx = parts.findIndex(
        (p) => p['text'] === '[handle clip.mp4: media-3-9f2a]',
      );
      expect(handleIdx).toBeGreaterThan(-1);
      // Ahead of the disclosure, so the disclosure keeps its D8 adjacency
      // to the media part it speaks for.
      // ハンドルは劣化通知（disclosure）より前に置く。そうすれば disclosure は、説明対象のメディア Part の
      // 直前という隣接関係（設計上の D8 要件）を保てる。
      // 【補足】期待される並び: [handle] → [disclosure] → fileData。
      const disclosureIdx = parts.findIndex(
        (p) => p['text'] === '[disclosure clip.mp4: 原 1080p → 480p]',
      );
      expect(disclosureIdx).toBe(handleIdx + 1);
      expect(parts[disclosureIdx + 1]).toMatchObject({
        fileData: { fileUri: 'oss://bucket/clip.mp4' },
      });
    });

    it('still discloses the handle when the guard withholds the media', async () => {
      // The withheld case is where recall matters MOST: the model cannot
      // see the media, so a handle it can hand to omni_recall_media_memory
      // (or a policy tool) is its only remaining route to the content.
      // 差し止められたケースこそ想起が最も重要になる。モデルはメディアを見られないので、
      // omni_recall_media_memory（あるいはポリシー用ツール）に渡せるハンドルが内容にたどり着く唯一の手段となる。
      omniMocks.processMediaForOmniDelivery.mockResolvedValue({
        recognized: { modality: 'video', sizeBytes: 900 * 1024 * 1024 },
        omission: { reason: 'video exceeds the transport limit' },
        resourceId: 'media-4-c1d0',
      });

      const result = await handleAtCommand({
        query: 'summarize @https://example.com/clip.mp4 please',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 732,
        signal: abortController.signal,
      });

      const parts = result.processedQuery as Array<Record<string, unknown>>;
      const handleIdx = parts.findIndex(
        (p) => p['text'] === '[handle clip.mp4: media-4-c1d0]',
      );
      expect(handleIdx).toBeGreaterThan(-1);
      expect(parts[handleIdx + 1]).toEqual({
        text: '[omission clip.mp4: video exceeds the transport limit]',
      });
    });

    // 【補足】メディアポリシーで解像度を落とすなど劣化させた場合、その旨の通知テキストを fileData の直前に置き
    // （モデルが「この動画は劣化版」と分かるように）、カードにも '(degraded by media policy)' を出す。
    it('places the degradation disclosure text immediately before the fileData part (D8)', async () => {
      omniMocks.processMediaForOmniDelivery.mockResolvedValue({
        fileUri: 'oss://bucket/clip.mp4',
        mimeType: 'video/mp4',
        recognized: { modality: 'video', sizeBytes: 2 * 1024 * 1024 },
        degraded: true,
        disclosure: '原 1080p → 480p，细节受损',
      });
      const result = await handleAtCommand({
        query: 'summarize @https://example.com/clip.mp4 please',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 707,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      const parts = result.processedQuery as Array<Record<string, unknown>>;
      const disclosureIdx = parts.findIndex(
        (p) => p['text'] === '[disclosure clip.mp4: 原 1080p → 480p，细节受损]',
      );
      const fileDataIdx = parts.findIndex((p) => 'fileData' in p);
      expect(disclosureIdx).toBeGreaterThan(-1);
      expect(fileDataIdx).toBe(disclosureIdx + 1);
      expect(
        (result.toolDisplays![0] as { resultDisplay: string }).resultDisplay,
      ).toContain('(degraded by media policy)');
    });

    // 【補足】1 つの動画から複数の出力（例: 追加のフレーム画像）を作るポリシーでは、それらを主メディアの直後に並べる。
    it('splices additionalMedia parts after the primary fileData part (multi-output policies)', async () => {
      omniMocks.processMediaForOmniDelivery.mockResolvedValue({
        fileUri: 'oss://bucket/clip.mp4',
        mimeType: 'video/mp4',
        recognized: { modality: 'video', sizeBytes: 2 * 1024 * 1024 },
        additionalMedia: [
          { fileUri: 'oss://bucket/frame2', mimeType: 'image/jpeg' },
          { fileUri: 'oss://bucket/frame3', mimeType: 'image/jpeg' },
        ],
      });
      const result = await handleAtCommand({
        query: 'summarize @https://example.com/clip.mp4 please',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 708,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      const parts = result.processedQuery as Array<Record<string, unknown>>;
      const fileDataIdx = parts.findIndex((p) => 'fileData' in p);
      expect(fileDataIdx).toBeGreaterThan(-1);
      // The materialized extras follow the primary media part directly.
      // 具体化された追加分は主メディア Part の直後に続く。
      expect(parts[fileDataIdx + 1]).toEqual({ text: '[extra clip.mp4 0]' });
      expect(parts[fileDataIdx + 2]).toEqual({ text: '[extra clip.mp4 1]' });
    });

    // 【補足】主メディアが差し止められた場合は、省略通知の直後に追加分を並べる。
    it('splices additionalMedia parts after the omission notice when the primary is withheld', async () => {
      omniMocks.processMediaForOmniDelivery.mockResolvedValue({
        omission: { reason: 'video exceeds the transport limit' },
        additionalMedia: [
          { fileUri: 'oss://bucket/frame2', mimeType: 'image/jpeg' },
        ],
      });
      const result = await handleAtCommand({
        query: 'summarize @https://example.com/clip.mp4 please',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 709,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(true);
      const parts = result.processedQuery as Array<Record<string, unknown>>;
      const omissionIdx = parts.findIndex(
        (p) =>
          p['text'] ===
          '[omission clip.mp4: video exceeds the transport limit]',
      );
      expect(omissionIdx).toBeGreaterThan(-1);
      expect(parts[omissionIdx + 1]).toEqual({ text: '[extra clip.mp4 0]' });
    });

    // 【補足】ダウンロード中にユーザーが中断（Esc 等で AbortController.abort()）した場合は、エラー表示をせず
    // shouldProceed=false・processedQuery=null で静かにターンを終える（以降の加工も行わない）。
    it('ends the turn quietly (shouldProceed=false) on a user abort mid-download', async () => {
      omniMocks.downloadMediaUrl.mockImplementation(async () => {
        abortController.abort();
        throw new Error('aborted');
      });
      const result = await handleAtCommand({
        query: 'summarize @https://example.com/clip.mp4',
        config: omniConfig(true),
        onDebugMessage: mockOnDebugMessage,
        messageId: 705,
        signal: abortController.signal,
      });

      expect(result.shouldProceed).toBe(false);
      expect(result.processedQuery).toBeNull();
      expect(omniMocks.processMediaForOmniDelivery).not.toHaveBeenCalled();
    });
  });
});
